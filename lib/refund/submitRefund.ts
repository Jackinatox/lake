import type Stripe from 'stripe';
import type { Refund } from '@/app/client/generated/client';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import { STALE_CHANGE_MS } from '@/lib/upgrade/staleChange';
import {
    isOrderEndingRefund,
    type OrderEndingRefundFields,
    PAID_ORDER_STATUSES,
} from './activeOrders';
import { syncOrderRefundStatus } from './refundReconciliation';

export type RefundReservationCheck =
    | { ok: true }
    | { ok: false; reason: 'REFUNDS_CHANGED' }
    | { ok: false; reason: 'SERVER_ACTION_PENDING' }
    | { ok: false; reason: 'EXCEEDS_BALANCE'; remainingCents: number };

/** Cents of an order that are refunded or reserved by a refund in flight. */
export function reservedRefundCents(refunds: readonly Pick<Refund, 'amount' | 'status'>[]): number {
    return refunds
        .filter((r) => r.status === 'SUCCEEDED' || r.status === 'PENDING')
        .reduce((sum, r) => sum + r.amount, 0);
}

/**
 * Whether the requested admin refund may be reserved next to the order's other refunds.
 * Pass rows read while holding the order lock, otherwise two requests can both pass.
 *
 * `seenReservedCents` is `reservedRefundCents` of the refunds the admin saw when confirming. If
 * it differs, another refund came in between (double submit, second admin, stale tab). A
 * deliberate second refund is possible after reloading.
 *
 * Two refunds that both end or revert the order can't be in flight together: the webhook runs each
 * server action on its own, so the result would depend on their order. A leftover without a Stripe
 * id stops counting after `STALE_CHANGE_MS`, like in `findServerChangeBlock`.
 */
export function checkRefundReservation(
    priceCents: number,
    requested: Pick<Refund, 'type' | 'serverAction'> & { amountCents: number },
    seenReservedCents: number,
    refunds: readonly (OrderEndingRefundFields &
        Pick<Refund, 'amount' | 'stripeRefundId' | 'createdAt'>)[],
    now: Date = new Date(),
): RefundReservationCheck {
    const reservedCents = reservedRefundCents(refunds);
    if (reservedCents !== seenReservedCents) return { ok: false, reason: 'REFUNDS_CHANGED' };

    if (isOrderEndingRefund({ ...requested, status: 'PENDING' })) {
        const endingInFlight = refunds.some(
            (r) =>
                r.status === 'PENDING' &&
                isOrderEndingRefund(r) &&
                (r.stripeRefundId !== null ||
                    now.getTime() - r.createdAt.getTime() < STALE_CHANGE_MS),
        );
        if (endingInFlight) return { ok: false, reason: 'SERVER_ACTION_PENDING' };
    }

    const remainingCents = Math.round(priceCents) - reservedCents;
    return requested.amountCents > remainingCents
        ? { ok: false, reason: 'EXCEEDS_BALANCE', remainingCents }
        : { ok: true };
}

const REJECTION_TYPES = new Set([
    'StripeInvalidRequestError',
    'StripeCardError',
    'StripeAuthenticationError',
    'StripePermissionError',
]);

/**
 * True only if Stripe certainly created no refund. Timeouts, connection errors, 5xx, 409 and 429
 * are not certain: the SDK retries, and an earlier attempt may have gone through.
 */
export function isStripeRejection(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false;
    const { type, statusCode } = error as { type?: unknown; statusCode?: unknown };
    return typeof type === 'string' && REJECTION_TYPES.has(type) && statusCode !== 409;
}

/**
 * Marks a refund Stripe rejected as `FAILED`, so it no longer blocks a new attempt or counts
 * towards the refunded amount. A refund that has a Stripe id by now is left to the webhook.
 */
export async function releaseRejectedRefund(refundRecordId: string, orderId: string) {
    const { count } = await prisma.refund.updateMany({
        where: { id: refundRecordId, status: 'PENDING', stripeRefundId: null },
        data: { status: 'FAILED' },
    });
    if (count === 0) return;

    // Another refund's webhook may have counted this one. Only for paid orders: the sync derives
    // the status from our refund rows and would turn e.g. a REFUNDED order without rows into PAID.
    const order = await prisma.gameServerOrder.findUnique({
        where: { id: orderId },
        select: { status: true },
    });
    if (order && (PAID_ORDER_STATUSES as readonly string[]).includes(order.status)) {
        await syncOrderRefundStatus(orderId);
    }
}

/**
 * Creates the Stripe refund for an already reserved (`PENDING`) refund record and releases the
 * record if Stripe rejects it. Always rethrows the Stripe error.
 *
 * After an uncertain failure the record stays `PENDING`: the refund may exist, and allowing
 * another attempt could pay out twice. If it exists, the webhook completes the record.
 */
export async function submitStripeRefund(
    stripe: { refunds: Pick<Stripe['refunds'], 'create'> },
    record: { id: string; orderId: string },
    params: Stripe.RefundCreateParams,
    idempotencyKey: string,
    release: typeof releaseRejectedRefund = releaseRejectedRefund,
): Promise<Stripe.Refund> {
    try {
        return await stripe.refunds.create(params, { idempotencyKey });
    } catch (error) {
        if (isStripeRejection(error)) {
            try {
                await release(record.id, record.orderId);
            } catch (releaseError) {
                logger.error('Failed to release a refund rejected by Stripe', 'PAYMENT', {
                    details: {
                        orderId: record.orderId,
                        refundId: record.id,
                        error: releaseError,
                    },
                });
            }
        }
        throw error;
    }
}

import type { Prisma, Refund } from '@/app/client/generated/client';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import {
    computeOrderRefundStatusFromActiveRefunds,
    isRefundInFlight,
    isUnsubmittedPendingRefund,
} from '@/lib/refund/refundLogic';
import { mapStripeRefundStatusForAttachment } from '@/lib/refund/stripeRefundExecution';
import type Stripe from 'stripe';

export type UnsubmittedRefundClaim =
    { status: 'none' } | { status: 'in_flight' } | { status: 'claimed'; refundRecord: Refund };

/**
 * Inside a row-locked GameServerOrder transaction, checks whether an unsubmitted
 * PENDING refund row already exists for the order. If its lease is still active,
 * returns `in_flight` so callers reject concurrent requests immediately; otherwise
 * acquires a fresh lease on the existing row for reconciliation/replay.
 */
export async function claimUnsubmittedRefundInTx(
    tx: Prisma.TransactionClient,
    refunds: Refund[],
    now: Date,
    leaseUntil: Date,
): Promise<UnsubmittedRefundClaim> {
    const unsubmitted = refunds.find(isUnsubmittedPendingRefund);
    if (!unsubmitted) return { status: 'none' };

    if (isRefundInFlight(unsubmitted, now)) {
        return { status: 'in_flight' };
    }

    const claimed = await tx.refund.updateMany({
        where: {
            id: unsubmitted.id,
            status: 'PENDING',
            stripeRefundId: null,
        },
        data: { inFlightUntil: leaseUntil },
    });

    if (claimed.count === 0) {
        return { status: 'in_flight' };
    }

    const refundRecord = await tx.refund.findUniqueOrThrow({
        where: { id: unsubmitted.id },
    });

    return { status: 'claimed', refundRecord };
}

/**
 * Mark a pre-inserted unsubmitted PENDING refund as FAILED after Stripe
 * definitively rejected creating the refund (or after an expired orphan
 * could not be found on Stripe). Guarded by `status: 'PENDING'` and
 * `stripeRefundId: null` so it never overwrites a webhook-resolved row.
 */
export async function markUnsubmittedRefundFailed(refundId: string): Promise<void> {
    await prisma.refund.updateMany({
        where: { id: refundId, status: 'PENDING', stripeRefundId: null },
        data: { status: 'FAILED', inFlightUntil: null },
    });
}

/**
 * Clear the active lease on an unsubmitted PENDING refund after an ambiguous
 * Stripe failure (timeout, 5xx, connection error, 409) so retries can reconcile
 * and reuse the same idempotency key without permanently locking the customer out.
 */
export async function releaseRefundLease(refundId: string): Promise<void> {
    await prisma.refund.updateMany({
        where: { id: refundId, status: 'PENDING', stripeRefundId: null },
        data: { inFlightUntil: null },
    });
}

/**
 * Attach a confirmed Stripe refund to our Refund record inside a row-locked
 * transaction on GameServerOrder, re-read all fresh refunds for the order,
 * and recompute GameServerOrder.refundStatus / status from DB truth.
 */
export async function finalizeSubmittedRefund(
    orderId: string,
    orderPrice: number,
    refundRecordId: string,
    stripeRefund: Pick<Stripe.Refund, 'id' | 'status'>,
    logContext?: { userId?: string; gameServerId?: string },
) {
    const terminalStatus = mapStripeRefundStatusForAttachment(stripeRefund.status);

    const { orderRefundUpdate, duplicateRefundId } = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "GameServerOrder" WHERE "id" = ${orderId} FOR UPDATE`;

        // Check before updating so a pre-existing webhook-reconciled row cannot
        // raise P2002 and abort the PostgreSQL transaction (25P02).
        const existingWithStripeId = await tx.refund.findUnique({
            where: { stripeRefundId: stripeRefund.id },
            select: { id: true, orderId: true },
        });

        let duplicateId: string | null = null;

        if (existingWithStripeId && existingWithStripeId.id !== refundRecordId) {
            duplicateId = existingWithStripeId.id;
            await tx.refund.updateMany({
                where: { id: refundRecordId, status: 'PENDING', stripeRefundId: null },
                data: { status: 'CANCELED', inFlightUntil: null },
            });
        } else {
            await tx.refund.update({
                where: { id: refundRecordId },
                data: {
                    ...(existingWithStripeId ? {} : { stripeRefundId: stripeRefund.id }),
                    inFlightUntil: null,
                    ...(terminalStatus ? { status: terminalStatus } : {}),
                },
            });
        }

        const allRefunds = await tx.refund.findMany({
            where: { orderId },
            select: { amount: true, status: true },
        });

        const computed = computeOrderRefundStatusFromActiveRefunds(orderPrice, allRefunds);

        await tx.gameServerOrder.update({
            where: { id: orderId },
            data: {
                refundStatus: computed.refundStatus,
                status: computed.orderStatus,
            },
        });

        return { orderRefundUpdate: computed, duplicateRefundId: duplicateId };
    });

    if (duplicateRefundId) {
        logger.warn(
            'finalizeSubmittedRefund: Stripe refund was already reconciled to another Refund record; canceled duplicate placeholder',
            'PAYMENT',
            {
                userId: logContext?.userId,
                gameServerId: logContext?.gameServerId,
                details: {
                    orderId,
                    refundRecordId,
                    existingRefundRecordId: duplicateRefundId,
                    stripeRefundId: stripeRefund.id,
                },
            },
        );
    }

    return orderRefundUpdate;
}

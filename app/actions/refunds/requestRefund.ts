'use server';

import { auth } from '@/auth';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import { activePaidOrderWhere, openPaidOrderWhere } from '@/lib/refund/activeOrders';
import { calculateWithdrawalEligibility } from '@/lib/refund/refundLogic';
import { attachStripeRefundId, syncOrderRefundStatus } from '@/lib/refund/refundReconciliation';
import { submitStripeRefund } from '@/lib/refund/submitRefund';
import { withdrawalBlock, type WithdrawalBlock } from '@/lib/refund/withdrawalSupport';
import { stripe } from '@/lib/stripe';
import { expireOpenUpgradeCheckouts, lockServerChanges } from '@/lib/upgrade/serverChangeGuards';
import { refundRequestSchema } from '@/lib/validation/order';
import type { Prisma } from '@/app/client/generated/client';
import Stripe from 'stripe';
import { headers } from 'next/headers';

export type WithdrawalEligibilityResult = {
    eligible: boolean;
    refundableAmountCents: number;
    usedDays: number;
    totalDays: number;
    reason: string | null;
    orderId: string;
    /** Set when a later order on the server means support has to handle the withdrawal */
    block: WithdrawalBlock | null;
    /** For the prefilled support ticket: invoice number (or order id) and the server's PT id */
    orderReference: string;
    ptServerId: string | null;
};

/**
 * Check if the current user is eligible for a withdrawal (Widerruf) on a specific order.
 */
export async function checkWithdrawalEligibility(
    orderId: string,
): Promise<WithdrawalEligibilityResult> {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    const { orderId: parsedOrderId } = refundRequestSchema.parse({ orderId });

    const order = await prisma.gameServerOrder.findFirstOrThrow({
        where: { id: parsedOrderId, userId: session.user.id },
        include: {
            refunds: {
                select: {
                    amount: true,
                    status: true,
                    isAutomatic: true,
                    type: true,
                    serverAction: true,
                },
            },
            gameServer: { select: { ptServerId: true } },
        },
    });

    // Check if there are subsequent orders (e.g. upgrades) on the same gameserver.
    // If the user bought a server and then upgraded it, we can't refund the original
    // order because suspending the server would also void the upgrade they paid for.
    // The same goes for a free change (DOWNGRADE): it converted the value of this order into
    // runtime. Support handles these cases, see docs/server-upgrade.md.
    const block = await findWithdrawalBlock(order);

    const result = calculateWithdrawalEligibility(order, order.refunds);
    return {
        ...result,
        orderId: parsedOrderId,
        block,
        orderReference: order.stripeInvoiceNumber ?? order.id,
        ptServerId: order.gameServer?.ptServerId ?? null,
    };
}

/**
 * User self-service withdrawal request (Widerruf).
 * Creates a Stripe refund for the pro-rata unused amount.
 * The contract ends immediately upon withdrawal.
 */
export async function requestUserWithdrawal(orderId: string): Promise<
    // The client words the success toast itself, in the user's language
    { success: true; amountCents: number } | { success: false; message: string }
> {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    const { orderId: parsedOrderId } = refundRequestSchema.parse({ orderId });

    const order = await prisma.gameServerOrder.findFirstOrThrow({
        where: { id: parsedOrderId, userId: session.user.id },
        include: {
            refunds: {
                select: {
                    amount: true,
                    status: true,
                    isAutomatic: true,
                    type: true,
                    serverAction: true,
                },
            },
        },
    });

    // Validate withdrawal eligibility
    const eligibility = calculateWithdrawalEligibility(order, order.refunds);
    if (!eligibility.eligible) {
        return { success: false, message: eligibility.reason ?? 'Not eligible for withdrawal' };
    }

    // Same rule the refund dialog shows: reverting this order would also undo every later
    // order on the server (`revertToPreviousOrder` jumps to the order before this one).
    if (await findWithdrawalBlock(order)) return blockedByLaterOrder;

    if (!order.stripePaymentIntent && !order.stripeChargeId) {
        return { success: false, message: 'No Stripe payment found for this order' };
    }

    try {
        // Create refund record in DB as PENDING first
        // User self-service is always a WITHDRAWAL (Widerruf) — contract ends
        // For upgrade/renew orders, revert to previous state instead of suspending
        const withdrawalServerAction =
            order.type === 'UPGRADE' || order.type === 'RENEW' ? 'SHORTEN' : 'SUSPEND';

        // Re-checked under the lock shared with server changes: a free change made since the check
        // above would be undone by this refund. The second check stops a double submit.
        const refundRecord = await prisma.$transaction(async (tx) => {
            if (order.gameServerId) await lockServerChanges(tx, order.gameServerId);
            if (await findWithdrawalBlock(order, tx)) return 'BLOCKED' as const;
            const open = await tx.gameServerOrder.count({
                where: { ...openPaidOrderWhere(), id: order.id },
            });
            if (open === 0) return 'NOT_OPEN' as const;
            return tx.refund.create({
                data: {
                    orderId: order.id,
                    amount: eligibility.refundableAmountCents,
                    reason: 'Widerruf innerhalb der 14-Tage-Frist / Withdrawal within 14-day window',
                    status: 'PENDING',
                    type: 'WITHDRAWAL',
                    serverAction: withdrawalServerAction,
                    isAutomatic: true,
                    initiatedBy: null,
                },
            });
        });
        if (refundRecord === 'BLOCKED') return blockedByLaterOrder;
        if (refundRecord === 'NOT_OPEN') {
            return { success: false, message: 'A withdrawal of this order is already in progress' };
        }

        // An upgrade checkout that is still open was priced on the state this refund undoes.
        if (order.gameServerId) {
            await expireOpenUpgradeCheckouts(order.gameServerId, order.userId);
        }

        // Create the Stripe refund with idempotency key
        const refundParams: Stripe.RefundCreateParams = {
            amount: eligibility.refundableAmountCents,
            reason: 'requested_by_customer',
            metadata: {
                order_id: order.id,
                refund_record_id: refundRecord.id,
                user_id: session.user.id,
            },
        };

        if (order.stripePaymentIntent) {
            refundParams.payment_intent = order.stripePaymentIntent;
        } else if (order.stripeChargeId) {
            refundParams.charge = order.stripeChargeId;
        }

        const stripeRefund = await submitStripeRefund(
            stripe,
            refundRecord,
            refundParams,
            `refund-${order.id}-${refundRecord.id}`,
        );

        // Only persist the Stripe refund ID here if the webhook hasn't already
        // attached it. Status stays PENDING until the webhook confirms it —
        // that's the only path that runs undoRefundedOrder, so skipping it leaves the server live.
        await attachStripeRefundId(refundRecord.id, stripeRefund.id);

        // Recompute order refund status from current DB state so we never
        // clobber a newer status already written by a racing webhook.
        const orderRefundState = await syncOrderRefundStatus(order.id);
        const isFullRefund = orderRefundState?.orderRefundStatus === 'FULL';

        logger.info('User withdrawal (Widerruf) created', 'PAYMENT', {
            userId: session.user.id,
            gameServerId: order.gameServerId ?? undefined,
            details: {
                orderId: order.id,
                refundId: refundRecord.id,
                stripeRefundId: stripeRefund.id,
                amountCents: eligibility.refundableAmountCents,
                isFullRefund,
                type: 'WITHDRAWAL',
            },
        });

        return {
            success: true,
            amountCents: eligibility.refundableAmountCents,
        };
    } catch (error) {
        logger.error('Failed to create user withdrawal', 'PAYMENT', {
            userId: session.user.id,
            gameServerId: order.gameServerId ?? undefined,
            details: { orderId: order.id, error },
        });

        // Handle Stripe-specific errors
        if (error instanceof stripe.errors.StripeError) {
            if (error.code === 'charge_already_refunded') {
                return { success: false, message: 'This charge has already been fully refunded' };
            }
            if (error.code === 'amount_too_large') {
                return { success: false, message: 'Refund amount exceeds the original charge' };
            }
        }

        return { success: false, message: 'An error occurred while processing the refund' };
    }
}

const blockedByLaterOrder = {
    success: false as const,
    message:
        'This server was changed after this order, so the withdrawal has to be handled by our support. Please contact support.',
};

/**
 * Whether a later still-active paid order on the same gameserver (an upgrade, extension or free
 * change) blocks the self-service withdrawal, and which kind. Orders already ended/reverted by a
 * succeeded withdrawal or SHORTEN/SUSPEND refund don't count. Unapplied upgrades and pending
 * withdrawals (Stripe can still reject them) keep blocking earlier withdrawals.
 */
async function findWithdrawalBlock(
    order: { id: string; gameServerId: string | null; createdAt: Date },
    db: Prisma.TransactionClient = prisma,
): Promise<WithdrawalBlock | null> {
    if (!order.gameServerId) return null;
    const serverOrders = await db.gameServerOrder.findMany({
        where: { ...activePaidOrderWhere(), gameServerId: order.gameServerId },
        select: { id: true, type: true, createdAt: true },
    });
    return withdrawalBlock(order, serverOrders);
}

'use server';

import { auth } from '@/auth';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import { activePaidOrderWhere } from '@/lib/refund/activeOrders';
import { calculateWithdrawalEligibility } from '@/lib/refund/refundLogic';
import { stripe } from '@/lib/stripe';
import { refundRequestSchema } from '@/lib/validation/order';
import Stripe from 'stripe';
import { headers } from 'next/headers';

export type WithdrawalEligibilityResult = {
    eligible: boolean;
    refundableAmountCents: number;
    usedDays: number;
    totalDays: number;
    reason: string | null;
    orderId: string;
    hasUpgradeOrders: boolean;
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
    const hasUpgradeOrders = await hasLaterPaidOrders(order);

    const result = calculateWithdrawalEligibility(order, order.refunds);
    return {
        ...result,
        orderId: parsedOrderId,
        hasUpgradeOrders,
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
    if (await hasLaterPaidOrders(order)) {
        return {
            success: false,
            message:
                'This order was followed by another order on the same server and can no longer be withdrawn. Please contact support.',
        };
    }

    if (!order.stripePaymentIntent && !order.stripeChargeId) {
        return { success: false, message: 'No Stripe payment found for this order' };
    }

    try {
        // Create refund record in DB as PENDING first
        // User self-service is always a WITHDRAWAL (Widerruf) — contract ends
        // For upgrade/renew orders, revert to previous state instead of suspending
        const withdrawalServerAction =
            order.type === 'UPGRADE' || order.type === 'RENEW' ? 'SHORTEN' : 'SUSPEND';

        const refundRecord = await prisma.refund.create({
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

        const stripeRefund = await stripe.refunds.create(refundParams, {
            idempotencyKey: `refund-${order.id}-${refundRecord.id}`,
        });

        // Only persist the Stripe refund ID here. Status stays PENDING until the
        // webhook (refund.created / refund.updated) confirms it — that's the only
        // path that runs undoRefundedOrder, so skipping it leaves the server live.
        await prisma.refund.update({
            where: { id: refundRecord.id },
            data: {
                stripeRefundId: stripeRefund.id,
            },
        });

        // Calculate total refunded to determine refund status
        const totalRefunded =
            order.refunds
                .filter((r) => r.status === 'SUCCEEDED' || r.status === 'PENDING')
                .reduce((sum, r) => sum + r.amount, 0) + eligibility.refundableAmountCents;

        const priceCents = Math.round(order.price);
        const isFullRefund = totalRefunded >= priceCents;

        // Update order refund status
        await prisma.gameServerOrder.update({
            where: { id: order.id },
            data: {
                refundStatus: isFullRefund ? 'FULL' : 'PARTIAL',
                status: isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
            },
        });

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

/**
 * Whether a later still-active paid order exists on the same gameserver (e.g. an upgrade
 * or extension). Orders already ended/reverted by a withdrawal or SHORTEN/SUSPEND refund
 * are excluded, while unapplied active upgrades still block earlier withdrawals.
 */
async function hasLaterPaidOrders(order: {
    id: string;
    gameServerId: string | null;
    createdAt: Date;
}): Promise<boolean> {
    if (!order.gameServerId) return false;
    const count = await prisma.gameServerOrder.count({
        where: {
            ...activePaidOrderWhere(),
            gameServerId: order.gameServerId,
            id: { not: order.id },
            createdAt: { gt: order.createdAt },
        },
    });
    return count > 0;
}

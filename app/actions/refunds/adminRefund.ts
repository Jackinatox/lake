'use server';

import { auth } from '@/auth';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import { stripe } from '@/lib/stripe';
import { calculateWithdrawalEligibility } from '@/lib/refund/refundLogic';
import { attachStripeRefundId, syncOrderRefundStatus } from '@/lib/refund/refundReconciliation';
import { checkRefundReservation, submitStripeRefund } from '@/lib/refund/submitRefund';
import { adminRefundSchema, refundRequestSchema } from '@/lib/validation/order';
import { isOrderEndingRefund } from '@/lib/refund/activeOrders';
import { expireOpenUpgradeCheckouts, lockServerChanges } from '@/lib/upgrade/serverChangeGuards';
import Stripe from 'stripe';
import { headers } from 'next/headers';
import { RefundServerAction, RefundType } from '@/app/client/generated/browser';
import { formatEuro } from '@/lib/GlobalFunctions/formatEuro';

export type AdminRefundParams = {
    orderId: string;
    amountCents: number;
    /** Refunded + pending cents the admin saw when confirming, to refuse outdated confirmations */
    seenReservedCents: number;
    type: RefundType; // WITHDRAWAL (Widerruf) or REFUND (Erstattung)
    serverAction: RefundServerAction; // What to do with the server
    reason?: string;
    internalNote?: string;
};

/**
 * Admin-initiated refund or withdrawal.
 *
 * - WITHDRAWAL (Widerruf): Uses pro-rata calculation, contract ends.
 *   Admin can trigger this on behalf of a user. Amount is auto-calculated.
 * - REFUND (Erstattung): Custom amount, admin decides server impact.
 */
export async function adminRefund(
    params: AdminRefundParams,
): Promise<{ success: boolean; message: string }> {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    if (session.user.role !== 'admin') throw new Error('Unauthorized');

    const { orderId, amountCents, seenReservedCents, type, serverAction, reason, internalNote } =
        adminRefundSchema.parse(params);

    const order = await prisma.gameServerOrder.findUniqueOrThrow({
        where: { id: orderId },
        include: {
            user: { select: { email: true, name: true, username: true, id: true } },
        },
    });

    if (!order.stripePaymentIntent && !order.stripeChargeId) {
        return { success: false, message: 'No Stripe payment found for this order' };
    }

    const typeLabel = type === 'WITHDRAWAL' ? 'Withdrawal (Widerruf)' : 'Refund (Erstattung)';

    try {
        // Create refund record in DB as PENDING
        // Shares the lock with server changes, so a free change either already exists here or
        // sees this pending refund and is refused.
        const reservation = await prisma.$transaction(async (tx) => {
            if (order.gameServerId) await lockServerChanges(tx, order.gameServerId);
            // Not every order has a server, so lock the order too: concurrent refunds of it must
            // see each other before the balance is checked.
            await tx.$queryRaw`SELECT "id" FROM "GameServerOrder" WHERE "id" = ${order.id} FOR UPDATE`;
            const refunds = await tx.refund.findMany({ where: { orderId: order.id } });
            const check = checkRefundReservation(
                order.price,
                { amountCents, type, serverAction },
                seenReservedCents,
                refunds,
            );
            if (!check.ok) return check;

            const record = await tx.refund.create({
                data: {
                    orderId: order.id,
                    amount: amountCents,
                    reason:
                        reason ??
                        (type === 'WITHDRAWAL'
                            ? 'Admin-initiated withdrawal (Widerruf)'
                            : 'Admin-initiated refund'),
                    internalNote: internalNote ?? null,
                    status: 'PENDING',
                    type,
                    serverAction,
                    isAutomatic: false,
                    initiatedBy: session.user.id,
                },
            });
            return { ok: true as const, record };
        });
        if (!reservation.ok) {
            switch (reservation.reason) {
                case 'REFUNDS_CHANGED':
                    return {
                        success: false,
                        message:
                            'The refunds of this order have changed. Reload the page and check them before trying again.',
                    };
                case 'SERVER_ACTION_PENDING':
                    return {
                        success: false,
                        message:
                            'A refund that ends or reverts this order is still pending. Wait until it is confirmed, or choose a refund without a server action.',
                    };
                case 'EXCEEDS_BALANCE':
                    return {
                        success: false,
                        message: `Amount (${formatEuro(amountCents, 'de')}) exceeds remaining balance (${formatEuro(reservation.remainingCents, 'de')})`,
                    };
            }
        }
        const refundRecord = reservation.record;

        // An upgrade checkout that is still open was priced on the state this refund undoes.
        if (isOrderEndingRefund({ status: 'PENDING', type, serverAction }) && order.gameServerId) {
            await expireOpenUpgradeCheckouts(order.gameServerId, order.userId);
        }

        // Create the Stripe refund
        const refundParams: Stripe.RefundCreateParams = {
            amount: amountCents,
            reason: 'requested_by_customer',
            metadata: {
                order_id: order.id,
                refund_record_id: refundRecord.id,
                admin_id: session.user.id,
                refund_type: type,
                server_action: serverAction,
                internal_note: internalNote ?? '',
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
            `admin-refund-${order.id}-${refundRecord.id}`,
        );

        // Only persist the Stripe refund ID here if the webhook hasn't already
        // attached it. Status stays PENDING until the webhook confirms it —
        // the webhook is what runs undoRefundedOrder.
        await attachStripeRefundId(refundRecord.id, stripeRefund.id);

        // Recompute order refund status from current DB state so we never
        // clobber a newer status already written by a racing webhook.
        const orderRefundState = await syncOrderRefundStatus(order.id);
        const isFullRefund = orderRefundState?.orderRefundStatus === 'FULL';

        logger.info(`Admin ${typeLabel} created`, 'PAYMENT', {
            userId: order.userId,
            gameServerId: order.gameServerId ?? undefined,
            details: {
                adminUserId: session.user.id,
                orderId: order.id,
                refundId: refundRecord.id,
                stripeRefundId: stripeRefund.id,
                amountCents,
                type,
                serverAction,
                isFullRefund,
                targetUser: order.user.email,
                internalNote,
            },
        });

        return {
            success: true,
            message: `${typeLabel} of ${formatEuro(amountCents, 'de')} has been initiated for order ${order.id}`,
        };
    } catch (error) {
        logger.error(`Failed to create admin ${typeLabel}`, 'PAYMENT', {
            userId: order.userId,
            gameServerId: order.gameServerId ?? undefined,
            details: {
                adminUserId: session.user.id,
                orderId: order.id,
                amountCents,
                type,
                serverAction,
                error,
            },
        });

        if (error instanceof stripe.errors.StripeError) {
            if (error.code === 'charge_already_refunded') {
                return { success: false, message: 'This charge has already been fully refunded' };
            }
            if (error.code === 'amount_too_large') {
                return { success: false, message: 'Refund amount exceeds the original charge' };
            }
        }

        return { success: false, message: 'An error occurred while processing the request' };
    }
}

/**
 * Calculate admin withdrawal amount using the same pro-rata logic as user self-service.
 * This is used when admin selects WITHDRAWAL type to auto-calculate the amount.
 */
export async function calculateAdminWithdrawalAmount(orderId: string): Promise<{
    refundableAmountCents: number;
    usedDays: number;
    totalDays: number;
    eligible: boolean;
    reason: string | null;
}> {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    if (session.user.role !== 'admin') throw new Error('Unauthorized');
    const { orderId: parsedOrderId } = refundRequestSchema.parse({ orderId });

    const order = await prisma.gameServerOrder.findUniqueOrThrow({
        where: { id: parsedOrderId },
        include: { refunds: { select: { amount: true, status: true, isAutomatic: true } } },
    });

    // Use the same calculation but without the "already used self-service" check
    const result = calculateWithdrawalEligibility(order, []);
    return {
        refundableAmountCents: result.refundableAmountCents,
        usedDays: result.usedDays,
        totalDays: result.totalDays,
        eligible: result.eligible,
        reason: result.reason,
    };
}

/**
 * Get all refundable orders (for admin panel).
 */
export async function getRefundableOrders(page: number = 1, pageSize: number = 20) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    if (session.user.role !== 'admin') throw new Error('Unauthorized');

    const safePage = Number.isInteger(page) && page > 0 ? page : 1;
    const safePageSize =
        Number.isInteger(pageSize) && pageSize > 0 && pageSize <= 100 ? pageSize : 20;
    const skip = (safePage - 1) * safePageSize;

    const [orders, total] = await Promise.all([
        prisma.gameServerOrder.findMany({
            where: {
                status: { in: ['PAID', 'PARTIALLY_REFUNDED'] },
                stripePaymentIntent: { not: null },
            },
            include: {
                user: { select: { id: true, email: true, name: true, username: true } },
                refunds: { orderBy: { createdAt: 'desc' } },
                gameServer: { select: { ptServerId: true, name: true, status: true } },
                creationGameData: { select: { name: true } },
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: safePageSize,
        }),
        prisma.gameServerOrder.count({
            where: {
                status: { in: ['PAID', 'PARTIALLY_REFUNDED'] },
                stripePaymentIntent: { not: null },
            },
        }),
    ]);

    return { orders, total, page: safePage, pageSize: safePageSize };
}

/**
 * Get refund history for admin review.
 */
export async function getRefundHistory(page: number = 1, pageSize: number = 20) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    if (session.user.role !== 'admin') throw new Error('Unauthorized');

    const safePage = Number.isInteger(page) && page > 0 ? page : 1;
    const safePageSize =
        Number.isInteger(pageSize) && pageSize > 0 && pageSize <= 100 ? pageSize : 20;
    const skip = (safePage - 1) * safePageSize;

    const [refunds, total] = await Promise.all([
        prisma.refund.findMany({
            include: {
                order: {
                    include: {
                        user: { select: { id: true, email: true, name: true, username: true } },
                        creationGameData: { select: { name: true } },
                    },
                },
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: safePageSize,
        }),
        prisma.refund.count(),
    ]);

    return { refunds, total, page: safePage, pageSize: safePageSize };
}

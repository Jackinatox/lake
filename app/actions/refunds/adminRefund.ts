'use server';

import { RefundServerAction, RefundType } from '@/app/client/generated/browser';
import type { GameServerOrder, Refund } from '@/app/client/generated/client';
import { auth } from '@/auth';
import { formatEuro } from '@/lib/GlobalFunctions/formatEuro';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import {
    REFUND_IN_FLIGHT_LEASE_MS,
    calculateRemainingRefundableCents,
    calculateWithdrawalEligibility,
    isPastStaleReconcileWindow,
    isWithinStripeIdempotencyWindow,
} from '@/lib/refund/refundLogic';
import {
    claimUnsubmittedRefundInTx,
    finalizeSubmittedRefund,
    markUnsubmittedRefundFailed,
    releaseRefundLease,
} from '@/lib/refund/refundPersistence';
import {
    buildAdminRefundIdempotencyKey,
    buildAdminRefundStripeParams,
    executeStripeRefundWithRecovery,
    findMatchingStripeRefund,
    getStripeRefundErrorMessage,
    isPrismaUniqueConstraintError,
} from '@/lib/refund/stripeRefundExecution';
import { stripe } from '@/lib/stripe';
import { adminRefundSchema, refundRequestSchema } from '@/lib/validation/order';
import Stripe from 'stripe';
import { headers } from 'next/headers';

const REFUND_IN_PROGRESS_MESSAGE =
    'A refund is already being processed for this order. Please wait a moment and try again.';

const PENDING_VERIFICATION_MESSAGE =
    'A previous refund attempt for this order is still pending verification. Please retry the same refund or wait a couple of minutes.';

export type AdminRefundParams = {
    orderId: string;
    amountCents: number;
    type: RefundType; // WITHDRAWAL (Widerruf) or REFUND (Erstattung)
    serverAction: RefundServerAction; // What to do with the server
    reason?: string;
    internalNote?: string;
};

type AdminRefundOrder = GameServerOrder & {
    refunds: Refund[];
    user: { email: string; name: string; username: string | null; id: string };
};

type AdminRefundReservation =
    | { kind: 'rejected'; message: string }
    | { kind: 'created'; order: AdminRefundOrder; refundRecord: Refund }
    | { kind: 'reconcile'; order: AdminRefundOrder; refundRecord: Refund };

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

    const { orderId, amountCents, type, serverAction, reason, internalNote } =
        adminRefundSchema.parse(params);

    const typeLabel = type === 'WITHDRAWAL' ? 'Withdrawal (Widerruf)' : 'Refund (Erstattung)';

    for (let pass = 0; pass < 2; pass++) {
        let reservation: AdminRefundReservation;
        try {
            reservation = await prisma.$transaction(async (tx) => {
                // Serialize refund creation/reconciliation per order without holding
                // the Postgres transaction or row lock open across Stripe HTTP calls.
                await tx.$queryRaw`
                    SELECT "id" FROM "GameServerOrder" WHERE "id" = ${orderId} FOR UPDATE
                `;

                const order = await tx.gameServerOrder.findUniqueOrThrow({
                    where: { id: orderId },
                    include: {
                        refunds: true,
                        user: { select: { email: true, name: true, username: true, id: true } },
                    },
                });

                if (!order.stripePaymentIntent && !order.stripeChargeId) {
                    return {
                        kind: 'rejected',
                        message: 'No Stripe payment found for this order',
                    };
                }

                const now = new Date();
                const leaseUntil = new Date(now.getTime() + REFUND_IN_FLIGHT_LEASE_MS);
                const claim = await claimUnsubmittedRefundInTx(tx, order.refunds, now, leaseUntil);

                if (claim.status === 'in_flight') {
                    return { kind: 'rejected', message: REFUND_IN_PROGRESS_MESSAGE };
                }

                if (claim.status === 'claimed') {
                    return {
                        kind: 'reconcile',
                        order,
                        refundRecord: claim.refundRecord,
                    };
                }

                const { remainingBalanceCents } = calculateRemainingRefundableCents(
                    order.price,
                    order.refunds,
                );

                if (amountCents > remainingBalanceCents) {
                    return {
                        kind: 'rejected',
                        message: `Amount (${formatEuro(amountCents, 'de')}) exceeds remaining balance (${formatEuro(remainingBalanceCents, 'de')})`,
                    };
                }

                const refundRecord = await tx.refund.create({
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
                        inFlightUntil: leaseUntil,
                    },
                });

                return { kind: 'created', order, refundRecord };
            });
        } catch (error) {
            if (isPrismaUniqueConstraintError(error)) {
                return { success: false, message: REFUND_IN_PROGRESS_MESSAGE };
            }
            throw error;
        }

        if (reservation.kind === 'rejected') {
            return { success: false, message: reservation.message };
        }

        const { order, refundRecord } = reservation;

        if (reservation.kind === 'reconcile') {
            let existingStripeRefund: Stripe.Refund | null;
            try {
                existingStripeRefund = await findMatchingStripeRefund(
                    stripe,
                    order,
                    refundRecord.id,
                );
            } catch (lookupError) {
                await releaseRefundLease(refundRecord.id).catch(() => {});
                logger.error(`Failed to reconcile pending admin ${typeLabel}`, 'PAYMENT', {
                    userId: order.userId,
                    gameServerId: order.gameServerId ?? undefined,
                    details: {
                        adminUserId: session.user.id,
                        orderId: order.id,
                        refundId: refundRecord.id,
                        amountCents,
                        type,
                        serverAction,
                        error: lookupError,
                    },
                });
                return {
                    success: false,
                    message: 'An error occurred while processing the request',
                };
            }

            const isSameAdminAttempt =
                !refundRecord.isAutomatic &&
                refundRecord.amount === amountCents &&
                refundRecord.type === type &&
                refundRecord.serverAction === serverAction;

            if (existingStripeRefund) {
                const refundDidNotFail =
                    existingStripeRefund.status !== 'failed' &&
                    existingStripeRefund.status !== 'canceled';

                try {
                    const orderRefundUpdate = await finalizeSubmittedRefund(
                        order.id,
                        order.price,
                        refundRecord.id,
                        existingStripeRefund,
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                        },
                    );

                    if (isSameAdminAttempt && refundDidNotFail) {
                        logger.info(`Recovered existing admin ${typeLabel}`, 'PAYMENT', {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: existingStripeRefund.id,
                                amountCents: refundRecord.amount,
                                type: refundRecord.type,
                                serverAction: refundRecord.serverAction,
                                isFullRefund: orderRefundUpdate.isFullRefund,
                                targetUser: order.user.email,
                                internalNote: refundRecord.internalNote,
                            },
                        });
                        return {
                            success: true,
                            message: `${typeLabel} of ${formatEuro(amountCents, 'de')} has been initiated for order ${order.id}`,
                        };
                    }
                } catch (dbError) {
                    logger.error(
                        `Failed to finalize reconciled admin ${typeLabel} in database`,
                        'PAYMENT',
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: existingStripeRefund.id,
                                error: dbError,
                            },
                        },
                    );
                    if (isSameAdminAttempt && refundDidNotFail) {
                        return {
                            success: true,
                            message: `${typeLabel} of ${formatEuro(amountCents, 'de')} has been initiated for order ${order.id}`,
                        };
                    }
                    return {
                        success: false,
                        message: 'An error occurred while processing the request',
                    };
                }

                // Either an unrelated/user refund finished or Stripe marked it failed/canceled.
                // Re-evaluate remaining balance on pass 2.
                continue;
            }

            const now = new Date();
            if (
                isSameAdminAttempt &&
                isWithinStripeIdempotencyWindow(refundRecord.createdAt, now)
            ) {
                // Replay the exact same Stripe request and idempotency key below.
            } else if (isPastStaleReconcileWindow(refundRecord.createdAt, now)) {
                await markUnsubmittedRefundFailed(refundRecord.id);
                continue;
            } else {
                await releaseRefundLease(refundRecord.id).catch(() => {});
                return { success: false, message: PENDING_VERIFICATION_MESSAGE };
            }
        }

        const refundParams = buildAdminRefundStripeParams(order, refundRecord, session.user.id);
        const idempotencyKey = buildAdminRefundIdempotencyKey(order.id, refundRecord.id);

        return await executeStripeRefundWithRecovery<{ success: boolean; message: string }>({
            stripeClient: stripe,
            order,
            refundRecordId: refundRecord.id,
            refundParams,
            idempotencyKey,
            onSucceeded: async (stripeRefund) => {
                // Only persist the Stripe refund ID here. Status stays PENDING until the
                // webhook confirms it — the webhook is what runs undoRefundedOrder.
                let isFullRefund = false;
                try {
                    const orderRefundUpdate = await finalizeSubmittedRefund(
                        order.id,
                        order.price,
                        refundRecord.id,
                        stripeRefund,
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                        },
                    );
                    isFullRefund = orderRefundUpdate.isFullRefund;
                } catch (dbError) {
                    logger.error(
                        `Stripe admin ${typeLabel} succeeded but failed to update database`,
                        'PAYMENT',
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: stripeRefund.id,
                                error: dbError,
                            },
                        },
                    );
                }

                if (stripeRefund.status === 'failed' || stripeRefund.status === 'canceled') {
                    logger.error(
                        `Stripe returned terminal failed/canceled admin ${typeLabel}`,
                        'PAYMENT',
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: stripeRefund.id,
                                stripeStatus: stripeRefund.status,
                            },
                        },
                    );
                    return {
                        success: false,
                        message: 'An error occurred while processing the request',
                    };
                }

                logger.info(`Admin ${typeLabel} created`, 'PAYMENT', {
                    userId: order.userId,
                    gameServerId: order.gameServerId ?? undefined,
                    details: {
                        adminUserId: session.user.id,
                        orderId: order.id,
                        refundId: refundRecord.id,
                        stripeRefundId: stripeRefund.id,
                        amountCents: refundRecord.amount,
                        type: refundRecord.type,
                        serverAction: refundRecord.serverAction,
                        isFullRefund,
                        targetUser: order.user.email,
                        internalNote: refundRecord.internalNote,
                    },
                });

                return {
                    success: true,
                    message: `${typeLabel} of ${formatEuro(refundRecord.amount, 'de')} has been initiated for order ${order.id}`,
                };
            },
            onDefiniteRejection: async (error) => {
                await markUnsubmittedRefundFailed(refundRecord.id).catch((cleanupError) => {
                    logger.error(
                        `Failed to mark rejected admin ${typeLabel} as FAILED`,
                        'PAYMENT',
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                error: cleanupError,
                            },
                        },
                    );
                });

                logger.error(`Failed to create admin ${typeLabel}`, 'PAYMENT', {
                    userId: order.userId,
                    gameServerId: order.gameServerId ?? undefined,
                    details: {
                        adminUserId: session.user.id,
                        orderId: order.id,
                        refundId: refundRecord.id,
                        amountCents: refundRecord.amount,
                        type: refundRecord.type,
                        serverAction: refundRecord.serverAction,
                        error,
                    },
                });

                return {
                    success: false,
                    message: getStripeRefundErrorMessage(
                        error,
                        'An error occurred while processing the request',
                    ),
                };
            },
            onRecoveredFromStripe: async (matchedStripeRefund) => {
                let isFullRefund = false;
                try {
                    const orderRefundUpdate = await finalizeSubmittedRefund(
                        order.id,
                        order.price,
                        refundRecord.id,
                        matchedStripeRefund,
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                        },
                    );
                    isFullRefund = orderRefundUpdate.isFullRefund;
                } catch (dbError) {
                    logger.error(
                        `Recovered Stripe admin ${typeLabel} but failed to persist in database`,
                        'PAYMENT',
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: matchedStripeRefund.id,
                                error: dbError,
                            },
                        },
                    );
                }

                if (
                    matchedStripeRefund.status === 'failed' ||
                    matchedStripeRefund.status === 'canceled'
                ) {
                    return {
                        success: false,
                        message: 'An error occurred while processing the request',
                    };
                }

                logger.info(`Admin ${typeLabel} recovered after Stripe error`, 'PAYMENT', {
                    userId: order.userId,
                    gameServerId: order.gameServerId ?? undefined,
                    details: {
                        adminUserId: session.user.id,
                        orderId: order.id,
                        refundId: refundRecord.id,
                        stripeRefundId: matchedStripeRefund.id,
                        amountCents: refundRecord.amount,
                        type: refundRecord.type,
                        serverAction: refundRecord.serverAction,
                        isFullRefund,
                        targetUser: order.user.email,
                        internalNote: refundRecord.internalNote,
                    },
                });

                return {
                    success: true,
                    message: `${typeLabel} of ${formatEuro(refundRecord.amount, 'de')} has been initiated for order ${order.id}`,
                };
            },
            onAmbiguousFailure: async (error, recoveryLookupError) => {
                await releaseRefundLease(refundRecord.id).catch((releaseError) => {
                    logger.error(
                        `Failed to release lease after ambiguous Stripe error for admin ${typeLabel}`,
                        'PAYMENT',
                        {
                            userId: order.userId,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                adminUserId: session.user.id,
                                orderId: order.id,
                                refundId: refundRecord.id,
                                error: releaseError,
                            },
                        },
                    );
                });

                logger.error(
                    `Failed to create admin ${typeLabel} (ambiguous Stripe error)`,
                    'PAYMENT',
                    {
                        userId: order.userId,
                        gameServerId: order.gameServerId ?? undefined,
                        details: {
                            adminUserId: session.user.id,
                            orderId: order.id,
                            refundId: refundRecord.id,
                            amountCents: refundRecord.amount,
                            type: refundRecord.type,
                            serverAction: refundRecord.serverAction,
                            error,
                            recoveryLookupError,
                        },
                    },
                );

                return {
                    success: false,
                    message: getStripeRefundErrorMessage(
                        error,
                        'An error occurred while processing the request',
                    ),
                };
            },
        });
    }

    return { success: false, message: 'An error occurred while processing the request' };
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

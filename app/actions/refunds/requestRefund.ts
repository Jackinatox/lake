'use server';

import type { GameServerOrder, Refund } from '@/app/client/generated/client';
import { auth } from '@/auth';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import {
    REFUND_IN_FLIGHT_LEASE_MS,
    calculateWithdrawalEligibility,
    isBlockingWithdrawalRefund,
    isPastStaleReconcileWindow,
    isRefundInFlight,
    isUnsubmittedPendingRefund,
    isWithinStripeIdempotencyWindow,
} from '@/lib/refund/refundLogic';
import {
    claimUnsubmittedRefundInTx,
    finalizeSubmittedRefund,
    markUnsubmittedRefundFailed,
    releaseRefundLease,
} from '@/lib/refund/refundPersistence';
import {
    buildUserWithdrawalIdempotencyKey,
    buildUserWithdrawalStripeParams,
    executeStripeRefundWithRecovery,
    findMatchingStripeRefund,
    getStripeRefundErrorMessage,
    isPrismaUniqueConstraintError,
} from '@/lib/refund/stripeRefundExecution';
import { stripe } from '@/lib/stripe';
import { refundRequestSchema } from '@/lib/validation/order';
import Stripe from 'stripe';
import { headers } from 'next/headers';

const REFUND_IN_PROGRESS_MESSAGE =
    'A refund is already being processed for this order. Please wait a moment and try again.';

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

type OrderWithRefunds = GameServerOrder & { refunds: Refund[] };

type UserWithdrawalReservation =
    | { kind: 'rejected'; message: string }
    | { kind: 'created'; order: OrderWithRefunds; refundRecord: Refund }
    | { kind: 'reconcile'; order: OrderWithRefunds; refundRecord: Refund };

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
                    id: true,
                    amount: true,
                    status: true,
                    isAutomatic: true,
                    stripeRefundId: true,
                    inFlightUntil: true,
                    createdAt: true,
                },
            },
            gameServer: { select: { ptServerId: true } },
        },
    });

    // Check if there are subsequent orders (e.g. upgrades) on the same gameserver.
    // If the user bought a server and then upgraded it, we can't refund the original
    // order because suspending the server would also void the upgrade they paid for.
    const hasUpgradeOrders = await hasLaterPaidOrders(order);
    const now = new Date();
    const unsubmitted = order.refunds.find(isUnsubmittedPendingRefund);

    let result: ReturnType<typeof calculateWithdrawalEligibility>;
    if (unsubmitted && isRefundInFlight(unsubmitted, now)) {
        result = {
            eligible: false,
            refundableAmountCents: 0,
            usedDays: 0,
            totalDays: 0,
            reason: REFUND_IN_PROGRESS_MESSAGE,
        };
    } else if (unsubmitted && !isRefundInFlight(unsubmitted, now) && unsubmitted.isAutomatic) {
        const otherRefunds = order.refunds.filter((r) => r.id !== unsubmitted.id);
        const baseResult = calculateWithdrawalEligibility(order, otherRefunds, now);

        if (
            isWithinStripeIdempotencyWindow(unsubmitted.createdAt, now) &&
            (order.status === 'PAID' || order.status === 'PARTIALLY_REFUNDED') &&
            order.refundStatus !== 'FULL' &&
            unsubmitted.amount > 0 &&
            !otherRefunds.some((r) => r.isAutomatic && isBlockingWithdrawalRefund(r, now))
        ) {
            // Match the exact idempotent replay amount even if the previous attempt
            // experienced an ambiguous failure near the 14-day window boundary.
            const createdAt = new Date(order.createdAt);
            const expiresAt = new Date(order.expiresAt);
            const totalMs = expiresAt.getTime() - createdAt.getTime();
            const usedMs = Math.max(0, now.getTime() - createdAt.getTime());
            const totalDays = Math.max(1, Math.ceil(totalMs / (1000 * 60 * 60 * 24)));
            const usedDays = Math.floor(usedMs / (1000 * 60 * 60 * 24));
            result = {
                eligible: true,
                refundableAmountCents: unsubmitted.amount,
                usedDays,
                totalDays,
                reason: null,
            };
        } else {
            result = baseResult;
        }
    } else {
        result = calculateWithdrawalEligibility(order, order.refunds, now);
    }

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

    for (let pass = 0; pass < 2; pass++) {
        let reservation: UserWithdrawalReservation;
        try {
            reservation = await prisma.$transaction(async (tx) => {
                // Serialize refund creation/reconciliation per order without holding
                // the Postgres transaction or row lock open across Stripe HTTP calls.
                await tx.$queryRaw`
                    SELECT "id" FROM "GameServerOrder"
                    WHERE "id" = ${parsedOrderId} AND "userId" = ${session.user.id}
                    FOR UPDATE
                `;

                const order = await tx.gameServerOrder.findFirstOrThrow({
                    where: { id: parsedOrderId, userId: session.user.id },
                    include: { refunds: true },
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

                const eligibility = calculateWithdrawalEligibility(order, order.refunds, now);
                if (!eligibility.eligible) {
                    return {
                        kind: 'rejected',
                        message: eligibility.reason ?? 'Not eligible for withdrawal',
                    };
                }

                // Same rule the refund dialog shows: reverting this order would also undo every later
                // order on the server (`revertToPreviousOrder` jumps to the order before this one).
                if (await hasLaterPaidOrders(order, tx)) {
                    return {
                        kind: 'rejected',
                        message:
                            'This order was followed by another order on the same server and can no longer be withdrawn. Please contact support.',
                    };
                }

                // User self-service is always a WITHDRAWAL (Widerruf) — contract ends
                // For upgrade/renew orders, revert to previous state instead of suspending
                const withdrawalServerAction =
                    order.type === 'UPGRADE' || order.type === 'RENEW' ? 'SHORTEN' : 'SUSPEND';

                const refundRecord = await tx.refund.create({
                    data: {
                        orderId: order.id,
                        amount: eligibility.refundableAmountCents,
                        reason: 'Widerruf innerhalb der 14-Tage-Frist / Withdrawal within 14-day window',
                        status: 'PENDING',
                        type: 'WITHDRAWAL',
                        serverAction: withdrawalServerAction,
                        isAutomatic: true,
                        initiatedBy: null,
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
                logger.error('Failed to reconcile pending withdrawal with Stripe', 'PAYMENT', {
                    userId: session.user.id,
                    gameServerId: order.gameServerId ?? undefined,
                    details: { orderId: order.id, refundId: refundRecord.id, error: lookupError },
                });
                return {
                    success: false,
                    message: 'An error occurred while processing the refund',
                };
            }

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
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                        },
                    );

                    if (refundRecord.isAutomatic && refundDidNotFail) {
                        logger.info('Recovered existing user withdrawal (Widerruf)', 'PAYMENT', {
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: existingStripeRefund.id,
                                amountCents: refundRecord.amount,
                                isFullRefund: orderRefundUpdate.isFullRefund,
                                type: 'WITHDRAWAL',
                            },
                        });
                        return { success: true, amountCents: refundRecord.amount };
                    }
                } catch (dbError) {
                    logger.error(
                        'Failed to finalize reconciled withdrawal in database',
                        'PAYMENT',
                        {
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: existingStripeRefund.id,
                                error: dbError,
                            },
                        },
                    );
                    if (refundRecord.isAutomatic && refundDidNotFail) {
                        return { success: true, amountCents: refundRecord.amount };
                    }
                    return {
                        success: false,
                        message: 'An error occurred while processing the refund',
                    };
                }

                // Either an admin refund placeholder finished or Stripe marked the earlier attempt
                // failed/canceled — evaluate fresh eligibility on pass 2.
                continue;
            }

            const now = new Date();
            if (
                refundRecord.isAutomatic &&
                isWithinStripeIdempotencyWindow(refundRecord.createdAt, now)
            ) {
                if (
                    (order.status !== 'PAID' && order.status !== 'PARTIALLY_REFUNDED') ||
                    order.refundStatus === 'FULL'
                ) {
                    await markUnsubmittedRefundFailed(refundRecord.id).catch(() => {});
                    return {
                        success: false,
                        message: 'Order is not in a refundable state',
                    };
                }

                if (await hasLaterPaidOrders(order)) {
                    if (isPastStaleReconcileWindow(refundRecord.createdAt, now)) {
                        await markUnsubmittedRefundFailed(refundRecord.id).catch(() => {});
                    } else {
                        await releaseRefundLease(refundRecord.id).catch(() => {});
                    }
                    return {
                        success: false,
                        message:
                            'This order was followed by another order on the same server and can no longer be withdrawn. Please contact support.',
                    };
                }
                // Replay the exact same Stripe request and idempotency key below.
            } else if (isPastStaleReconcileWindow(refundRecord.createdAt, now)) {
                await markUnsubmittedRefundFailed(refundRecord.id);
                continue;
            } else {
                await releaseRefundLease(refundRecord.id).catch(() => {});
                return { success: false, message: REFUND_IN_PROGRESS_MESSAGE };
            }
        }

        const refundParams = buildUserWithdrawalStripeParams(order, refundRecord, session.user.id);
        const idempotencyKey = buildUserWithdrawalIdempotencyKey(order.id, refundRecord.id);

        return await executeStripeRefundWithRecovery<
            { success: true; amountCents: number } | { success: false; message: string }
        >({
            stripeClient: stripe,
            order,
            refundRecordId: refundRecord.id,
            refundParams,
            idempotencyKey,
            onSucceeded: async (stripeRefund) => {
                // Only persist the Stripe refund ID here. Status stays PENDING until the
                // webhook (refund.created / refund.updated) confirms it — that's the only
                // path that runs undoRefundedOrder, so skipping it leaves the server live.
                let isFullRefund = false;
                try {
                    const orderRefundUpdate = await finalizeSubmittedRefund(
                        order.id,
                        order.price,
                        refundRecord.id,
                        stripeRefund,
                        {
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                        },
                    );
                    isFullRefund = orderRefundUpdate.isFullRefund;
                } catch (dbError) {
                    logger.error(
                        'Stripe withdrawal succeeded but failed to update database',
                        'PAYMENT',
                        {
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                orderId: order.id,
                                refundId: refundRecord.id,
                                stripeRefundId: stripeRefund.id,
                                error: dbError,
                            },
                        },
                    );
                }

                if (stripeRefund.status === 'failed' || stripeRefund.status === 'canceled') {
                    logger.error('Stripe returned terminal failed/canceled withdrawal', 'PAYMENT', {
                        userId: session.user.id,
                        gameServerId: order.gameServerId ?? undefined,
                        details: {
                            orderId: order.id,
                            refundId: refundRecord.id,
                            stripeRefundId: stripeRefund.id,
                            stripeStatus: stripeRefund.status,
                        },
                    });
                    return {
                        success: false,
                        message: 'An error occurred while processing the refund',
                    };
                }

                logger.info('User withdrawal (Widerruf) created', 'PAYMENT', {
                    userId: session.user.id,
                    gameServerId: order.gameServerId ?? undefined,
                    details: {
                        orderId: order.id,
                        refundId: refundRecord.id,
                        stripeRefundId: stripeRefund.id,
                        amountCents: refundRecord.amount,
                        isFullRefund,
                        type: 'WITHDRAWAL',
                    },
                });

                return {
                    success: true,
                    amountCents: refundRecord.amount,
                };
            },
            onDefiniteRejection: async (error) => {
                await markUnsubmittedRefundFailed(refundRecord.id).catch((cleanupError) => {
                    logger.error('Failed to mark rejected withdrawal as FAILED', 'PAYMENT', {
                        userId: session.user.id,
                        gameServerId: order.gameServerId ?? undefined,
                        details: {
                            orderId: order.id,
                            refundId: refundRecord.id,
                            error: cleanupError,
                        },
                    });
                });

                logger.error('Failed to create user withdrawal', 'PAYMENT', {
                    userId: session.user.id,
                    gameServerId: order.gameServerId ?? undefined,
                    details: { orderId: order.id, refundId: refundRecord.id, error },
                });

                return {
                    success: false,
                    message: getStripeRefundErrorMessage(
                        error,
                        'An error occurred while processing the refund',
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
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                        },
                    );
                    isFullRefund = orderRefundUpdate.isFullRefund;
                } catch (dbError) {
                    logger.error(
                        'Recovered Stripe withdrawal but failed to persist in database',
                        'PAYMENT',
                        {
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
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
                        message: 'An error occurred while processing the refund',
                    };
                }

                logger.info('User withdrawal (Widerruf) recovered after Stripe error', 'PAYMENT', {
                    userId: session.user.id,
                    gameServerId: order.gameServerId ?? undefined,
                    details: {
                        orderId: order.id,
                        refundId: refundRecord.id,
                        stripeRefundId: matchedStripeRefund.id,
                        amountCents: refundRecord.amount,
                        isFullRefund,
                        type: 'WITHDRAWAL',
                    },
                });

                return {
                    success: true,
                    amountCents: refundRecord.amount,
                };
            },
            onAmbiguousFailure: async (error, recoveryLookupError) => {
                await releaseRefundLease(refundRecord.id).catch((releaseError) => {
                    logger.error(
                        'Failed to release lease after ambiguous Stripe error',
                        'PAYMENT',
                        {
                            userId: session.user.id,
                            gameServerId: order.gameServerId ?? undefined,
                            details: {
                                orderId: order.id,
                                refundId: refundRecord.id,
                                error: releaseError,
                            },
                        },
                    );
                });

                logger.error(
                    'Failed to create user withdrawal (ambiguous Stripe error)',
                    'PAYMENT',
                    {
                        userId: session.user.id,
                        gameServerId: order.gameServerId ?? undefined,
                        details: {
                            orderId: order.id,
                            refundId: refundRecord.id,
                            error,
                            recoveryLookupError,
                        },
                    },
                );

                return {
                    success: false,
                    message: getStripeRefundErrorMessage(
                        error,
                        'An error occurred while processing the refund',
                    ),
                };
            },
        });
    }

    return { success: false, message: 'An error occurred while processing the refund' };
}

/** Whether a later paid order exists on the same gameserver (e.g. an upgrade or extension). */
async function hasLaterPaidOrders(
    order: {
        id: string;
        gameServerId: string | null;
        createdAt: Date;
    },
    db: Pick<typeof prisma, 'gameServerOrder'> = prisma,
): Promise<boolean> {
    if (!order.gameServerId) return false;
    const count = await db.gameServerOrder.count({
        where: {
            gameServerId: order.gameServerId,
            id: { not: order.id },
            status: { in: ['PAID', 'PARTIALLY_REFUNDED'] },
            createdAt: { gt: order.createdAt },
        },
    });
    return count > 0;
}

import {
    OrderType,
    RefundServerAction,
    RefundStripeStatus,
    RefundType,
} from '@/app/client/generated/client';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import {
    sendInvoiceEmail,
    sendRefundEmail,
    sendWithdrawalEmail,
} from '@/lib/email/sendEmailEmailsFromLake';
import {
    isPrismaUniqueConstraintError,
    mapStripeRefundStatus,
    syncOrderRefundStatus,
    SyncOrderRefundStatusDb,
} from '@/lib/refund/refundReconciliation';
import { undoRefundedOrder } from '@/lib/refund/undoRefundedOrder';
import Stripe from 'stripe';

export type RefundWebhookOrderSummary = {
    id: string;
    userId: string;
    gameServerId: string | null;
    stripePaymentIntent: string | null;
    stripeChargeId: string | null;
};

export type RefundWebhookRecord = {
    id: string;
    orderId: string;
    stripeRefundId: string | null;
    receiptNumber: string | null;
    amount: number;
    reason: string | null;
    status: RefundStripeStatus;
    type: RefundType;
    serverAction: RefundServerAction;
    order: RefundWebhookOrderSummary;
};

export type RefundWebhookDb = SyncOrderRefundStatusDb & {
    refund: {
        findUnique: (args: {
            where: { stripeRefundId: string } | { id: string };
            include: { order: true };
        }) => Promise<RefundWebhookRecord | null>;
        updateMany: (args: {
            where: {
                id: string;
                stripeRefundId?: null;
                receiptNumber?: null;
                status?: { not: RefundStripeStatus } | { notIn: RefundStripeStatus[] };
            };
            data: {
                stripeRefundId?: string;
                status?: RefundStripeStatus;
                receiptNumber?: string;
            };
        }) => Promise<{ count: number }>;
        create: (args: {
            data: {
                orderId: string;
                stripeRefundId: string;
                receiptNumber: string | null;
                amount: number;
                reason: string;
                internalNote: string;
                status: RefundStripeStatus;
                type: RefundType;
                serverAction: RefundServerAction;
                isAutomatic: boolean;
                initiatedBy: string | null;
            };
        }) => Promise<unknown>;
    };
    gameServerOrder: {
        findFirst: (args: {
            where: { stripePaymentIntent: string } | { stripeChargeId: string };
        }) => Promise<{ id: string; userId: string; gameServerId: string | null } | null>;
        findUniqueOrThrow: (args: {
            where: { id: string };
            include: {
                user: { select: { email: true; name: true } };
                creationGameData: { select: { name: true } };
                refunds: { where: { status: 'SUCCEEDED' } };
            };
        }) => Promise<{
            user: { email: string; name: string | null };
            creationGameData: { name: string };
            type: OrderType;
            price: number;
            refunds: Array<{ amount: number }>;
        }>;
    };
};

export type HandleRefundUpdatedDeps = {
    prisma: RefundWebhookDb;
    logger: Pick<typeof logger, 'info' | 'warn' | 'error'>;
    undoRefundedOrder: typeof undoRefundedOrder;
    sendRefundEmail: typeof sendRefundEmail;
    sendWithdrawalEmail: typeof sendWithdrawalEmail;
    syncOrderRefundStatus: typeof syncOrderRefundStatus;
};

type ResolvedRefundWebhookDeps = {
    db: RefundWebhookDb;
    log: Pick<typeof logger, 'info' | 'warn' | 'error'>;
    undoRefundedOrder: typeof undoRefundedOrder;
    sendRefundEmail: typeof sendRefundEmail;
    sendWithdrawalEmail: typeof sendWithdrawalEmail;
    syncOrderRefundStatus: (orderId: string) => ReturnType<typeof syncOrderRefundStatus>;
};

function getStripeRefundPaymentIds(refund: Stripe.Refund): {
    paymentIntentId: string | undefined;
    chargeId: string | undefined;
} {
    const paymentIntentId =
        typeof refund.payment_intent === 'string'
            ? refund.payment_intent
            : refund.payment_intent?.id;
    const chargeId = typeof refund.charge === 'string' ? refund.charge : refund.charge?.id;
    return { paymentIntentId, chargeId };
}

/**
 * Look up the Refund record by `stripeRefundId`, or fall back to
 * `refund.metadata.refund_record_id` when the webhook arrives before the server
 * action persists `stripeRefundId`.
 */
async function resolveRefundRecord(
    refund: Stripe.Refund,
    { db, log }: ResolvedRefundWebhookDeps,
): Promise<RefundWebhookRecord | null> {
    const existingByStripeId = await db.refund.findUnique({
        where: { stripeRefundId: refund.id },
        include: { order: true },
    });
    if (existingByStripeId) {
        return existingByStripeId;
    }

    const metadataRefundRecordId = refund.metadata?.refund_record_id?.trim() || undefined;
    if (!metadataRefundRecordId) {
        return null;
    }

    const candidate = await db.refund.findUnique({
        where: { id: metadataRefundRecordId },
        include: { order: true },
    });
    if (!candidate) {
        log.warn(
            'refund.updated: metadata.refund_record_id not found, falling back to external reconciliation',
            'PAYMENT',
            {
                details: {
                    stripeRefundId: refund.id,
                    metadataRefundRecordId,
                },
            },
        );
        return null;
    }

    if (candidate.stripeRefundId !== null && candidate.stripeRefundId !== refund.id) {
        log.warn(
            'refund.updated: Candidate refund record already linked to a different stripeRefundId',
            'PAYMENT',
            {
                userId: candidate.order.userId,
                gameServerId: candidate.order.gameServerId ?? undefined,
                details: {
                    refundRecordId: candidate.id,
                    existingStripeRefundId: candidate.stripeRefundId,
                    incomingStripeRefundId: refund.id,
                },
            },
        );
        return null;
    }

    const metadataOrderId = refund.metadata?.order_id?.trim() || undefined;
    if (metadataOrderId && candidate.orderId !== metadataOrderId) {
        log.warn(
            'refund.updated: metadata.order_id mismatch on candidate refund record',
            'PAYMENT',
            {
                userId: candidate.order.userId,
                gameServerId: candidate.order.gameServerId ?? undefined,
                details: {
                    refundRecordId: candidate.id,
                    candidateOrderId: candidate.orderId,
                    metadataOrderId,
                    stripeRefundId: refund.id,
                },
            },
        );
        return null;
    }

    if (candidate.amount !== refund.amount) {
        log.warn('refund.updated: Amount mismatch on candidate refund record', 'PAYMENT', {
            userId: candidate.order.userId,
            gameServerId: candidate.order.gameServerId ?? undefined,
            details: {
                refundRecordId: candidate.id,
                candidateAmount: candidate.amount,
                refundAmount: refund.amount,
                stripeRefundId: refund.id,
            },
        });
        return null;
    }

    const { paymentIntentId, chargeId } = getStripeRefundPaymentIds(refund);
    if (
        paymentIntentId &&
        candidate.order.stripePaymentIntent &&
        paymentIntentId !== candidate.order.stripePaymentIntent
    ) {
        log.warn('refund.updated: payment_intent mismatch on candidate refund record', 'PAYMENT', {
            userId: candidate.order.userId,
            gameServerId: candidate.order.gameServerId ?? undefined,
            details: {
                refundRecordId: candidate.id,
                orderPaymentIntent: candidate.order.stripePaymentIntent,
                refundPaymentIntent: paymentIntentId,
                stripeRefundId: refund.id,
            },
        });
        return null;
    }

    if (chargeId && candidate.order.stripeChargeId && chargeId !== candidate.order.stripeChargeId) {
        log.warn('refund.updated: charge mismatch on candidate refund record', 'PAYMENT', {
            userId: candidate.order.userId,
            gameServerId: candidate.order.gameServerId ?? undefined,
            details: {
                refundRecordId: candidate.id,
                orderChargeId: candidate.order.stripeChargeId,
                refundChargeId: chargeId,
                stripeRefundId: refund.id,
            },
        });
        return null;
    }

    if (candidate.stripeRefundId === refund.id) {
        return candidate;
    }

    try {
        const attachResult = await db.refund.updateMany({
            where: {
                id: candidate.id,
                stripeRefundId: null,
            },
            data: {
                stripeRefundId: refund.id,
            },
        });

        if (attachResult.count === 1) {
            log.info(
                'refund.updated: Attached stripeRefundId via metadata.refund_record_id',
                'PAYMENT',
                {
                    userId: candidate.order.userId,
                    gameServerId: candidate.order.gameServerId ?? undefined,
                    details: {
                        refundRecordId: candidate.id,
                        stripeRefundId: refund.id,
                        orderId: candidate.orderId,
                    },
                },
            );
            return { ...candidate, stripeRefundId: refund.id };
        }

        // Concurrent webhook or server action updated candidate.id first.
        const refreshed = await db.refund.findUnique({
            where: { stripeRefundId: refund.id },
            include: { order: true },
        });
        if (refreshed) {
            return refreshed;
        }

        log.warn(
            'refund.updated: Candidate refund record was concurrently attached to a different stripeRefundId',
            'PAYMENT',
            {
                userId: candidate.order.userId,
                gameServerId: candidate.order.gameServerId ?? undefined,
                details: {
                    refundRecordId: candidate.id,
                    stripeRefundId: refund.id,
                },
            },
        );
        return null;
    } catch (attachError) {
        if (isPrismaUniqueConstraintError(attachError)) {
            return db.refund.findUnique({
                where: { stripeRefundId: refund.id },
                include: { order: true },
            });
        }
        throw attachError;
    }
}

/**
 * Handle refund.created and refund.updated webhooks.
 * This is the primary handler for updating refund state in the DB.
 * Never trust the API response — only update from this webhook.
 *
 * Both events route here because card refunds often arrive already SUCCEEDED
 * on refund.created and never fire refund.updated (no status transition).
 * The undo + email side effects are gated on an atomic transition into SUCCEEDED
 * so concurrent deliveries and replays remain idempotent.
 */
export async function handleRefundUpdated(
    refund: Stripe.Refund,
    deps?: Partial<HandleRefundUpdatedDeps>,
) {
    let userId: string | undefined;
    let gameServerId: string | undefined;

    const db: RefundWebhookDb = deps?.prisma ?? prisma;
    const log = deps?.logger ?? logger;
    const resolvedDeps: ResolvedRefundWebhookDeps = {
        db,
        log,
        undoRefundedOrder: deps?.undoRefundedOrder ?? undoRefundedOrder,
        sendRefundEmail: deps?.sendRefundEmail ?? sendRefundEmail,
        sendWithdrawalEmail: deps?.sendWithdrawalEmail ?? sendWithdrawalEmail,
        syncOrderRefundStatus:
            deps?.syncOrderRefundStatus ??
            ((orderId: string) => syncOrderRefundStatus(orderId, db)),
    };

    try {
        let refundRecord = await resolveRefundRecord(refund, resolvedDeps);

        if (!refundRecord) {
            // This could be a refund created outside our system (e.g. directly on Stripe dashboard)
            // Try to find the order by payment_intent or charge
            log.warn('refund.updated: No refund record found, attempting to reconcile', 'PAYMENT', {
                details: { stripeRefundId: refund.id },
            });
            refundRecord = await reconcileExternalRefund(refund, resolvedDeps);
            if (!refundRecord) {
                return;
            }
        }
        userId = refundRecord.order.userId;
        gameServerId = refundRecord.order.gameServerId ?? undefined;

        const newStatus = mapStripeRefundStatus(refund.status);
        const receiptNumber = refund.receipt_number ?? undefined;
        let transitionedToSucceeded = false;
        let transitionedToFailed = false;

        if (newStatus === 'SUCCEEDED') {
            const result = await db.refund.updateMany({
                where: {
                    id: refundRecord.id,
                    status: { not: 'SUCCEEDED' },
                },
                data: {
                    status: 'SUCCEEDED',
                    ...(receiptNumber ? { receiptNumber } : {}),
                },
            });
            transitionedToSucceeded = result.count === 1;
            if (!transitionedToSucceeded && receiptNumber && !refundRecord.receiptNumber) {
                await db.refund.updateMany({
                    where: { id: refundRecord.id, receiptNumber: null },
                    data: { receiptNumber },
                });
            }
        } else if (newStatus === 'PENDING') {
            // Never regress a terminal status back to PENDING on out-of-order delivery.
            if (receiptNumber && !refundRecord.receiptNumber) {
                await db.refund.updateMany({
                    where: { id: refundRecord.id, receiptNumber: null },
                    data: { receiptNumber },
                });
            }
        } else if (newStatus === 'FAILED') {
            const result = await db.refund.updateMany({
                where: {
                    id: refundRecord.id,
                    status: { not: 'FAILED' },
                },
                data: {
                    status: 'FAILED',
                    ...(receiptNumber ? { receiptNumber } : {}),
                },
            });
            transitionedToFailed = result.count === 1;
            if (!transitionedToFailed && receiptNumber && !refundRecord.receiptNumber) {
                await db.refund.updateMany({
                    where: { id: refundRecord.id, receiptNumber: null },
                    data: { receiptNumber },
                });
            }
        } else if (newStatus === 'CANCELED') {
            const result = await db.refund.updateMany({
                where: {
                    id: refundRecord.id,
                    status: { notIn: ['SUCCEEDED', 'CANCELED'] },
                },
                data: {
                    status: 'CANCELED',
                    ...(receiptNumber ? { receiptNumber } : {}),
                },
            });
            if (result.count === 0 && receiptNumber && !refundRecord.receiptNumber) {
                await db.refund.updateMany({
                    where: { id: refundRecord.id, receiptNumber: null },
                    data: { receiptNumber },
                });
            }
        }

        const orderRefundState = await resolvedDeps.syncOrderRefundStatus(refundRecord.orderId);

        log.info('refund.updated processed', 'PAYMENT', {
            userId: refundRecord.order.userId,
            gameServerId: refundRecord.order.gameServerId ?? undefined,
            details: {
                refundRecordId: refundRecord.id,
                stripeRefundId: refund.id,
                newStatus,
                totalSucceeded: orderRefundState?.totalSucceeded ?? 0,
                orderRefundStatus: orderRefundState?.orderRefundStatus,
            },
        });

        // If refund failed, alert via logging
        if (newStatus === 'FAILED' && transitionedToFailed) {
            log.error('Refund FAILED - manual intervention required', 'PAYMENT', {
                userId: refundRecord.order.userId,
                gameServerId: refundRecord.order.gameServerId ?? undefined,
                details: {
                    refundRecordId: refundRecord.id,
                    stripeRefundId: refund.id,
                    failureReason: refund.failure_reason,
                    orderId: refundRecord.orderId,
                },
            });
        }

        // Only run undo + email on the transition into SUCCEEDED so repeated
        // webhooks (refund.created + refund.updated, or retries) don't re-suspend
        // the server or re-send the email.
        if (transitionedToSucceeded) {
            try {
                await resolvedDeps.undoRefundedOrder(
                    refundRecord.orderId,
                    refundRecord.serverAction,
                );
            } catch (undoError) {
                log.error('Failed to undo refunded order', 'PAYMENT', {
                    userId: refundRecord.order.userId,
                    gameServerId: refundRecord.order.gameServerId ?? undefined,
                    details: {
                        orderId: refundRecord.orderId,
                        refundId: refundRecord.id,
                        serverAction: refundRecord.serverAction,
                        error: undoError,
                    },
                });
            }

            // Send appropriate email based on refund type (WITHDRAWAL vs REFUND)
            try {
                const orderWithDetails = await db.gameServerOrder.findUniqueOrThrow({
                    where: { id: refundRecord.orderId },
                    include: {
                        user: { select: { email: true, name: true } },
                        creationGameData: { select: { name: true } },
                        refunds: { where: { status: 'SUCCEEDED' } },
                    },
                });

                const totalRefundedCents = orderWithDetails.refunds.reduce(
                    (sum, r) => sum + r.amount,
                    0,
                );
                const priceCents = Math.round(orderWithDetails.price);

                if (refundRecord.type === 'WITHDRAWAL') {
                    // Withdrawal (Widerruf) — contract ends, legally required confirmation
                    await resolvedDeps.sendWithdrawalEmail({
                        userName: orderWithDetails.user.name ?? 'Kunde',
                        userEmail: orderWithDetails.user.email,
                        orderId: refundRecord.orderId,
                        orderType: orderWithDetails.type,
                        gameName: orderWithDetails.creationGameData.name,
                        refundAmountCents: refundRecord.amount,
                        originalAmountCents: priceCents,
                        totalRefundedCents,
                        isFullRefund: totalRefundedCents >= priceCents,
                        withdrawalDate: new Date(),
                    });
                } else {
                    // Goodwill refund (Erstattung) — standard confirmation
                    await resolvedDeps.sendRefundEmail({
                        userName: orderWithDetails.user.name ?? 'Kunde',
                        userEmail: orderWithDetails.user.email,
                        orderId: refundRecord.orderId,
                        orderType: orderWithDetails.type,
                        gameName: orderWithDetails.creationGameData.name,
                        refundAmountCents: refundRecord.amount,
                        originalAmountCents: priceCents,
                        totalRefundedCents,
                        isFullRefund: totalRefundedCents >= priceCents,
                        refundDate: new Date(),
                        reason: refundRecord.reason ?? undefined,
                        serverAction: refundRecord.serverAction,
                    });
                }
            } catch (emailError) {
                log.error('Failed to send refund/withdrawal confirmation email', 'PAYMENT', {
                    userId: refundRecord.order.userId,
                    gameServerId: refundRecord.order.gameServerId ?? undefined,
                    details: {
                        orderId: refundRecord.orderId,
                        refundId: refundRecord.id,
                        refundType: refundRecord.type,
                        error: emailError,
                    },
                });
            }
        }
    } catch (error) {
        log.error('Error handling refund.updated', 'PAYMENT', {
            userId,
            gameServerId,
            details: { stripeRefundId: refund.id, error },
        });
    }
}

/**
 * Handle charge.dispute.created webhook.
 * A dispute means the customer opened a chargeback — you cannot refund a disputed charge.
 */
export async function handleChargeDisputeCreated(dispute: Stripe.Dispute) {
    try {
        const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge.id;

        const order = await prisma.gameServerOrder.findFirst({
            where: { stripeChargeId: chargeId },
            include: { user: { select: { email: true, name: true } } },
        });

        if (!order) {
            logger.warn('charge.dispute.created: No order found for charge', 'PAYMENT', {
                details: { chargeId, disputeId: dispute.id },
            });
            return;
        }

        logger.error('DISPUTE OPENED - Immediate admin attention required', 'PAYMENT', {
            userId: order.userId,
            gameServerId: order.gameServerId ?? undefined,
            details: {
                orderId: order.id,
                disputeId: dispute.id,
                chargeId,
                amount: dispute.amount,
                reason: dispute.reason,
                userEmail: order.user.email,
                userName: order.user.name,
            },
        });
    } catch (error) {
        logger.error('Error handling charge.dispute.created', 'PAYMENT', {
            details: { disputeId: dispute.id, error },
        });
    }
}

/**
 * Reconcile a refund that was created outside our system (e.g. via Stripe Dashboard).
 * Creates a Refund record in our DB to keep state in sync.
 *
 * Returns an existing RefundWebhookRecord if a concurrent webhook already created
 * or attached the record for `refund.id` (`P2002`), so `handleRefundUpdated` can
 * continue its atomic status transition; otherwise returns `null`.
 */
async function reconcileExternalRefund(
    refund: Stripe.Refund,
    { db, log, syncOrderRefundStatus: runSyncOrderRefundStatus }: ResolvedRefundWebhookDeps,
): Promise<RefundWebhookRecord | null> {
    let userId: string | undefined;
    let gameServerId: string | undefined;

    try {
        const { paymentIntentId, chargeId } = getStripeRefundPaymentIds(refund);

        let order = null;

        if (paymentIntentId) {
            order = await db.gameServerOrder.findFirst({
                where: { stripePaymentIntent: paymentIntentId },
            });
        }

        if (!order && chargeId) {
            order = await db.gameServerOrder.findFirst({
                where: { stripeChargeId: chargeId },
            });
        }

        if (!order) {
            log.warn('reconcileExternalRefund: Could not find matching order', 'PAYMENT', {
                details: { stripeRefundId: refund.id, paymentIntentId, chargeId },
            });
            return null;
        }
        userId = order.userId;
        gameServerId = order.gameServerId ?? undefined;

        // Create the missing refund record
        // External refunds default to REFUND type with NONE server action
        // since we don't know the admin's intent
        try {
            await db.refund.create({
                data: {
                    orderId: order.id,
                    stripeRefundId: refund.id,
                    receiptNumber: refund.receipt_number ?? null,
                    amount: refund.amount,
                    reason: 'Externally created refund (Stripe Dashboard)',
                    internalNote: 'Auto-reconciled from webhook',
                    status: mapStripeRefundStatus(refund.status),
                    type: 'REFUND',
                    serverAction: 'NONE',
                    isAutomatic: false,
                    initiatedBy: null,
                },
            });
        } catch (createError) {
            if (isPrismaUniqueConstraintError(createError)) {
                const existing = await db.refund.findUnique({
                    where: { stripeRefundId: refund.id },
                    include: { order: true },
                });
                if (existing) {
                    log.info(
                        'reconcileExternalRefund: Refund record already exists from concurrent webhook, continuing with update',
                        'PAYMENT',
                        {
                            userId: existing.order.userId,
                            gameServerId: existing.order.gameServerId ?? undefined,
                            details: {
                                orderId: existing.orderId,
                                refundRecordId: existing.id,
                                stripeRefundId: refund.id,
                            },
                        },
                    );
                    return existing;
                }

                log.warn(
                    'reconcileExternalRefund: Unique constraint conflict but refund record could not be reloaded',
                    'PAYMENT',
                    {
                        userId: order.userId,
                        gameServerId: order.gameServerId ?? undefined,
                        details: { orderId: order.id, stripeRefundId: refund.id },
                    },
                );
                return null;
            }
            throw createError;
        }

        await runSyncOrderRefundStatus(order.id);

        log.info('External refund reconciled', 'PAYMENT', {
            userId: order.userId,
            gameServerId: order.gameServerId ?? undefined,
            details: {
                orderId: order.id,
                stripeRefundId: refund.id,
                amount: refund.amount,
            },
        });
        return null;
    } catch (error) {
        log.error('Error reconciling external refund', 'PAYMENT', {
            userId,
            gameServerId,
            details: { stripeRefundId: refund.id, error },
        });
        return null;
    }
}

export async function handlePaymentSucceded(invoice: Stripe.Invoice) {
    let userId: string | undefined;
    let gameServerId: string | undefined;

    try {
        if (!invoice.invoice_pdf) {
            logger.error('invoice.payment_succeeded: no PDF yet, skipping', 'PAYMENT', {
                details: { invoiceId: invoice.id },
            });
            return;
        }

        // checkout.session.completed and invoice.payment_succeeded are delivered
        // in parallel by Stripe. Retry briefly in case the checkout handler
        // hasn't persisted stripeInvoiceId yet.
        const findOrder = () =>
            prisma.gameServerOrder.findFirst({
                where: { stripeInvoiceId: invoice.id },
                include: {
                    user: { select: { email: true, name: true } },
                    creationGameData: { select: { name: true } },
                    creationLocation: { select: { name: true } },
                },
            });

        const LOOKUP_RETRIES = 5;
        const LOOKUP_DELAY_MS = 1000;
        let order = await findOrder();
        for (let attempt = 1; attempt < LOOKUP_RETRIES && !order; attempt++) {
            await new Promise((r) => setTimeout(r, LOOKUP_DELAY_MS));
            order = await findOrder();
        }

        if (!order) {
            logger.error(
                'invoice.payment_succeeded: No order found for invoice after retries',
                'PAYMENT',
                { details: { invoiceId: invoice.id, retries: LOOKUP_RETRIES } },
            );
            return;
        }
        userId = order.userId;
        gameServerId = order.gameServerId ?? undefined;

        // Download the PDF from Stripe and persist it in our DB so we are not
        // dependent on Stripe's hosted URL. invoicePdfUrl points at our own
        // /api/invoice/{orderId} route — when we migrate to S3 later we just
        // re-point that URL and drop the InvoicePdf table.
        let ownInvoiceUrl: string | null = null;
        try {
            const pdfRes = await fetch(invoice.invoice_pdf);
            if (!pdfRes.ok) {
                throw new Error(`Stripe PDF fetch failed: ${pdfRes.status} ${pdfRes.statusText}`);
            }
            const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
            await prisma.invoicePdf.upsert({
                where: { orderId: order.id },
                create: { orderId: order.id, data: pdfBytes },
                update: { data: pdfBytes },
            });
            ownInvoiceUrl = `${process.env.NEXT_PUBLIC_APP_URL}/api/invoice/${order.id}`;
        } catch (downloadError) {
            logger.error('Failed to download/store Stripe invoice PDF', 'PAYMENT', {
                userId: order.userId,
                gameServerId: order.gameServerId ?? undefined,
                details: { orderId: order.id, invoiceId: invoice.id, error: downloadError },
            });
        }

        const latest = await prisma.gameServerOrder.update({
            where: { id: order.id },
            data: {
                invoicePdfUrl: ownInvoiceUrl ?? invoice.invoice_pdf,
                stripeInvoiceNumber: invoice.number ?? undefined,
            },
        });

        logger.info('invoice.payment_succeeded: invoicePdfUrl saved', 'PAYMENT', {
            userId: order.userId,
            gameServerId: order.gameServerId ?? undefined,
            details: {
                orderId: order.id,
                invoiceId: invoice.id,
                stored: ownInvoiceUrl !== null,
            },
        });

        try {
            const gameName = order.creationGameData.name;
            await sendInvoiceEmail({
                userName: order.user.name || 'Spieler',
                userEmail: order.user.email,
                stripeInvoiceId: `${latest.stripeInvoiceNumber || 'Stripe invoice war null'}`,
                invoiceDate: latest.paidAt ?? new Date(),
                gameName,
                gameImageUrl: `${process.env.NEXT_PUBLIC_APP_URL}/images/light/games/icons/${gameName.toLowerCase()}.webp`,
                serverName: 'Gameserver',
                orderType: order.type,
                ramMB: order.ramMB,
                cpuPercent: order.cpuPercent,
                diskMB: order.diskMB,
                location: order.creationLocation.name || 'Unknown',
                price: order.price,
                expiresAt: order.expiresAt,
                invoicePdfUrl: latest.invoicePdfUrl ?? invoice.invoice_pdf,
            });
        } catch (emailError) {
            logger.error('Failed to send invoice email', 'EMAIL', {
                userId: order.userId,
                gameServerId: order.gameServerId ?? undefined,
                details: { orderId: order.id, invoiceId: invoice.id, error: emailError },
            });
        }
    } catch (error) {
        logger.error('Error handling invoice.payment_succeeded', 'PAYMENT', {
            userId,
            gameServerId,
            details: { invoiceId: invoice.id, error },
        });
    }
}

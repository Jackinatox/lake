import { logger } from '@/lib/logger';
import { sendServerUpgradeNotification } from '@/lib/Notifications/telegram';
import { provisionServerWithWorker } from '@/lib/Pterodactyl/createServers/provisionServer';
import { powerAfterUpgrade } from '@/lib/Pterodactyl/serverPower';
import type { UpgradePreviousState } from '@/lib/Pterodactyl/upgradeServer/upgradeServer';
import { applyUpgradeOrderWithRetry } from '@/lib/upgrade/applyUpgradeOrder';
import { findSupersedingChange, lockServerChanges } from '@/lib/upgrade/serverChangeGuards';
import { isSuperseded, supersededErrorText } from '@/lib/upgrade/serverState';
import { stripe } from '@/lib/stripe';
import prisma from '@/lib/prisma';

import { Stripe } from 'stripe';

const PROVISION_RETRIES = 2;
const RETRY_DELAY_MS = 10_000;

async function provisionWithRetry(
    order: Parameters<typeof provisionServerWithWorker>[0],
): Promise<string> {
    for (let attempt = 0; attempt <= PROVISION_RETRIES; attempt++) {
        try {
            return await provisionServerWithWorker(order);
        } catch (error) {
            if (attempt < PROVISION_RETRIES) {
                logger.warn(
                    `Worker unreachable, retrying in ${RETRY_DELAY_MS / 1000}s (attempt ${attempt + 1}/${PROVISION_RETRIES + 1})`,
                    'PAYMENT',
                    {
                        userId: order.userId,
                        gameServerId: order.gameServerId ?? undefined,
                        details: { orderId: order.id, error },
                    },
                );
                await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
            } else {
                throw error;
            }
        }
    }
    throw new Error('unreachable');
}

async function notifyServerUpgrade(orderId: string, previous: UpgradePreviousState) {
    try {
        const order = await prisma.gameServerOrder.findUnique({
            where: { id: orderId },
            include: {
                user: { select: { email: true } },
                creationGameData: { select: { name: true } },
                creationLocation: { select: { name: true } },
                gameServer: { select: { name: true, ptServerId: true } },
            },
        });
        if (!order) return;

        const appUrl = process.env.NEXT_PUBLIC_APP_URL;
        const serverUrl =
            appUrl && order.gameServerId
                ? `${appUrl}/admin/gameservers?serverId=${order.gameServerId}`
                : undefined;

        await sendServerUpgradeNotification({
            userEmail: order.user.email,
            gameName: order.creationGameData.name,
            locationName: order.creationLocation.name,
            serverLabel: order.gameServer?.name || order.gameServer?.ptServerId,
            priceCents: order.price,
            previous: {
                cpuPercent: previous.cpuPercent,
                ramMB: previous.ramMB,
                diskMB: previous.diskMB,
                backupCount: previous.backupCount,
                allocations: previous.allocations,
                expiresAt: previous.expires,
            },
            next: {
                cpuPercent: order.cpuPercent,
                ramMB: order.ramMB,
                diskMB: order.diskMB,
                backupCount: order.backupCount,
                allocations: order.allocations,
                expiresAt: order.expiresAt,
            },
            orderId: order.id,
            serverUrl,
        });
    } catch (error) {
        logger.error('Failed to send server upgrade Telegram notification', 'TELEGRAM', {
            details: { orderId, error: error instanceof Error ? error.message : String(error) },
        });
    }
}

/**
 * Synchronously persist IDs from the webhook payload + mark order PAID.
 * Must run before the webhook 200 response so invoice.payment_succeeded
 * (which races with this) can find the order by stripeInvoiceId.
 *
 * Only uses data already in the webhook event — no Stripe API calls.
 * The charge id + paidAt are filled in later by provisionCheckoutSession.
 *
 * Returns the order id if provisioning should run, or null if already processed.
 */
export async function recordCheckoutSession(
    checkoutSession: Stripe.Checkout.Session,
): Promise<string | null> {
    const serverOrderId = checkoutSession.metadata?.orderId || '';

    const paymentIntentId =
        typeof checkoutSession.payment_intent === 'string'
            ? checkoutSession.payment_intent
            : (checkoutSession.payment_intent?.id ?? null);

    const stripeInvoiceId =
        typeof checkoutSession.invoice === 'string'
            ? checkoutSession.invoice
            : (checkoutSession.invoice?.id ?? null);

    const claim = await prisma.$transaction(async (tx) => {
        const order = await tx.gameServerOrder.findUniqueOrThrow({
            where: { id: serverOrderId },
            select: { id: true, type: true, userId: true, gameServerId: true },
        });

        // Same lock as free changes, checkouts and refunds: each of them either sees this order as
        // paid, or is already visible here. Creation orders have no server yet.
        let supersededBy: string | null = null;
        if (order.type === 'UPGRADE' && order.gameServerId) {
            await lockServerChanges(tx, order.gameServerId);
            supersededBy = await findSupersedingChange(
                { ...order, gameServerId: order.gameServerId },
                checkoutSession.metadata?.basedOn,
                tx,
            );
        }

        // The status condition makes it atomic: Stripe delivers events more than once, also at
        // the same time, and a late duplicate must not turn a refunded order back into PAID.
        const { count } = await tx.gameServerOrder.updateMany({
            where: {
                id: order.id,
                status: { in: ['PENDING', 'EXPIRED', 'PAYMENT_FAILED'] },
            },
            data: {
                stripeSessionId: checkoutSession.id,
                stripePaymentIntent: paymentIntentId,
                stripeInvoiceId,
                status: 'PAID',
                paidAt: new Date(),
                ...(supersededBy && {
                    provisioningStatus: 'FAILED' as const,
                    errorText: supersededErrorText(supersededBy),
                }),
            },
        });
        return { order, claimed: count === 1, supersededBy };
    });

    const context = {
        userId: claim.order.userId,
        gameServerId: claim.order.gameServerId ?? undefined,
    };
    if (!claim.claimed) {
        logger.warn('Order already processed, skipping', 'PAYMENT', {
            ...context,
            details: { serverOrderId },
        });
        return null;
    }
    if (claim.supersededBy) {
        logger.fatal('Paid upgrade not applied, it has to be refunded', 'PAYMENT', {
            ...context,
            details: { serverOrderId, reason: claim.supersededBy },
        });
    }

    return serverOrderId;
}

export async function provisionCheckoutSession(
    checkoutSession: Stripe.Checkout.Session,
    serverOrderId: string,
) {
    let userId: string | undefined;
    let gameServerId: string | undefined;

    try {
        // Enrich with charge id + authoritative paidAt from Stripe (not race-critical)
        try {
            const session = await stripe.checkout.sessions.retrieve(checkoutSession.id, {
                expand: ['payment_intent.latest_charge'],
            });

            if (
                typeof session.payment_intent !== 'string' &&
                session.payment_intent?.latest_charge &&
                typeof session.payment_intent.latest_charge !== 'string'
            ) {
                await prisma.gameServerOrder.update({
                    where: { id: serverOrderId },
                    data: {
                        stripeChargeId: session.payment_intent.latest_charge.id,
                        paidAt: new Date(session.payment_intent.latest_charge.created * 1000),
                    },
                });
            }
        } catch (enrichError) {
            logger.warn('Failed to enrich order with chargeId/paidAt', 'PAYMENT', {
                details: { serverOrderId, error: enrichError },
            });
        }

        const order = await prisma.gameServerOrder.findUniqueOrThrow({
            where: { id: serverOrderId },
        });
        userId = order.userId;
        gameServerId = order.gameServerId ?? undefined;

        try {
            switch (order.type) {
                case 'NEW':
                case 'CONFIGURED':
                case 'PACKAGE': {
                    await provisionWithRetry(order);
                    await prisma.gameServerOrder.update({
                        where: { id: order.id },
                        data: { provisioningStatus: 'SUBMITTED' },
                    });
                    break;
                }
                case 'UPGRADE': {
                    // Marked by `recordCheckoutSession`, which also logged it: the server is no
                    // longer the one this was priced for. An admin has to refund it.
                    if (isSuperseded(order)) break;
                    // Retries itself; a final failure lands in the catch below and shows up
                    // as "Upgrade failed" in the admin gameserver panel (manual retry there).
                    const previous = await applyUpgradeOrderWithRetry(order);
                    await prisma.gameServerOrder.update({
                        where: { id: order.id },
                        data: { provisioningStatus: 'SUBMITTED' },
                    });
                    await notifyServerUpgrade(order.id, previous);
                    // Last: it can wait over a minute for a stopping server.
                    await powerAfterUpgrade(order, previous);
                    break;
                }
                case 'TO_PAYED':
                    throw new Error('Feature not implemented yet.');
                default:
                    logger.fatal(`Unhandled server order type: ${order.type}`, 'SYSTEM', {
                        userId: order.userId,
                        gameServerId: order.gameServerId ?? undefined,
                        details: { serverOrderId, orderType: order.type },
                    });
            }
        } catch (provisionError) {
            // A paid upgrade that could not be applied leaves the customer without what they
            // paid for (an expired server stays suspended): fatal, someone has to look.
            const level = order.type === 'UPGRADE' ? 'fatal' : 'error';
            logger[level]('Provisioning failed after all retries', 'PAYMENT', {
                userId: order.userId,
                gameServerId: order.gameServerId ?? undefined,
                details: { error: provisionError, serverOrderId, orderType: order.type },
            });
            await prisma.gameServerOrder.update({
                where: { id: order.id },
                data: {
                    provisioningStatus: 'FAILED',
                    errorText: `Provisioning failed: ${provisionError instanceof Error ? provisionError.message : 'Unknown error'}`,
                },
            });
        }
    } catch (error) {
        logger.fatal('Error provisioning checkout session', 'PAYMENT', {
            userId,
            gameServerId,
            details: { error, serverOrderId },
        });
        await prisma.gameServerOrder.updateMany({
            // Keeps an earlier reason, above all the superseded mark that forbids a retry
            where: { id: serverOrderId, errorText: null },
            data: {
                errorText: `Error processing order: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
        });
    }
}

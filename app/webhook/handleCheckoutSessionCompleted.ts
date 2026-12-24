import { logger } from '@/lib/logger';
import { sendServerUpgradeNotification } from '@/lib/Notifications/telegram';
import { provisionServerWithWorker } from '@/lib/Pterodactyl/createServers/provisionServer';
import { powerAfterUpgrade } from '@/lib/Pterodactyl/serverPower';
import type { UpgradePreviousState } from '@/lib/Pterodactyl/upgradeServer/upgradeServer';
import { applyUpgradeOrderWithRetry } from '@/lib/upgrade/applyUpgradeOrder';
import { activePaidOrderWhere } from '@/lib/refund/activeOrders';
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

    const orderUnprocessed = await prisma.gameServerOrder.findUniqueOrThrow({
        where: { id: serverOrderId },
    });

    if (orderUnprocessed.status === 'PAID') {
        logger.warn('Order already processed, skipping', 'PAYMENT', {
            userId: orderUnprocessed.userId,
            gameServerId: orderUnprocessed.gameServerId ?? undefined,
            details: { serverOrderId },
        });
        return null;
    }

    const paymentIntentId =
        typeof checkoutSession.payment_intent === 'string'
            ? checkoutSession.payment_intent
            : (checkoutSession.payment_intent?.id ?? null);

    const stripeInvoiceId =
        typeof checkoutSession.invoice === 'string'
            ? checkoutSession.invoice
            : (checkoutSession.invoice?.id ?? null);

    await prisma.gameServerOrder.update({
        where: { id: serverOrderId },
        data: {
            stripeSessionId: checkoutSession.id,
            stripePaymentIntent: paymentIntentId,
            stripeInvoiceId,
            status: 'PAID',
            paidAt: new Date(),
        },
    });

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
                    // The server was changed for free after this checkout was opened (that change
                    // expires open checkouts, but one can be paid in that very moment). Applying
                    // it would undo that change with an old price: leave it for an admin.
                    const newerDowngrade = await prisma.gameServerOrder.findFirst({
                        where: {
                            ...activePaidOrderWhere(),
                            gameServerId: order.gameServerId,
                            type: 'DOWNGRADE',
                            createdAt: { gt: order.createdAt },
                        },
                        select: { id: true },
                    });
                    if (newerDowngrade) {
                        throw new Error(
                            `Superseded by downgrade ${newerDowngrade.id}: not applied. Refund it with server action NONE`,
                        );
                    }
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
            where: { id: serverOrderId },
            data: {
                errorText: `Error processing order: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
        });
    }
}

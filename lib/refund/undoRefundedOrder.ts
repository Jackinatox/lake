import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import toggleSuspendGameServer from '@/lib/Pterodactyl/suspendServer/suspendServer';
import { RefundServerAction } from '@/app/client/generated/browser';
import { allocationLimitToKeep } from '@/lib/Pterodactyl/allocationLimit';
import { appliedActiveOrderWhere } from './activeOrders';

/**
 * Execute the server-side effect of a refund/withdrawal.
 *
 * The behavior depends on the `serverAction` stored on the Refund record:
 *
 * - SUSPEND → expire (suspend) the server immediately
 * - SHORTEN → revert to the previous order's config AND expiry date
 * - NONE → do nothing to the server (goodwill refund)
 *
 * This is called when a refund is confirmed (SUCCEEDED) via webhook.
 */
export async function undoRefundedOrder(
    orderId: string,
    serverAction: RefundServerAction,
): Promise<void> {
    // If admin chose NONE, skip all server modifications
    if (serverAction === 'NONE') {
        logger.info('undoRefundedOrder: serverAction is NONE, skipping server changes', 'PAYMENT', {
            details: { orderId },
        });
        return;
    }

    const order = await prisma.gameServerOrder.findUniqueOrThrow({
        where: { id: orderId },
        include: {
            gameServer: true,
        },
    });

    if (!order.gameServer) {
        logger.error('undoRefundedOrder: No gameserver linked to order, skipping', 'PAYMENT', {
            userId: order.userId,
            details: { orderId },
        });
        return;
    }

    const gameServer = order.gameServer;

    // Only act if the server is still active
    if (gameServer.status !== 'ACTIVE' && gameServer.status !== 'CREATED') {
        logger.info('undoRefundedOrder: Server is not active, no undo action needed', 'PAYMENT', {
            userId: order.userId,
            gameServerId: gameServer.id,
            details: { orderId, serverStatus: gameServer.status },
        });
        return;
    }

    try {
        // SUSPEND action: always suspend the server regardless of order type
        if (serverAction === 'SUSPEND') {
            await suspendAndExpire(gameServer.id);
            logger.info('undoRefundedOrder: Server suspended due to refund/withdrawal', 'PAYMENT', {
                userId: order.userId,
                gameServerId: gameServer.id,
                details: {
                    orderId,
                    serverAction,
                    ptAdminId: gameServer.ptAdminId,
                    ptServerId: gameServer.ptServerId,
                },
            });
            return;
        }

        // SHORTEN action: revert to previous order's configuration
        switch (order.type) {
            case 'UPGRADE':
            case 'RENEW': {
                await revertToPreviousOrder(order.id, gameServer.id);
                break;
            }

            case 'CONFIGURED':
            case 'NEW':
            case 'PACKAGE':
            case 'FREE_SERVER': {
                // For creation orders, SHORTEN falls back to SUSPEND since there's nothing to revert to
                await suspendAndExpire(gameServer.id);

                logger.info(
                    'undoRefundedOrder: Server expired due to refunded creation order (SHORTEN fallback)',
                    'PAYMENT',
                    {
                        userId: order.userId,
                        gameServerId: gameServer.id,
                        details: {
                            orderId,
                            ptAdminId: gameServer.ptAdminId,
                            ptServerId: gameServer.ptServerId,
                        },
                    },
                );
                break;
            }

            case 'DOWNGRADE': {
                // Free (price 0), so there is nothing to refund and nothing to undo.
                logger.warn(
                    'undoRefundedOrder: Ignored refund of a free DOWNGRADE order',
                    'PAYMENT',
                    {
                        userId: order.userId,
                        gameServerId: gameServer.id,
                        details: { orderId },
                    },
                );
                break;
            }

            case 'TO_PAYED': {
                logger.fatal(
                    'undoRefundedOrder: Unexpected TO_PAYED order type, manual review needed',
                    'PAYMENT',
                    { userId: order.userId, gameServerId: gameServer.id, details: { orderId } },
                );
                break;
            }

            default:
                logger.error(`undoRefundedOrder: Unhandled order type ${order.type}`, 'PAYMENT', {
                    userId: order.userId,
                    gameServerId: gameServer.id,
                    details: { orderId, orderType: order.type },
                });
        }
    } catch (error) {
        logger.error('undoRefundedOrder: Failed to undo order', 'PAYMENT', {
            userId: order.userId,
            gameServerId: gameServer.id,
            details: {
                orderId,
                gameServerId: gameServer.id,
                orderType: order.type,
                ptAdminId: gameServer.ptAdminId,
                ptServerId: gameServer.ptServerId,
                error,
            },
        });
    }
}

/**
 * Revert a server to the state it was in before the given order was applied.
 *
 * Finds the most recent still-active applied order for the same server created before
 * this one (excluding orders ended by a succeeded refund and unapplied upgrades) and restores the
 * server's resources (CPU, RAM, disk, backups, allocations, tier) AND expiry date.
 *
 * This handles:
 * - Pure resource upgrades (different CPU/RAM, same or new expiry)
 * - Extension-only purchases (same resources, later expiry)
 * - Combined upgrade + extension
 * - Renewals
 *
 * If the reverted expiry is in the past, the server gets suspended (EXPIRED).
 * Falls back to suspending if no previous order is found.
 */
async function revertToPreviousOrder(refundedOrderId: string, gameServerId: string): Promise<void> {
    const refundedOrder = await prisma.gameServerOrder.findUniqueOrThrow({
        where: { id: refundedOrderId },
    });

    // Find the most recent active, applied order for the same server before this one
    const previousOrder = await prisma.gameServerOrder.findFirst({
        where: {
            ...appliedActiveOrderWhere(),
            gameServerId: gameServerId,
            id: { not: refundedOrderId },
            createdAt: { lt: refundedOrder.createdAt },
        },
        orderBy: { createdAt: 'desc' },
    });

    if (!previousOrder) {
        // No previous order → this was effectively the first order. Expire the server.
        logger.fatal(
            'revertToPreviousOrder: THIS IS A CASE THAT SHOULD NEVER HAPPEN!!!! DEBUG THIS - No previous order found, expiring server',
            'PAYMENT',
            {
                userId: refundedOrder.userId,
                gameServerId: gameServerId,
                details: { refundedOrderId, gameServerId },
            },
        );

        await suspendAndExpire(gameServerId);
        return;
    }

    const panelUrl = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    const ptApiKey = process.env.PTERODACTYL_API_KEY;

    const gameServer = await prisma.gameServer.findFirstOrThrow({
        where: { id: gameServerId, ptAdminId: { not: null } },
    });

    // Check if resources actually differ (upgrade vs extension-only)
    const resourcesChanged =
        previousOrder.cpuPercent !== refundedOrder.cpuPercent ||
        previousOrder.ramMB !== refundedOrder.ramMB ||
        previousOrder.diskMB !== refundedOrder.diskMB ||
        previousOrder.backupCount !== refundedOrder.backupCount ||
        previousOrder.allocations !== refundedOrder.allocations;

    // Revert resources in Pterodactyl if they changed
    if (resourcesChanged) {
        // Get current allocation from PT so we keep it unchanged
        let currentAllocation: number;
        let assignedAllocations: number;
        try {
            const serverInfoRes = await fetch(
                `${panelUrl}/api/application/servers/${gameServer.ptAdminId}?include=allocations`,
                {
                    headers: {
                        Authorization: `Bearer ${ptApiKey}`,
                        Accept: 'application/json',
                    },
                },
            );
            const serverInfo = await serverInfoRes.json();
            currentAllocation = serverInfo.attributes?.allocation;
            assignedAllocations =
                serverInfo.attributes?.relationships?.allocations?.data?.length ?? 0;
        } catch {
            logger.error(
                'revertToPreviousOrder: Failed to get current server info from PT',
                'PAYMENT',
                {
                    userId: refundedOrder.userId,
                    gameServerId: gameServerId,
                    details: { gameServerId, ptAdminId: gameServer.ptAdminId },
                },
            );
            await suspendAndExpire(gameServerId);
            return;
        }

        const response = await fetch(
            `${panelUrl}/api/application/servers/${gameServer.ptAdminId}/build`,
            {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${ptApiKey}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                },
                body: JSON.stringify({
                    allocation: currentAllocation,
                    memory: previousOrder.ramMB,
                    swap: 0,
                    disk: previousOrder.diskMB,
                    io: 500,
                    cpu: previousOrder.cpuPercent,
                    feature_limits: {
                        // Never below the ports added during the refunded upgrade: a lower
                        // limit would not remove them, only block port fixes.
                        allocations: allocationLimitToKeep(
                            previousOrder.allocations,
                            assignedAllocations,
                        ),
                        databases: 0,
                        backups: previousOrder.backupCount,
                    },
                }),
            },
        );

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            logger.error('revertToPreviousOrder: Failed to revert server build in PT', 'PAYMENT', {
                userId: refundedOrder.userId,
                gameServerId: gameServerId,
                details: {
                    gameServerId,
                    ptAdminId: gameServer.ptAdminId,
                    ptServerId: gameServer.ptServerId,
                    errorData,
                },
            });
            await suspendAndExpire(gameServerId);
            return;
        }
    }

    // Revert the expiry date to the previous order's expiresAt
    const previousExpiry = previousOrder.expiresAt;
    const isExpired = previousExpiry <= new Date();

    // Update DB: resources + expiry
    await prisma.gameServer.update({
        where: { id: gameServerId },
        data: {
            cpuPercent: previousOrder.cpuPercent,
            ramMB: previousOrder.ramMB,
            diskMB: previousOrder.diskMB,
            backupCount: previousOrder.backupCount,
            allocations: previousOrder.allocations,
            // The upgrade quote resolves the current tier from this id first, so a stale id
            // would credit a downgrade from a tier that was refunded (docs/server-upgrade.md).
            resourceTierId: previousOrder.resourceTierId,
            expires: previousExpiry,
            status: isExpired ? 'EXPIRED' : 'ACTIVE',
        },
    });

    // If the reverted expiry is already in the past, also suspend in PT
    if (isExpired) {
        try {
            await suspendAndExpire(gameServerId);
        } catch (suspendError) {
            // DB status is already EXPIRED, log but don't fail
            logger.error(
                'revertToPreviousOrder: Failed to suspend expired server in PT',
                'PAYMENT',
                {
                    userId: refundedOrder.userId,
                    gameServerId: gameServerId,
                    details: {
                        gameServerId,
                        ptAdminId: gameServer.ptAdminId,
                        ptServerId: gameServer.ptServerId,
                        error: suspendError,
                    },
                },
            );
        }
    }

    logger.info(
        'revertToPreviousOrder: Successfully reverted server to previous order state',
        'PAYMENT',
        {
            userId: refundedOrder.userId,
            gameServerId: gameServerId,
            details: {
                refundedOrderId,
                gameServerId,
                ptAdminId: gameServer.ptAdminId,
                ptServerId: gameServer.ptServerId,
                previousOrderId: previousOrder.id,
                resourcesChanged,
                revertedExpiry: previousExpiry.toISOString(),
                isExpired,
                revertedTo: {
                    cpuPercent: previousOrder.cpuPercent,
                    ramMB: previousOrder.ramMB,
                    diskMB: previousOrder.diskMB,
                    backupCount: previousOrder.backupCount,
                },
            },
        },
    );
}

async function suspendAndExpire(gameServerId: string) {
    await toggleSuspendGameServer(gameServerId, 'suspend');
    await prisma.gameServer.update({
        where: { id: gameServerId },
        data: { expires: new Date(), status: 'EXPIRED' },
    });
}

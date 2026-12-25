import 'server-only';

import { logger } from '@/lib/logger';
import { powerAfterUpgrade } from '@/lib/Pterodactyl/serverPower';
import prisma from '@/lib/prisma';
import upgradeGameServer, {
    type UpgradePreviousState,
} from '@/lib/Pterodactyl/upgradeServer/upgradeServer';
import { isSuperseded } from './serverState';
import { needsManualRetry } from './staleChange';
import type { GameServerOrder } from '@/app/client/generated/browser';
import { after } from 'next/server';
import {
    activePaidOrderWhere,
    isOpenPaidOrder,
    orderEndingRefundSelect,
} from '@/lib/refund/activeOrders';

/** Delays between attempts: a short Pterodactyl hiccup is over after a few seconds. */
const RETRY_DELAYS_MS = [5_000, 30_000];

/**
 * Applies a paid `UPGRADE` (or free `DOWNGRADE`) order to its server, retrying a failed attempt
 * twice. Idempotent:
 * `upgradeGameServer` sets absolute values (build, expiry) from the order, so running it again
 * after a partial success is harmless. Throws when all attempts fail; the caller marks the order
 * `provisioningStatus: FAILED`, which the admin gameserver panel lists as "Upgrade failed"
 * (`retryFailedUpgradeOrder`). See docs/server-upgrade.md.
 */
export async function applyUpgradeOrderWithRetry(
    order: GameServerOrder,
): Promise<UpgradePreviousState> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await upgradeGameServer(order);
        } catch (error) {
            const delay = RETRY_DELAYS_MS[attempt];
            if (delay === undefined) throw error;
            logger.warn(
                `Applying upgrade failed, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${RETRY_DELAYS_MS.length + 1})`,
                'PAYMENT',
                {
                    userId: order.userId,
                    gameServerId: order.gameServerId ?? undefined,
                    details: { orderId: order.id },
                },
            );
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

export type RetryUpgradeResult = { success: true } | { success: false; error: string };

/**
 * Manual retry (admin) of a paid `UPGRADE` / `DOWNGRADE` order whose application failed after all automatic
 * attempts, or were interrupted (`needsManualRetry`). Refuses anything that would overwrite newer state: an order that is not (or no
 * longer) paid, and an order followed by another paid order on the same server — applying the
 * old one would roll that newer order back.
 */
export async function retryFailedUpgradeOrder(orderId: string): Promise<RetryUpgradeResult> {
    const order = await prisma.gameServerOrder.findUnique({
        where: { id: orderId },
        include: {
            gameServer: { select: { status: true } },
            refunds: { select: orderEndingRefundSelect },
        },
    });

    if (!order || (order.type !== 'UPGRADE' && order.type !== 'DOWNGRADE')) {
        return { success: false, error: 'No upgrade or downgrade order' };
    }
    if (!isOpenPaidOrder(order)) {
        return {
            success: false,
            error:
                order.status === 'PAID' || order.status === 'PARTIALLY_REFUNDED'
                    ? 'Order was withdrawn or reverted by a refund'
                    : `Order is ${order.status}, not an active paid order`,
        };
    }
    // A refund or another change replaced the state it was priced for (`findSupersedingChange`)
    if (isSuperseded(order)) {
        return { success: false, error: order.errorText ?? 'Superseded' };
    }
    if (!needsManualRetry(order)) {
        return {
            success: false,
            error:
                order.provisioningStatus === 'SUBMITTED'
                    ? 'This change was already applied'
                    : 'This change is still being applied automatically',
        };
    }
    // Applying it would unsuspend the server and set it ACTIVE with an expiry in the past.
    if (order.expiresAt <= new Date()) {
        return {
            success: false,
            error:
                order.type === 'DOWNGRADE'
                    ? 'The runtime of this change is already over. It is free, so nothing has to be done.'
                    : 'The runtime of this order is already over. Refund it with server action NONE.',
        };
    }
    if (!order.gameServerId || !order.gameServer || order.gameServer.status === 'DELETED') {
        return { success: false, error: 'The server no longer exists' };
    }

    const newer = await prisma.gameServerOrder.count({
        where: {
            ...activePaidOrderWhere(),
            gameServerId: order.gameServerId,
            id: { not: order.id },
            createdAt: { gt: order.createdAt },
        },
    });
    if (newer > 0) {
        return {
            success: false,
            error: 'A newer paid order exists on this server; applying this one would undo it. Fix manually.',
        };
    }

    let previous: UpgradePreviousState;
    try {
        previous = await upgradeGameServer(order);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await prisma.gameServerOrder.update({
            where: { id: order.id },
            data: { errorText: `Manual retry failed: ${message}` },
        });
        return { success: false, error: message };
    }

    await prisma.gameServerOrder.update({
        where: { id: order.id },
        data: { provisioningStatus: 'SUBMITTED', errorText: null },
    });
    after(() => powerAfterUpgrade(order, previous));
    logger.info('Failed upgrade applied by manual retry', 'PAYMENT', {
        userId: order.userId,
        gameServerId: order.gameServerId,
        details: { orderId: order.id },
    });
    return { success: true };
}

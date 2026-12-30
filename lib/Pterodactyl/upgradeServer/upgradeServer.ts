import prisma from '@/lib/prisma';

import type { GameServer, GameServerOrder } from '@/app/client/generated/browser';
import { logger } from '@/lib/logger';
import { createPtClient } from '../ptAdminClient';
import toggleSuspendGameServer from '../suspendServer/suspendServer';

export interface UpgradePreviousState {
    cpuPercent: number;
    ramMB: number;
    diskMB: number;
    backupCount: number;
    allocations: number;
    expires: Date;
    status: GameServer['status'];
    /** An admin suspension kept the server frozen, so it must not be started either. */
    suspensionBlocked: boolean;
}

/**
 * Applies a paid `UPGRADE` order (upgrade and/or extension) or a free `DOWNGRADE` order (downgrade or rebalance) (see
 * docs/server-upgrade.md): sets the order's CPU/RAM/disk/backups/ports as the server's build in
 * Pterodactyl and takes over its expiry. The price and the usage checks for smaller tiers
 * already happened in `checkoutAction` / `changeServerWithRuntimeAction`. Does not start or
 * restart the server: callers do that with `powerAfterUpgrade` once the order is applied.
 *
 * @remarks
 * This function does not perform user authentication. Ensure proper authentication
 * is handled before calling this function.
 */
export default async function upgradeGameServer(
    serverOrder: GameServerOrder,
): Promise<UpgradePreviousState> {
    const panelUrl = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    const ptApiKey = process.env.PTERODACTYL_API_KEY;
    const gameServer = await prisma.gameServer.findFirstOrThrow({
        where: { id: serverOrder.gameServerId || '', ptAdminId: { not: null } },
    });
    const pt = createPtClient();

    try {
        const ptServer = await pt.getServer(gameServer.ptAdminId!.toString()); // ! is ok because its checked in the query above

        const response = await fetch(
            `${panelUrl}/api/application/servers/${gameServer.ptAdminId}/build`,
            {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${ptApiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    allocation: ptServer.allocation,
                    memory: serverOrder.ramMB,
                    swap: ptServer.limits.swap,
                    disk: serverOrder.diskMB,
                    io: ptServer.limits.io,
                    cpu: serverOrder.cpuPercent,
                    feature_limits: {
                        allocations: serverOrder.allocations,
                        databases: ptServer.featureLimits.databases,
                        backups: serverOrder.backupCount,
                    },
                }),
            },
        );

        if (!response.ok) {
            throw new Error(`PT API Error ${response.status}: ${await response.text()}`);
        }

        // Unsuspend only after the new build is set: if the PATCH fails, an expired server
        // must not start running while the DB still says EXPIRED.
        const resumed = await toggleSuspendGameServer(gameServer.id, 'unsuspend');

        // The helper swallows Pterodactyl errors and returns undefined. An expired server would
        // stay frozen although its order looks applied, so fail (and retry) instead.
        const wasExpired = gameServer.status === 'EXPIRED' || gameServer.expires <= new Date();
        if (wasExpired && !resumed) throw new Error('Could not unsuspend the expired server');

        // The unsuspend guard refuses while the server is under an admin suspension, which is
        // correct — but the order is paid, so the upgrade is still recorded below. The status
        // goes to ACTIVE so that lifting the suspension later releases the server for real;
        // until then it stays frozen in PT. Loud, because someone has to decide whether the
        // user gets those days back.
        if (resumed?.suspensionBlocked) {
            logger.error('Upgraded a server that stays suspended', 'GAME_SERVER', {
                gameServerId: gameServer.id,
                userId: gameServer.userId,
                details: { orderId: serverOrder.id, expiresAt: serverOrder.expiresAt },
            });
        }

        const extended = serverOrder.expiresAt.getTime() > gameServer.expires.getTime();
        await prisma.gameServer.update({
            where: { id: gameServer.id },
            data: {
                cpuPercent: serverOrder.cpuPercent,
                ramMB: serverOrder.ramMB,
                diskMB: serverOrder.diskMB,
                backupCount: serverOrder.backupCount,
                allocations: serverOrder.allocations,
                resourceTierId: serverOrder.resourceTierId,
                expires: serverOrder.expiresAt,
                status: 'ACTIVE',
                ...(extended && { lastExtended: new Date() }),
            },
        });

        return {
            cpuPercent: gameServer.cpuPercent,
            ramMB: gameServer.ramMB,
            diskMB: gameServer.diskMB,
            backupCount: gameServer.backupCount,
            allocations: gameServer.allocations,
            expires: gameServer.expires,
            status: gameServer.status,
            suspensionBlocked: Boolean(resumed?.suspensionBlocked),
        };
    } catch (error) {
        // `error`, not `fatal`: callers retry (lib/upgrade/applyUpgradeOrder.ts) and log the
        // final failure themselves.
        logger.error('Error upgrading gameserver', 'GAME_SERVER', {
            details: {
                error: error instanceof Error ? error.message : error,
                orderId: serverOrder.id,
                gameServerId: gameServer.id,
                ptAdminId: gameServer.ptAdminId,
                ptServerId: gameServer.ptServerId,
            },
            gameServerId: gameServer.id,
            userId: gameServer.userId,
        });
        throw new Error(
            `Failed to upgrade gameserver: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

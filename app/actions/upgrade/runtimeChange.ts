'use server';

import type { GameServerOrder } from '@/app/client/generated/client';
import { auth } from '@/auth';
import { refuseIfSuspended } from '@/lib/gameserver/requireUnsuspended';
import { logger } from '@/lib/logger';
import { PAID_UPGRADE_DISABLED } from '@/lib/paidUpgrade';
import { powerAfterUpgrade } from '@/lib/Pterodactyl/serverPower';
import type { UpgradePreviousState } from '@/lib/Pterodactyl/upgradeServer/upgradeServer';
import prisma from '@/lib/prisma';
import { applyUpgradeOrderWithRetry } from '@/lib/upgrade/applyUpgradeOrder';
import { loadUpgradeContext } from '@/lib/upgrade/loadUpgradeContext';
import {
    isValidHardware,
    quoteRuntimeChange,
    type RuntimeChangeQuote,
    type RuntimeChangeStatus,
} from '@/lib/upgrade/pricing';
import {
    expireOpenUpgradeCheckouts,
    findServerChangeBlock,
    lockServerChanges,
    serverStateSelect,
    type ServerChangeBlock,
} from '@/lib/upgrade/serverChangeGuards';
import { hasSameBuild } from '@/lib/upgrade/serverState';
import { fetchServerUsage } from '@/lib/upgrade/serverUsage';
import { tierBlockers } from '@/lib/upgrade/tierEligibility';
import { runtimeChangeParamsSchema } from '@/lib/validation/order';
import { headers } from 'next/headers';
import { after } from 'next/server';
import type { z } from 'zod';

export type RuntimeChangeError =
    | ServerChangeBlock
    /** Server suspended, change disabled, invalid pick, or the server changed meanwhile */
    | 'NOT_ALLOWED'
    /** The pricier config would leave less than a day of runtime */
    | 'TOO_LITTLE_TIME'
    /** The offer the user accepted is outdated (server changed, time passed, prices changed) */
    | 'QUOTE_CHANGED'
    /** A smaller tier does not fit the current disk usage / backups / ports */
    | 'TIER_BLOCKED'
    /** Pterodactyl did not take the new build; the order is FAILED and an admin is alerted */
    | 'APPLY_FAILED';

/** Returned, not thrown: Next.js masks thrown messages and the UI explains each case. */
export type RuntimeChangeResult =
    | {
          success: true;
          newExpiresAt: string;
          deltaDays: number;
          /** CPU/RAM changed: the server restarts now if it is running */
          restartsIfRunning: boolean;
      }
    | { success: false; error: RuntimeChangeError };

/**
 * Free change of a paid server without Stripe: downgrade, or rebalance (e.g. less RAM for more
 * CPU, paid with runtime). The remaining value is kept and the expiry moves by whole days,
 * rounded down (`quoteRuntimeChange`). Recorded as a `DOWNGRADE` order (price 0, PAID) so the
 * order chain used by refunds and withdrawals stays complete, then applied right away with the
 * same code as a paid upgrade, and a running server is restarted if its CPU/RAM changed.
 * See docs/server-upgrade.md.
 */
export async function changeServerWithRuntimeAction(
    params: z.infer<typeof runtimeChangeParamsSchema>,
): Promise<RuntimeChangeResult> {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Error('Not authenticated');
    const user = session.user;
    const { ptServerId, resourceTierId, cpuPercent, ramMb, acceptedDeltaDays, basedOn } =
        runtimeChangeParamsSchema.parse(params);

    if (PAID_UPGRADE_DISABLED) return { success: false, error: 'NOT_ALLOWED' };

    const ctx = await loadUpgradeContext(ptServerId, user.id);
    if (!ctx) throw new Error(`No server found for runtime change. ptServerId: ${ptServerId}`);
    const { server, location, currentTier, current } = ctx;

    const refuse = (
        reason: string,
        error: RuntimeChangeError = 'NOT_ALLOWED',
        details?: object,
    ): RuntimeChangeResult => {
        logger.info(`Refused runtime change: ${reason}`, 'GAME_SERVER', {
            userId: user.id,
            gameServerId: server.id,
            details: { cpuPercent, ramMb, resourceTierId, acceptedDeltaDays, ...details },
        });
        return { success: false, error };
    };

    if (await refuseIfSuspended(server.id, 'runtimeChange', user.id)) {
        return { success: false, error: 'NOT_ALLOWED' };
    }
    if (!isValidHardware(location, current, { cpuPercent, ramMb })) {
        return refuse('CPU/RAM outside the allowed range');
    }
    // The daily rate needs the current tier's price; servers without one use the paid flow.
    if (!currentTier) return refuse('server has no resource tier');
    const newTier = ctx.tierOptions.find((tier) => tier.id === resourceTierId);
    if (!newTier) return refuse('tier not available');
    if (newTier.id !== currentTier.id) {
        const usage = user.ptKey ? await fetchServerUsage(ptServerId, user.ptKey) : null;
        const blockers = tierBlockers(newTier, currentTier, usage);
        if (blockers.length > 0) {
            return refuse('tier does not fit the server', 'TIER_BLOCKED', { blockers, usage });
        }
    }

    // Serialize changes of this server: the check for an unapplied change and the creation of
    // this order must not interleave with a second request, or both would be priced from the
    // same expiry.
    type Outcome =
        | { error: RuntimeChangeError; status?: RuntimeChangeStatus; deltaDays?: number }
        | { error?: undefined; order: GameServerOrder; quote: RuntimeChangeQuote };
    const outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
        await lockServerChanges(tx, server.id);

        const block = await findServerChangeBlock(server.id, user.id, tx);
        if (block) return { error: block };

        const fresh = await tx.gameServer.findUniqueOrThrow({
            where: { id: server.id },
            select: serverStateSelect,
        });
        // The user confirmed an offer for the server as their page showed it. After any other
        // change even a bigger shift can end earlier than the date they accepted, so they have to
        // confirm again. The context was read before the lock, hence both comparisons.
        if (
            !hasSameBuild(fresh, server) ||
            fresh.expires.getTime() !== basedOn.expiresAt.getTime() ||
            current.cpuPercent !== basedOn.cpuPercent ||
            current.ramMb !== basedOn.ramMb ||
            currentTier.id !== basedOn.resourceTierId
        ) {
            return { error: 'QUOTE_CHANGED' };
        }

        const quote = quoteRuntimeChange({
            pf: location,
            current,
            target: {
                cpuPercent,
                ramMb,
                tierId: newTier.id,
                tierPriceCents: newTier.priceCents,
            },
            currentExpires: fresh.expires,
        });
        if (quote.status === 'TOO_LITTLE_TIME') return { error: 'TOO_LITTLE_TIME' };
        if (quote.status !== 'OK') return { error: 'NOT_ALLOWED', status: quote.status };
        // The user accepted a specific shift; time passing can only lower it (never by more
        // than a day per day of waiting). Never apply a worse result than the one shown.
        if (quote.deltaDays < acceptedDeltaDays) {
            return { error: 'QUOTE_CHANGED', deltaDays: quote.deltaDays };
        }

        const order = await tx.gameServerOrder.create({
            data: {
                type: 'DOWNGRADE',
                gameServerId: server.id,
                userId: user.id,
                ramMB: ramMb,
                cpuPercent,
                diskMB: newTier.diskMB,
                backupCount: newTier.backups,
                allocations: newTier.ports,
                creationLocationId: location.id,
                creationGameDataId: server.gameDataId,
                resourceTierId: newTier.id,
                price: 0,
                expiresAt: quote.newExpiresAt,
                // Settled without payment, like FREE_SERVER orders. PAID keeps it in the order
                // chain that refunds revert along (lib/refund/undoRefundedOrder.ts).
                status: 'PAID',
                paidAt: new Date(),
                // Set here, not by the DB: its now() is the transaction start, i.e. before the
                // lock was granted, and the order chain is sorted by this.
                createdAt: new Date(),
            },
        });
        return { order, quote };
    });

    if (outcome.error) {
        return refuse('quote refused', outcome.error, {
            status: outcome.status,
            deltaDays: outcome.deltaDays,
        });
    }
    const { order, quote } = outcome;

    // An upgrade checkout opened before this would apply its old spec on top of this change.
    await expireOpenUpgradeCheckouts(server.id, user.id);

    let previous: UpgradePreviousState;
    try {
        previous = await applyUpgradeOrderWithRetry(order);
    } catch (error) {
        logger.fatal('Runtime change could not be applied after all retries', 'GAME_SERVER', {
            userId: user.id,
            gameServerId: server.id,
            details: { orderId: order.id, error },
        });
        await prisma.gameServerOrder.update({
            where: { id: order.id },
            data: {
                provisioningStatus: 'FAILED',
                errorText: `Runtime change failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
        });
        return { success: false, error: 'APPLY_FAILED' };
    }

    await prisma.gameServerOrder.update({
        where: { id: order.id },
        data: { provisioningStatus: 'SUBMITTED' },
    });

    // The new CPU/RAM limits only apply after a restart (the UI warns about it). In `after()`:
    // it can wait over a minute for a stopping server.
    after(() => powerAfterUpgrade(order, previous));

    logger.info('Server changed with runtime', 'GAME_SERVER', {
        userId: user.id,
        gameServerId: server.id,
        details: {
            orderId: order.id,
            from: current,
            to: { cpuPercent, ramMb, tierId: newTier.id },
            deltaDays: quote.deltaDays,
            lostMs: Math.round(quote.lostMs),
            expiresAt: quote.newExpiresAt,
        },
    });

    return {
        success: true,
        newExpiresAt: quote.newExpiresAt.toISOString(),
        deltaDays: quote.deltaDays,
        restartsIfRunning: cpuPercent !== current.cpuPercent || ramMb !== current.ramMb,
    };
}

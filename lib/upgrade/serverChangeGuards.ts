import 'server-only';

import type { Prisma } from '@/app/client/generated/client';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import {
    activePaidOrderWhere,
    orderEndingRefundWhere,
    SERVER_CHANGE_ORDER_TYPES,
} from '@/lib/refund/activeOrders';
import { stripe } from '@/lib/stripe';
import { needsManualRetry, STALE_CHANGE_MS } from './staleChange';

/** Time the webhook gets to revert the server after it marked the refund as succeeded. */
const REFUND_REVERT_MS = 60 * 1000;

export type UnappliedOrderError = 'PREVIOUS_UPGRADE_PENDING' | 'PREVIOUS_UPGRADE_FAILED';
export type ServerChangeBlock = UnappliedOrderError | 'REFUND_PENDING';

/**
 * Serializes everything that adds to a server's order chain (free change, upgrade checkout,
 * withdrawal/refund) until the transaction ends. Without it two requests could both pass their
 * checks and then build on a state the other one is about to replace. Take it first, re-check
 * inside, and never do HTTP calls while holding it.
 */
export async function lockServerChanges(tx: Prisma.TransactionClient, gameServerId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`server-change:${gameServerId}`}))`;
}

/**
 * Why the server can't be changed right now, if there is a reason:
 *
 * - A paid upgrade/free change that is not applied yet (still running, or failed until an admin
 *   retries it) leaves the server row on its old spec/expiry: a new change would be priced from
 *   that and, once applied, overwrite the earlier order.
 * - A withdrawal/refund in flight (or just confirmed) reverts or suspends the server, which would
 *   undo the new change.
 */
export async function findServerChangeBlock(
    gameServerId: string,
    userId: string,
    db: Prisma.TransactionClient = prisma,
): Promise<ServerChangeBlock | null> {
    const now = new Date();
    const [unapplied, pendingRefund] = [
        await db.gameServerOrder.findFirst({
            where: {
                ...activePaidOrderWhere(),
                gameServerId,
                type: { in: [...SERVER_CHANGE_ORDER_TYPES] },
                provisioningStatus: { not: 'SUBMITTED' },
                // A free change whose runtime is over can't be retried and nothing is owed for
                // it, so it must not block the server forever.
                NOT: { type: 'DOWNGRADE', expiresAt: { lte: now } },
            },
            select: { id: true, provisioningStatus: true, paidAt: true, createdAt: true },
        }),
        await db.refund.findFirst({
            where: {
                ...orderEndingRefundWhere(),
                order: { gameServerId },
                AND: {
                    OR: [
                        // Without a Stripe id the refund was never created there (the request
                        // failed) once the request itself is over: such a leftover must not
                        // block forever.
                        { status: 'PENDING', stripeRefundId: { not: null } },
                        {
                            status: 'PENDING',
                            createdAt: { gte: new Date(now.getTime() - STALE_CHANGE_MS) },
                        },
                        // The webhook marks the refund as succeeded first and reverts the server
                        // after that (`undoRefundedOrder`).
                        {
                            status: 'SUCCEEDED',
                            updatedAt: { gte: new Date(now.getTime() - REFUND_REVERT_MS) },
                        },
                    ],
                },
            },
            select: { id: true },
        }),
    ];

    const block: ServerChangeBlock | null = unapplied
        ? needsManualRetry(unapplied, now)
            ? 'PREVIOUS_UPGRADE_FAILED'
            : 'PREVIOUS_UPGRADE_PENDING'
        : pendingRefund
          ? 'REFUND_PENDING'
          : null;
    if (!block) return null;

    logger.info(`Refused server change: ${block}`, 'PAYMENT', {
        userId,
        gameServerId,
        details: { orderId: unapplied?.id, refundId: pendingRefund?.id },
    });
    return block;
}

/** The fields a change is priced from. */
export const serverStateSelect = {
    expires: true,
    cpuPercent: true,
    ramMB: true,
    diskMB: true,
    backupCount: true,
    allocations: true,
    resourceTierId: true,
} as const satisfies Prisma.GameServerSelect;

type ServerState = Prisma.GameServerGetPayload<{ select: typeof serverStateSelect }>;

/** Whether the server still has the build a quote was made for (the expiry is not compared). */
export function hasSameBuild(a: ServerState, b: ServerState): boolean {
    return (
        a.cpuPercent === b.cpuPercent &&
        a.ramMB === b.ramMB &&
        a.diskMB === b.diskMB &&
        a.backupCount === b.backupCount &&
        a.allocations === b.allocations &&
        a.resourceTierId === b.resourceTierId
    );
}

/**
 * Closes every open upgrade checkout of the server: each was priced against the config it saw
 * then, so paying it after a newer change would charge (and apply) the wrong thing.
 */
export async function expireOpenUpgradeCheckouts(gameServerId: string, userId: string) {
    const open = await prisma.gameServerOrder.findMany({
        where: { gameServerId, type: 'UPGRADE', status: 'PENDING', stripeSessionId: { not: null } },
        select: { id: true, stripeSessionId: true },
    });
    for (const order of open) {
        try {
            // The `checkout.session.expired` webhook then marks the order EXPIRED.
            const session = await stripe.checkout.sessions.retrieve(order.stripeSessionId!);
            if (session.status === 'open') await stripe.checkout.sessions.expire(session.id);
        } catch (error) {
            logger.warn('Could not expire an older upgrade checkout', 'PAYMENT', {
                userId,
                gameServerId,
                details: { orderId: order.id, error },
            });
        }
    }
}

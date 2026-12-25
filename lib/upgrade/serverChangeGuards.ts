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
import { serverStateKey, type ServerState } from './serverState';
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

export const serverStateSelect = {
    expires: true,
    cpuPercent: true,
    ramMB: true,
    diskMB: true,
    backupCount: true,
    allocations: true,
    resourceTierId: true,
} as const satisfies Record<keyof ServerState, true>;

/**
 * Whether a paid upgrade can no longer be applied because its server is not in the state it was
 * priced for: an upgrade order carries absolute values, so applying it would restore runtime or
 * hardware that was refunded or converted meanwhile. Call it under `lockServerChanges`, before the
 * order is marked as paid. `basedOn` is the `serverStateKey` from the Stripe session (missing on
 * sessions created before it was introduced).
 *
 * @returns the reason, or null if the order may be applied
 */
export async function findSupersedingChange(
    order: { id: string; gameServerId: string; userId: string },
    basedOn: string | undefined,
    tx: Prisma.TransactionClient,
): Promise<string | null> {
    // Also covers a change that is recorded but not written to the server row yet
    const block = await findServerChangeBlock(order.gameServerId, order.userId, tx);
    if (block) return `another change or refund of the server is in progress (${block})`;

    if (!basedOn) return null;
    const server = await tx.gameServer.findUniqueOrThrow({
        where: { id: order.gameServerId },
        select: serverStateSelect,
    });
    return serverStateKey(server) === basedOn
        ? null
        : 'the server was changed or refunded after this checkout was opened';
}

/**
 * Closes every open upgrade checkout of the server: each was priced against the config it saw
 * then, so paying it after a newer change or a refund would charge (and apply) the wrong thing.
 * Best effort: a session that is being paid right now is caught by `findSupersedingChange`.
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

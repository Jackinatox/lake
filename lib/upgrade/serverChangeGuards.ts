import 'server-only';

import type { Prisma } from '@/app/client/generated/client';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import { stripe } from '@/lib/stripe';

/** Order types that change a running server's build/expiry (see docs/server-upgrade.md). */
export const SERVER_CHANGE_ORDER_TYPES = ['UPGRADE', 'DOWNGRADE'] as const;

export type UnappliedOrderError = 'PREVIOUS_UPGRADE_PENDING' | 'PREVIOUS_UPGRADE_FAILED';

/**
 * A paid upgrade/downgrade that is not applied yet (webhook still running, or FAILED until an
 * admin retries it) leaves the server row on its old spec/expiry: a new change would be priced
 * from that and, once applied, overwrite the earlier order. Returns the refusal code, if any.
 */
export async function findUnappliedServerChange(
    gameServerId: string,
    userId: string,
    db: Prisma.TransactionClient = prisma,
): Promise<UnappliedOrderError | null> {
    const unapplied = await db.gameServerOrder.findFirst({
        where: {
            gameServerId,
            type: { in: [...SERVER_CHANGE_ORDER_TYPES] },
            status: 'PAID',
            provisioningStatus: { not: 'SUBMITTED' },
        },
        select: { id: true, provisioningStatus: true },
    });
    if (!unapplied) return null;

    logger.info('Refused server change: previous change not applied yet', 'PAYMENT', {
        userId,
        gameServerId,
        details: { orderId: unapplied.id, provisioningStatus: unapplied.provisioningStatus },
    });
    return unapplied.provisioningStatus === 'FAILED'
        ? 'PREVIOUS_UPGRADE_FAILED'
        : 'PREVIOUS_UPGRADE_PENDING';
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

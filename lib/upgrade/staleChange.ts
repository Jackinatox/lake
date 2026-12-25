import type { Prisma } from '@/app/client/generated/browser';

/**
 * All automatic attempts of `applyUpgradeOrderWithRetry` are over well within this time. A change
 * that is still `PENDING` later was interrupted (e.g. a deploy killed the process), so nothing
 * will ever finish it: it is treated like `FAILED` and an admin can retry it.
 */
export const STALE_CHANGE_MS = 10 * 60 * 1000;

type ChangeState = Pick<
    Prisma.GameServerOrderGetPayload<object>,
    'provisioningStatus' | 'paidAt' | 'createdAt'
>;

/** Whether an unapplied `UPGRADE`/`DOWNGRADE` order needs an admin (failed, or interrupted). */
export function needsManualRetry(order: ChangeState, now: Date = new Date()): boolean {
    if (order.provisioningStatus === 'FAILED') return true;
    if (order.provisioningStatus !== 'PENDING') return false;
    const since = order.paidAt ?? order.createdAt;
    return since.getTime() < now.getTime() - STALE_CHANGE_MS;
}

/** Prisma equivalent of `needsManualRetry`. */
export function needsManualRetryWhere(now: Date = new Date()): Prisma.GameServerOrderWhereInput {
    const staleBefore = new Date(now.getTime() - STALE_CHANGE_MS);
    return {
        OR: [
            { provisioningStatus: 'FAILED' },
            { provisioningStatus: 'PENDING', paidAt: { lt: staleBefore } },
            { provisioningStatus: 'PENDING', paidAt: null, createdAt: { lt: staleBefore } },
        ],
    };
}

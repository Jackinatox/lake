import { Prisma, RefundStatus, RefundStripeStatus } from '@/app/client/generated/client';
import prisma from '@/lib/prisma';

export type OrderRefundState = {
    orderRefundStatus: RefundStatus;
    orderStatus: 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED';
    totalSucceeded: number;
    totalPending: number;
};

export type AttachStripeRefundIdDb = {
    refund: {
        updateMany: (args: {
            where: { id: string; stripeRefundId: null };
            data: { stripeRefundId: string };
        }) => Promise<{ count: number }>;
        findUnique: (args: {
            where: { id: string };
            select: { stripeRefundId: true };
        }) => Promise<{ stripeRefundId: string | null } | null>;
    };
};

export type SyncOrderRefundStatusTx = {
    $queryRaw: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
    refund: {
        findMany: (args: {
            where: { orderId: string };
            select: { amount: true; status: true };
        }) => Promise<Array<{ amount: number; status: RefundStripeStatus }>>;
    };
    gameServerOrder: {
        update: (args: {
            where: { id: string };
            data: {
                refundStatus: RefundStatus;
                status: 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED';
            };
        }) => Promise<unknown>;
    };
};

export type SyncOrderRefundStatusDb = {
    $transaction: <T>(fn: (tx: SyncOrderRefundStatusTx) => Promise<T>) => Promise<T>;
};

export function isPrismaUniqueConstraintError(error: unknown): boolean {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return true;
    }
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: unknown }).code === 'P2002'
    );
}

export function mapStripeRefundStatus(stripeStatus: string | null | undefined): RefundStripeStatus {
    switch (stripeStatus) {
        case 'pending':
            return 'PENDING';
        case 'succeeded':
            return 'SUCCEEDED';
        case 'failed':
            return 'FAILED';
        case 'canceled':
            return 'CANCELED';
        default:
            return 'PENDING';
    }
}

export function computeOrderRefundState(
    priceCents: number,
    refunds: ReadonlyArray<{ amount: number; status: RefundStripeStatus }>,
): OrderRefundState {
    const roundedPriceCents = Math.round(priceCents);
    const totalSucceeded = refunds
        .filter((r) => r.status === 'SUCCEEDED')
        .reduce((sum, r) => sum + r.amount, 0);
    const totalPending = refunds
        .filter((r) => r.status === 'PENDING')
        .reduce((sum, r) => sum + r.amount, 0);

    if (roundedPriceCents > 0 && totalSucceeded >= roundedPriceCents) {
        return {
            orderRefundStatus: 'FULL',
            orderStatus: 'REFUNDED',
            totalSucceeded,
            totalPending,
        };
    }

    if (totalSucceeded > 0 || totalPending > 0) {
        return {
            orderRefundStatus: 'PARTIAL',
            orderStatus: 'PARTIALLY_REFUNDED',
            totalSucceeded,
            totalPending,
        };
    }

    return {
        orderRefundStatus: 'NONE',
        orderStatus: 'PAID',
        totalSucceeded,
        totalPending,
    };
}

/**
 * Atomically attach `stripeRefundId` to a `Refund` row if it is still `null`.
 * Tolerates a concurrent webhook having already attached the exact same `stripeRefundId`.
 */
export async function attachStripeRefundId(
    refundRecordId: string,
    stripeRefundId: string,
    db: AttachStripeRefundIdDb = prisma,
): Promise<{ attached: boolean }> {
    try {
        const result = await db.refund.updateMany({
            where: {
                id: refundRecordId,
                stripeRefundId: null,
            },
            data: {
                stripeRefundId,
            },
        });
        if (result.count === 1) {
            return { attached: true };
        }
    } catch (error) {
        if (!isPrismaUniqueConstraintError(error)) {
            throw error;
        }
    }

    const existing = await db.refund.findUnique({
        where: { id: refundRecordId },
        select: { stripeRefundId: true },
    });
    if (existing?.stripeRefundId === stripeRefundId) {
        return { attached: false };
    }

    throw new Error(
        `Failed to attach stripeRefundId ${stripeRefundId} to refund ${refundRecordId} (current: ${existing?.stripeRefundId ?? 'missing'})`,
    );
}

/**
 * Recompute and persist `GameServerOrder.refundStatus` and `GameServerOrder.status`
 * under a row-level lock (`FOR UPDATE`) so concurrent webhooks and refund actions
 * cannot overwrite a newer status with a stale snapshot.
 */
export async function syncOrderRefundStatus(
    orderId: string,
    db: SyncOrderRefundStatusDb = prisma,
): Promise<OrderRefundState | null> {
    return db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ price: number }>>`
            SELECT "price" FROM "GameServerOrder" WHERE "id" = ${orderId} FOR UPDATE
        `;
        const order = rows[0];
        if (!order) {
            return null;
        }

        const allRefunds = await tx.refund.findMany({
            where: { orderId },
            select: { amount: true, status: true },
        });

        const state = computeOrderRefundState(Number(order.price), allRefunds);

        await tx.gameServerOrder.update({
            where: { id: orderId },
            data: {
                refundStatus: state.orderRefundStatus,
                status: state.orderStatus,
            },
        });

        return state;
    });
}

import type {
    OrderStatus,
    OrderType,
    Prisma,
    ProvisioningStatus,
    RefundServerAction,
    RefundStripeStatus,
    RefundType,
} from '@/app/client/generated/browser';

/** Order statuses representing an order that was paid (and not fully refunded). */
export const PAID_ORDER_STATUSES = [
    'PAID',
    'PARTIALLY_REFUNDED',
] as const satisfies readonly OrderStatus[];

/** Order types that change a running server's build/expiry (see docs/server-upgrade.md). */
export const SERVER_CHANGE_ORDER_TYPES = [
    'UPGRADE',
    'DOWNGRADE',
] as const satisfies readonly OrderType[];

/** Refund statuses that are either in flight or already settled (i.e. not FAILED / CANCELED). */
export const ACTIVE_REFUND_STATUSES = [
    'PENDING',
    'SUCCEEDED',
] as const satisfies readonly RefundStripeStatus[];

/** Refund server actions that terminate or revert the order's server effect. */
export const ORDER_ENDING_SERVER_ACTIONS = [
    'SHORTEN',
    'SUSPEND',
] as const satisfies readonly RefundServerAction[];

/** Minimal `Refund` projection required by `isOrderEndingRefund` and the order checks below. */
export const orderEndingRefundSelect = {
    status: true,
    type: true,
    serverAction: true,
} as const satisfies Prisma.RefundSelect;

export type OrderEndingRefundFields = {
    status: RefundStripeStatus;
    type: RefundType;
    serverAction: RefundServerAction;
};

export type ActiveOrderCheckFields = {
    status: OrderStatus;
    refunds: readonly OrderEndingRefundFields[];
};

export type AppliedOrderCheckFields = ActiveOrderCheckFields & {
    type: OrderType;
    provisioningStatus: ProvisioningStatus;
};

/**
 * Prisma `where` fragment matching a `Refund` that ends or reverts an order's service:
 * any active (`PENDING` or `SUCCEEDED`) withdrawal (`WITHDRAWAL`), or any active refund
 * whose `serverAction` is `SHORTEN` or `SUSPEND`.
 *
 * Legitimate goodwill partial refunds (`type: 'REFUND'`, `serverAction: 'NONE'`) and
 * failed/canceled refunds do NOT match this predicate.
 */
export function orderEndingRefundWhere(): Prisma.RefundWhereInput {
    return {
        status: { in: [...ACTIVE_REFUND_STATUSES] },
        OR: [{ type: 'WITHDRAWAL' }, { serverAction: { in: [...ORDER_ENDING_SERVER_ACTIONS] } }],
    };
}

/**
 * Prisma `where` fragment for paid orders that still count on the server: `status` is `PAID` or
 * `PARTIALLY_REFUNDED`, and no *succeeded* refund ended/reverted the order.
 *
 * A `PENDING` withdrawal does not exclude the order: its server effect is only undone once the
 * webhook confirms the refund, and Stripe can still reject it. Until then it must keep blocking
 * the withdrawal of earlier orders and stay the state that later reverts restore. To ask whether
 * a new withdrawal or retry may start on the order itself, use `openPaidOrderWhere()`.
 *
 * Intentionally keeps unapplied (`PENDING` / `FAILED`) paid upgrades so withdrawal blocking,
 * checkout guards, and retry guards continue to treat them as active paid orders until
 * withdrawn or applied.
 */
export function activePaidOrderWhere(): Prisma.GameServerOrderWhereInput {
    return {
        status: { in: [...PAID_ORDER_STATUSES] },
        refunds: { none: { ...orderEndingRefundWhere(), status: 'SUCCEEDED' } },
    };
}

/**
 * Prisma `where` fragment for active paid orders that also have no withdrawal or server-ending
 * refund in flight (`PENDING`), i.e. orders the user may still withdraw or an admin may retry.
 */
export function openPaidOrderWhere(): Prisma.GameServerOrderWhereInput {
    return {
        status: { in: [...PAID_ORDER_STATUSES] },
        refunds: { none: orderEndingRefundWhere() },
    };
}

/**
 * Prisma `where` fragment for orders whose spec and expiry are actually effective on the server:
 * `activePaidOrderWhere()`, additionally excluding unapplied `UPGRADE` / `DOWNGRADE` orders
 * (`provisioningStatus` `PENDING` or `FAILED`) that were never written to Pterodactyl / `GameServer`.
 *
 * All other orders (`CONFIGURED`, `NEW`, `PACKAGE`, `RENEW`, `FREE_SERVER`) are kept
 * regardless of `provisioningStatus` because `FREE_SERVER` and legacy pre-migration creation
 * orders carry `provisioningStatus: 'PENDING'`.
 */
export function appliedActiveOrderWhere(): Prisma.GameServerOrderWhereInput {
    return {
        ...activePaidOrderWhere(),
        NOT: {
            type: { in: [...SERVER_CHANGE_ORDER_TYPES] },
            provisioningStatus: { not: 'SUBMITTED' },
        },
    };
}

/** Pure JS equivalent of `orderEndingRefundWhere()` for already-fetched refund records. */
export function isOrderEndingRefund(refund: OrderEndingRefundFields): boolean {
    if (!(ACTIVE_REFUND_STATUSES as readonly RefundStripeStatus[]).includes(refund.status)) {
        return false;
    }
    return (
        refund.type === 'WITHDRAWAL' ||
        (ORDER_ENDING_SERVER_ACTIONS as readonly RefundServerAction[]).includes(refund.serverAction)
    );
}

/** Pure JS equivalent of `activePaidOrderWhere()` for an order loaded with its refunds. */
export function isActivePaidOrder(order: ActiveOrderCheckFields): boolean {
    if (!(PAID_ORDER_STATUSES as readonly OrderStatus[]).includes(order.status)) {
        return false;
    }
    return !order.refunds.some(
        (refund) => refund.status === 'SUCCEEDED' && isOrderEndingRefund(refund),
    );
}

/** Pure JS equivalent of `openPaidOrderWhere()` for an order loaded with its refunds. */
export function isOpenPaidOrder(order: ActiveOrderCheckFields): boolean {
    return isActivePaidOrder(order) && !order.refunds.some(isOrderEndingRefund);
}

/** Pure JS equivalent of `appliedActiveOrderWhere()` for an order loaded with its refunds. */
export function isAppliedActiveOrder(order: AppliedOrderCheckFields): boolean {
    if (!isActivePaidOrder(order)) {
        return false;
    }
    const isChange = (SERVER_CHANGE_ORDER_TYPES as readonly OrderType[]).includes(order.type);
    return !(isChange && order.provisioningStatus !== 'SUBMITTED');
}

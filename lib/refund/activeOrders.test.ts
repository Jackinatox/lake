import { describe, expect, it } from 'bun:test';
import type {
    OrderStatus,
    OrderType,
    Prisma,
    ProvisioningStatus,
    RefundServerAction,
    RefundStatus,
    RefundStripeStatus,
    RefundType,
} from '@/app/client/generated/browser';
import {
    activePaidOrderWhere,
    appliedActiveOrderWhere,
    isActivePaidOrder,
    isAppliedActiveOrder,
    isOpenPaidOrder,
    isOrderEndingRefund,
    openPaidOrderWhere,
} from './activeOrders';
import { calculateWithdrawalEligibility } from './refundLogic';

type TestRefund = {
    amount: number;
    status: RefundStripeStatus;
    type: RefundType;
    serverAction: RefundServerAction;
    isAutomatic: boolean;
};

type TestOrder = {
    id: string;
    gameServerId: string;
    type: OrderType;
    status: OrderStatus;
    refundStatus: RefundStatus;
    provisioningStatus: ProvisioningStatus;
    price: number;
    cpuPercent: number;
    ramMB: number;
    createdAt: Date;
    expiresAt: Date;
    refunds: TestRefund[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

function makeOrder(overrides: Partial<TestOrder> = {}): TestOrder {
    const createdAt = overrides.createdAt ?? new Date(Date.now() - 2 * DAY_MS - 60_000);
    const expiresAt = overrides.expiresAt ?? new Date(createdAt.getTime() + 30 * DAY_MS);
    return {
        id: 'order-default',
        gameServerId: 'server-1',
        type: 'UPGRADE',
        status: 'PAID',
        refundStatus: 'NONE',
        provisioningStatus: 'SUBMITTED',
        price: 1000,
        cpuPercent: 200,
        ramMB: 2048,
        createdAt,
        expiresAt,
        refunds: [],
        ...overrides,
    };
}

function makeRefund(overrides: Partial<TestRefund> = {}): TestRefund {
    return {
        amount: 500,
        status: 'SUCCEEDED',
        type: 'WITHDRAWAL',
        serverAction: 'SHORTEN',
        isAutomatic: true,
        ...overrides,
    };
}

function matchesEnumFilter<T extends string>(value: T, filter: unknown): boolean {
    if (filter === undefined) return true;
    if (typeof filter === 'string') return value === filter;
    if (typeof filter === 'object' && filter !== null) {
        const f = filter as { equals?: T; in?: T[]; notIn?: T[]; not?: unknown };
        if (f.equals !== undefined && value !== f.equals) return false;
        if (f.in !== undefined && !f.in.includes(value)) return false;
        if (f.notIn !== undefined && f.notIn.includes(value)) return false;
        if (f.not !== undefined && matchesEnumFilter(value, f.not)) return false;
        return true;
    }
    throw new Error(`Unsupported filter: ${JSON.stringify(filter)}`);
}

function matchesRefundWhere(refund: TestRefund, where: Prisma.RefundWhereInput): boolean {
    if (where.AND) {
        const andList = Array.isArray(where.AND) ? where.AND : [where.AND];
        if (!andList.every((sub) => matchesRefundWhere(refund, sub))) return false;
    }
    if (where.OR && !where.OR.some((sub) => matchesRefundWhere(refund, sub))) return false;
    if (where.NOT) {
        const notList = Array.isArray(where.NOT) ? where.NOT : [where.NOT];
        if (notList.some((sub) => matchesRefundWhere(refund, sub))) return false;
    }
    if (!matchesEnumFilter(refund.status, where.status)) return false;
    if (!matchesEnumFilter(refund.type, where.type)) return false;
    if (!matchesEnumFilter(refund.serverAction, where.serverAction)) return false;
    return true;
}

function matchesOrderWhere(order: TestOrder, where: Prisma.GameServerOrderWhereInput): boolean {
    if (where.AND) {
        const andList = Array.isArray(where.AND) ? where.AND : [where.AND];
        if (!andList.every((sub) => matchesOrderWhere(order, sub))) return false;
    }
    if (where.OR && !where.OR.some((sub) => matchesOrderWhere(order, sub))) return false;
    if (where.NOT) {
        const notList = Array.isArray(where.NOT) ? where.NOT : [where.NOT];
        if (notList.some((sub) => matchesOrderWhere(order, sub))) return false;
    }
    if (!matchesEnumFilter(order.status, where.status)) return false;
    if (!matchesEnumFilter(order.type, where.type)) return false;
    if (!matchesEnumFilter(order.provisioningStatus, where.provisioningStatus)) return false;
    if (where.refunds) {
        if (
            where.refunds.none &&
            order.refunds.some((r) => matchesRefundWhere(r, where.refunds!.none!))
        ) {
            return false;
        }
        if (
            where.refunds.some &&
            !order.refunds.some((r) => matchesRefundWhere(r, where.refunds!.some!))
        ) {
            return false;
        }
        if (
            where.refunds.every &&
            !order.refunds.every((r) => matchesRefundWhere(r, where.refunds!.every!))
        ) {
            return false;
        }
    }
    return true;
}

function expectActiveMatch(order: TestOrder, expectedActive: boolean, expectedApplied: boolean) {
    expect(matchesOrderWhere(order, activePaidOrderWhere())).toBe(expectedActive);
    expect(isActivePaidOrder(order)).toBe(expectedActive);
    expect(matchesOrderWhere(order, appliedActiveOrderWhere())).toBe(expectedApplied);
    expect(isAppliedActiveOrder(order)).toBe(expectedApplied);
}

function expectOpenMatch(order: TestOrder, expectedOpen: boolean) {
    expect(matchesOrderWhere(order, openPaidOrderWhere())).toBe(expectedOpen);
    expect(isOpenPaidOrder(order)).toBe(expectedOpen);
}

describe('activeOrders predicates & C-1 exploit prevention', () => {
    it('prevents the free maxed-out server exploit when reverting after a pro-rata withdrawal', () => {
        const now = Date.now();
        const order1 = makeOrder({
            id: 'order-1',
            type: 'CONFIGURED',
            status: 'PAID',
            cpuPercent: 100,
            ramMB: 1024,
            createdAt: new Date(now - 5 * DAY_MS),
        });
        // Order 2: big upgrade, withdrawn pro-rata after >24h -> PARTIALLY_REFUNDED + WITHDRAWAL
        const order2 = makeOrder({
            id: 'order-2',
            type: 'UPGRADE',
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            cpuPercent: 1600,
            ramMB: 24576,
            createdAt: new Date(now - 2 * DAY_MS),
            refunds: [
                makeRefund({
                    amount: 9950,
                    status: 'SUCCEEDED',
                    type: 'WITHDRAWAL',
                    serverAction: 'SHORTEN',
                }),
            ],
        });
        // Order 3: tiny upgrade withdrawn immediately (<24h, full refund)
        const order3 = makeOrder({
            id: 'order-3',
            type: 'UPGRADE',
            status: 'REFUNDED',
            refundStatus: 'FULL',
            cpuPercent: 100,
            ramMB: 1024,
            createdAt: new Date(now - 1 * 60 * 60 * 1000),
            refunds: [
                makeRefund({
                    amount: 500,
                    status: 'SUCCEEDED',
                    type: 'WITHDRAWAL',
                    serverAction: 'SHORTEN',
                }),
            ],
        });

        const allOrders = [order3, order2, order1];
        const previousForOrder3 = allOrders.find(
            (o) =>
                o.id !== order3.id &&
                o.createdAt < order3.createdAt &&
                matchesOrderWhere(o, appliedActiveOrderWhere()),
        );

        expect(previousForOrder3?.id).toBe('order-1');
        expect(previousForOrder3?.cpuPercent).toBe(100);
        expect(previousForOrder3?.ramMB).toBe(1024);
    });

    it('keeps a later order active while its withdrawal is pending and frees it once it succeeded', () => {
        const pendingWithdrawn = makeOrder({
            id: 'order-later-pending',
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            refunds: [
                makeRefund({
                    status: 'PENDING',
                    type: 'WITHDRAWAL',
                    serverAction: 'SHORTEN',
                }),
            ],
        });
        const succeededWithdrawn = makeOrder({
            id: 'order-later-succeeded',
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            refunds: [
                makeRefund({
                    status: 'SUCCEEDED',
                    type: 'WITHDRAWAL',
                    serverAction: 'SHORTEN',
                }),
            ],
        });

        // Stripe can still reject it: earlier orders stay blocked, but the order itself is not
        // open for another withdrawal or an admin retry.
        expectActiveMatch(pendingWithdrawn, true, true);
        expectOpenMatch(pendingWithdrawn, false);

        expectActiveMatch(succeededWithdrawn, false, false);
        expectOpenMatch(succeededWithdrawn, false);

        const rejectedWithdrawal = makeOrder({
            id: 'order-later-rejected',
            refunds: [makeRefund({ status: 'FAILED' })],
        });
        expectActiveMatch(rejectedWithdrawal, true, true);
        expectOpenMatch(rejectedWithdrawal, true);
    });

    it('preserves legitimate partial goodwill refunds (REFUND + serverAction NONE) and remaining withdrawal eligibility', () => {
        const goodwillSucceeded = makeOrder({
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            price: 3000,
            refunds: [
                makeRefund({
                    amount: 500,
                    status: 'SUCCEEDED',
                    type: 'REFUND',
                    serverAction: 'NONE',
                    isAutomatic: false,
                }),
            ],
        });
        const goodwillPending = makeOrder({
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            price: 3000,
            refunds: [
                makeRefund({
                    amount: 500,
                    status: 'PENDING',
                    type: 'REFUND',
                    serverAction: 'NONE',
                    isAutomatic: false,
                }),
            ],
        });

        expectActiveMatch(goodwillSucceeded, true, true);
        expectActiveMatch(goodwillPending, true, true);
        expectOpenMatch(goodwillSucceeded, true);
        expectOpenMatch(goodwillPending, true);

        const eligibility = calculateWithdrawalEligibility(
            goodwillSucceeded,
            goodwillSucceeded.refunds,
        );
        expect(eligibility.eligible).toBe(true);
        // 2 used days out of 30 -> proRata = floor(3000 * 28/30) = 2800; remainingBalance = 2500
        expect(eligibility.refundableAmountCents).toBe(2500);
    });

    it('excludes admin partial refunds with serverAction SHORTEN or SUSPEND', () => {
        for (const serverAction of ['SHORTEN', 'SUSPEND'] as const) {
            const order = makeOrder({
                status: 'PARTIALLY_REFUNDED',
                refundStatus: 'PARTIAL',
                price: 3000,
                refunds: [
                    makeRefund({
                        amount: 500,
                        status: 'SUCCEEDED',
                        type: 'REFUND',
                        serverAction,
                        isAutomatic: false,
                    }),
                ],
            });

            expectActiveMatch(order, false, false);
            const eligibility = calculateWithdrawalEligibility(order, order.refunds);
            expect(eligibility.eligible).toBe(false);
        }
    });

    it('excludes admin-initiated pro-rata WITHDRAWAL (isAutomatic: false) and blocks user re-withdrawal', () => {
        const adminWithdrawn = makeOrder({
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            price: 3000,
            refunds: [
                makeRefund({
                    amount: 2000,
                    status: 'SUCCEEDED',
                    type: 'WITHDRAWAL',
                    serverAction: 'SUSPEND',
                    isAutomatic: false,
                }),
            ],
        });

        expectActiveMatch(adminWithdrawn, false, false);
        const eligibility = calculateWithdrawalEligibility(adminWithdrawn, adminWithdrawn.refunds);
        expect(eligibility.eligible).toBe(false);
    });

    it('does not invalidate an order on FAILED or CANCELED withdrawal attempts', () => {
        for (const status of ['FAILED', 'CANCELED'] as const) {
            const order = makeOrder({
                status: 'PAID',
                refundStatus: 'NONE',
                price: 3000,
                refunds: [
                    makeRefund({
                        amount: 2800,
                        status,
                        type: 'WITHDRAWAL',
                        serverAction: 'SHORTEN',
                        isAutomatic: true,
                    }),
                ],
            });

            expectActiveMatch(order, true, true);
            const eligibility = calculateWithdrawalEligibility(order, order.refunds);
            expect(eligibility.eligible).toBe(true);
            expect(eligibility.refundableAmountCents).toBe(2800);
        }
    });

    it('handles mixed refunds on the same order accurately', () => {
        const goodwillPlusFailedWithdrawal = makeOrder({
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            refunds: [
                makeRefund({
                    amount: 300,
                    status: 'SUCCEEDED',
                    type: 'REFUND',
                    serverAction: 'NONE',
                    isAutomatic: false,
                }),
                makeRefund({
                    amount: 700,
                    status: 'FAILED',
                    type: 'WITHDRAWAL',
                    serverAction: 'SHORTEN',
                    isAutomatic: true,
                }),
            ],
        });
        expectActiveMatch(goodwillPlusFailedWithdrawal, true, true);

        const goodwillPlusSucceededWithdrawal = makeOrder({
            status: 'PARTIALLY_REFUNDED',
            refundStatus: 'PARTIAL',
            refunds: [
                makeRefund({
                    amount: 300,
                    status: 'SUCCEEDED',
                    type: 'REFUND',
                    serverAction: 'NONE',
                    isAutomatic: false,
                }),
                makeRefund({
                    amount: 500,
                    status: 'SUCCEEDED',
                    type: 'WITHDRAWAL',
                    serverAction: 'SHORTEN',
                    isAutomatic: true,
                }),
            ],
        });
        expectActiveMatch(goodwillPlusSucceededWithdrawal, false, false);
    });

    it('distinguishes unapplied UPGRADE orders between activePaidOrderWhere and appliedActiveOrderWhere', () => {
        for (const provisioningStatus of ['PENDING', 'FAILED'] as const) {
            const unappliedUpgrade = makeOrder({
                type: 'UPGRADE',
                status: 'PAID',
                provisioningStatus,
            });
            // Still legally paid/active (blocks earlier withdrawal & duplicate checkout),
            // but NOT applied to PT/DB (never restored by revertToPreviousOrder or backfilled).
            expectActiveMatch(unappliedUpgrade, true, false);

            const withdrawnUnappliedUpgrade = makeOrder({
                type: 'UPGRADE',
                status: 'PARTIALLY_REFUNDED',
                refundStatus: 'PARTIAL',
                provisioningStatus,
                refunds: [
                    makeRefund({
                        status: 'SUCCEEDED',
                        type: 'WITHDRAWAL',
                        serverAction: 'SHORTEN',
                    }),
                ],
            });
            expectActiveMatch(withdrawnUnappliedUpgrade, false, false);
        }
    });

    it('keeps non-UPGRADE orders in appliedActiveOrderWhere even when provisioningStatus is PENDING', () => {
        for (const type of ['CONFIGURED', 'NEW', 'PACKAGE', 'RENEW', 'FREE_SERVER'] as const) {
            const order = makeOrder({
                type,
                status: 'PAID',
                provisioningStatus: 'PENDING',
            });
            expectActiveMatch(order, true, true);
        }
    });

    it('always excludes non-paid statuses', () => {
        for (const status of ['PENDING', 'PAYMENT_FAILED', 'EXPIRED', 'REFUNDED'] as const) {
            const order = makeOrder({
                status,
                provisioningStatus: 'SUBMITTED',
            });
            expectActiveMatch(order, false, false);
        }
    });

    it('evaluates isOrderEndingRefund directly', () => {
        expect(
            isOrderEndingRefund(
                makeRefund({ status: 'SUCCEEDED', type: 'WITHDRAWAL', serverAction: 'NONE' }),
            ),
        ).toBe(true);
        expect(
            isOrderEndingRefund(
                makeRefund({ status: 'PENDING', type: 'REFUND', serverAction: 'SHORTEN' }),
            ),
        ).toBe(true);
        expect(
            isOrderEndingRefund(
                makeRefund({ status: 'SUCCEEDED', type: 'REFUND', serverAction: 'SUSPEND' }),
            ),
        ).toBe(true);
        expect(
            isOrderEndingRefund(
                makeRefund({ status: 'SUCCEEDED', type: 'REFUND', serverAction: 'NONE' }),
            ),
        ).toBe(false);
        expect(
            isOrderEndingRefund(
                makeRefund({ status: 'FAILED', type: 'WITHDRAWAL', serverAction: 'SUSPEND' }),
            ),
        ).toBe(false);
        expect(
            isOrderEndingRefund(
                makeRefund({ status: 'CANCELED', type: 'REFUND', serverAction: 'SHORTEN' }),
            ),
        ).toBe(false);
    });
});

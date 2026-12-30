import { describe, expect, it } from 'bun:test';
import Stripe from 'stripe';
import {
    OrderType,
    RefundServerAction,
    RefundStatus,
    RefundStripeStatus,
    RefundType,
} from '@/app/client/generated/client';
import {
    HandleRefundUpdatedDeps,
    handleRefundUpdated,
    RefundWebhookDb,
    RefundWebhookRecord,
} from '@/app/webhook/handleRefundWebhooks';
import {
    attachStripeRefundId,
    AttachStripeRefundIdDb,
    computeOrderRefundState,
    syncOrderRefundStatus,
} from './refundReconciliation';

type StoredOrder = {
    id: string;
    userId: string;
    gameServerId: string | null;
    stripePaymentIntent: string | null;
    stripeChargeId: string | null;
    type: OrderType;
    price: number;
    status: 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED';
    refundStatus: RefundStatus;
    user: { email: string; name: string | null };
    creationGameData: { name: string };
};

type StoredRefund = {
    id: string;
    orderId: string;
    stripeRefundId: string | null;
    receiptNumber: string | null;
    amount: number;
    reason: string | null;
    internalNote: string | null;
    status: RefundStripeStatus;
    type: RefundType;
    serverAction: RefundServerAction;
    isAutomatic: boolean;
    initiatedBy: string | null;
};

function createUniqueConstraintError(message = 'Unique constraint failed on stripeRefundId') {
    return Object.assign(new Error(message), { code: 'P2002' });
}

function makeStripeRefund(overrides: Partial<Stripe.Refund> = {}): Stripe.Refund {
    return {
        id: 're_default_1',
        object: 'refund',
        amount: 2000,
        balance_transaction: null,
        charge: 'ch_default_1',
        created: Math.floor(Date.now() / 1000),
        currency: 'eur',
        destination_details: undefined,
        metadata: {},
        payment_intent: 'pi_default_1',
        reason: 'requested_by_customer',
        receipt_number: null,
        source_transfer_reversal: null,
        status: 'succeeded',
        transfer_reversal: null,
        ...overrides,
    };
}

class InMemoryRefundDb implements RefundWebhookDb, AttachStripeRefundIdDb {
    orders = new Map<string, StoredOrder>();
    refunds = new Map<string, StoredRefund>();
    private nextRefundSeq = 1;
    private orderLocks = new Map<string, Promise<void>>();
    beforeRefundCreate?: (stripeRefundId: string) => Promise<void>;

    seedOrder(order: Partial<StoredOrder> & { id: string }): StoredOrder {
        const stored: StoredOrder = {
            userId: 'user_1',
            gameServerId: 'gs_1',
            stripePaymentIntent: 'pi_default_1',
            stripeChargeId: 'ch_default_1',
            type: 'CONFIGURED',
            price: 2000,
            status: 'PAID',
            refundStatus: 'NONE',
            user: { email: 'user@example.com', name: 'Test User' },
            creationGameData: { name: 'Minecraft' },
            ...order,
        };
        this.orders.set(stored.id, stored);
        return stored;
    }

    seedRefund(refund: Partial<StoredRefund> & { id: string; orderId: string }): StoredRefund {
        const stored: StoredRefund = {
            stripeRefundId: null,
            receiptNumber: null,
            amount: 2000,
            reason: 'Withdrawal',
            internalNote: null,
            status: 'PENDING',
            type: 'WITHDRAWAL',
            serverAction: 'SUSPEND',
            isAutomatic: true,
            initiatedBy: null,
            ...refund,
        };
        this.refunds.set(stored.id, stored);
        return stored;
    }

    private toWebhookRecord(row: StoredRefund): RefundWebhookRecord {
        const order = this.orders.get(row.orderId);
        if (!order) {
            throw new Error(`Missing order ${row.orderId} for refund ${row.id}`);
        }
        return {
            id: row.id,
            orderId: row.orderId,
            stripeRefundId: row.stripeRefundId,
            receiptNumber: row.receiptNumber,
            amount: row.amount,
            reason: row.reason,
            status: row.status,
            type: row.type,
            serverAction: row.serverAction,
            order: {
                id: order.id,
                userId: order.userId,
                gameServerId: order.gameServerId,
                stripePaymentIntent: order.stripePaymentIntent,
                stripeChargeId: order.stripeChargeId,
            },
        };
    }

    private hasOtherStripeRefundId(stripeRefundId: string, ignoreRefundId?: string): boolean {
        for (const row of this.refunds.values()) {
            if (row.id !== ignoreRefundId && row.stripeRefundId === stripeRefundId) {
                return true;
            }
        }
        return false;
    }

    private async withOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.orderLocks.get(orderId) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
            release = resolve;
        });
        const queued = previous.then(() => current);
        this.orderLocks.set(orderId, queued);

        await previous;
        try {
            return await fn();
        } finally {
            release();
            if (this.orderLocks.get(orderId) === queued) {
                this.orderLocks.delete(orderId);
            }
        }
    }

    refund = {
        findUnique: async (args: {
            where: { stripeRefundId: string } | { id: string };
            include?: { order: true };
            select?: { stripeRefundId: true };
        }): Promise<any> => {
            await Promise.resolve();
            let match: StoredRefund | undefined;
            if ('id' in args.where) {
                match = this.refunds.get(args.where.id);
            } else {
                for (const row of this.refunds.values()) {
                    if (row.stripeRefundId === args.where.stripeRefundId) {
                        match = row;
                        break;
                    }
                }
            }
            if (!match) return null;
            if (args.select) {
                return { stripeRefundId: match.stripeRefundId };
            }
            return this.toWebhookRecord(match);
        },

        updateMany: async (args: {
            where: {
                id: string;
                stripeRefundId?: null;
                receiptNumber?: null;
                status?: { not: RefundStripeStatus } | { notIn: RefundStripeStatus[] };
            };
            data: {
                stripeRefundId?: string;
                status?: RefundStripeStatus;
                receiptNumber?: string;
            };
        }): Promise<{ count: number }> => {
            await Promise.resolve();
            const row = this.refunds.get(args.where.id);
            if (!row) return { count: 0 };

            if (args.where.stripeRefundId === null && row.stripeRefundId !== null) {
                return { count: 0 };
            }
            if (args.where.receiptNumber === null && row.receiptNumber !== null) {
                return { count: 0 };
            }
            if (args.where.status) {
                if ('not' in args.where.status && row.status === args.where.status.not) {
                    return { count: 0 };
                }
                if ('notIn' in args.where.status && args.where.status.notIn.includes(row.status)) {
                    return { count: 0 };
                }
            }

            if (
                args.data.stripeRefundId !== undefined &&
                this.hasOtherStripeRefundId(args.data.stripeRefundId, row.id)
            ) {
                throw createUniqueConstraintError();
            }

            if (args.data.stripeRefundId !== undefined) {
                row.stripeRefundId = args.data.stripeRefundId;
            }
            if (args.data.status !== undefined) {
                row.status = args.data.status;
            }
            if (args.data.receiptNumber !== undefined) {
                row.receiptNumber = args.data.receiptNumber;
            }
            return { count: 1 };
        },

        create: async (args: {
            data: {
                orderId: string;
                stripeRefundId: string;
                receiptNumber: string | null;
                amount: number;
                reason: string;
                internalNote: string;
                status: RefundStripeStatus;
                type: RefundType;
                serverAction: RefundServerAction;
                isAutomatic: boolean;
                initiatedBy: string | null;
            };
        }): Promise<StoredRefund> => {
            if (this.beforeRefundCreate) {
                await this.beforeRefundCreate(args.data.stripeRefundId);
            }
            await Promise.resolve();
            if (this.hasOtherStripeRefundId(args.data.stripeRefundId)) {
                throw createUniqueConstraintError();
            }
            const created: StoredRefund = {
                id: `ref_ext_${this.nextRefundSeq++}`,
                ...args.data,
            };
            this.refunds.set(created.id, created);
            return created;
        },
    };

    gameServerOrder = {
        findFirst: async (args: {
            where: { stripePaymentIntent: string } | { stripeChargeId: string };
        }) => {
            await Promise.resolve();
            for (const order of this.orders.values()) {
                if (
                    'stripePaymentIntent' in args.where &&
                    order.stripePaymentIntent === args.where.stripePaymentIntent
                ) {
                    return { id: order.id, userId: order.userId, gameServerId: order.gameServerId };
                }
                if (
                    'stripeChargeId' in args.where &&
                    order.stripeChargeId === args.where.stripeChargeId
                ) {
                    return { id: order.id, userId: order.userId, gameServerId: order.gameServerId };
                }
            }
            return null;
        },

        findUniqueOrThrow: async (args: {
            where: { id: string };
            include: {
                user: { select: { email: true; name: true } };
                creationGameData: { select: { name: true } };
                refunds: { where: { status: 'SUCCEEDED' } };
            };
        }) => {
            await Promise.resolve();
            const order = this.orders.get(args.where.id);
            if (!order) {
                throw new Error(`Order ${args.where.id} not found`);
            }
            const refunds = [...this.refunds.values()]
                .filter((r) => r.orderId === order.id && r.status === 'SUCCEEDED')
                .map((r) => ({ amount: r.amount }));
            return {
                user: order.user,
                creationGameData: order.creationGameData,
                type: order.type,
                price: order.price,
                refunds,
            };
        },
    };

    $transaction = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
        const tx = {
            $queryRaw: async (_query: TemplateStringsArray, ..._values: unknown[]) => {
                const orderId = String(_values[0] ?? '');
                const order = this.orders.get(orderId);
                return order ? [{ price: order.price }] : [];
            },
            refund: {
                findMany: async (args: { where: { orderId: string } }) => {
                    await Promise.resolve();
                    return [...this.refunds.values()]
                        .filter((r) => r.orderId === args.where.orderId)
                        .map((r) => ({ amount: r.amount, status: r.status }));
                },
            },
            gameServerOrder: {
                update: async (args: {
                    where: { id: string };
                    data: {
                        refundStatus: RefundStatus;
                        status: 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED';
                    };
                }) => {
                    await Promise.resolve();
                    const order = this.orders.get(args.where.id);
                    if (!order) {
                        throw new Error(`Order ${args.where.id} not found`);
                    }
                    order.refundStatus = args.data.refundStatus;
                    order.status = args.data.status;
                    return order;
                },
            },
        };

        return this.withOrderLock('__tx_global__', async () => fn(tx));
    };
}

function createTestDeps(db: InMemoryRefundDb) {
    const logs: Array<{ level: 'info' | 'warn' | 'error'; message: string; details?: unknown }> =
        [];
    const undoCalls: Array<{ orderId: string; serverAction: RefundServerAction }> = [];
    const withdrawalEmails: unknown[] = [];
    const refundEmails: unknown[] = [];

    const deps: HandleRefundUpdatedDeps = {
        prisma: db,
        logger: {
            info: async (message, _type, context) => {
                logs.push({ level: 'info', message, details: context?.details });
            },
            warn: async (message, _type, context) => {
                logs.push({ level: 'warn', message, details: context?.details });
            },
            error: async (message, _type, context) => {
                logs.push({ level: 'error', message, details: context?.details });
            },
        },
        undoRefundedOrder: async (orderId, serverAction) => {
            undoCalls.push({ orderId, serverAction });
        },
        sendWithdrawalEmail: async (params) => {
            withdrawalEmails.push(params);
        },
        sendRefundEmail: async (params) => {
            refundEmails.push(params);
        },
        syncOrderRefundStatus: (orderId) => syncOrderRefundStatus(orderId, db),
    };

    return { deps, logs, undoCalls, withdrawalEmails, refundEmails };
}

describe('refundReconciliation & handleRefundUpdated', () => {
    it('reconciles webhook arriving before server action persists stripeRefundId without duplicate rows or P2002', async () => {
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_1', price: 2000 });
        db.seedRefund({
            id: 'ref_1',
            orderId: 'order_1',
            stripeRefundId: null,
            status: 'PENDING',
            type: 'WITHDRAWAL',
            serverAction: 'SUSPEND',
            amount: 2000,
        });

        const { deps, undoCalls, withdrawalEmails, refundEmails, logs } = createTestDeps(db);

        // Webhook arrives BEFORE requestUserWithdrawal/adminRefund calls attachStripeRefundId
        await handleRefundUpdated(
            makeStripeRefund({
                id: 're_race_1',
                status: 'succeeded',
                amount: 2000,
                metadata: { order_id: 'order_1', refund_record_id: 'ref_1' },
            }),
            deps,
        );

        expect(db.refunds.size).toBe(1);
        const refundRow = db.refunds.get('ref_1');
        expect(refundRow?.stripeRefundId).toBe('re_race_1');
        expect(refundRow?.status).toBe('SUCCEEDED');

        const orderRow = db.orders.get('order_1');
        expect(orderRow?.refundStatus).toBe('FULL');
        expect(orderRow?.status).toBe('REFUNDED');

        expect(undoCalls).toEqual([{ orderId: 'order_1', serverAction: 'SUSPEND' }]);
        expect(withdrawalEmails).toHaveLength(1);
        expect(refundEmails).toHaveLength(0);
        expect(logs.filter((l) => l.level === 'error')).toHaveLength(0);

        // Now the server action resumes after stripe.refunds.create() resolves
        const attachResult = await attachStripeRefundId('ref_1', 're_race_1', db);
        expect(attachResult).toEqual({ attached: false });

        const orderState = await syncOrderRefundStatus('order_1', db);
        expect(orderState).toEqual({
            orderRefundStatus: 'FULL',
            orderStatus: 'REFUNDED',
            totalSucceeded: 2000,
            totalPending: 0,
        });
        expect(db.refunds.size).toBe(1);
    });

    it('attachStripeRefundId handles null, idempotent match, mismatch, and P2002 from another row', async () => {
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_1', price: 2000 });
        db.seedRefund({ id: 'ref_1', orderId: 'order_1', stripeRefundId: null });
        db.seedRefund({ id: 'ref_other', orderId: 'order_1', stripeRefundId: 're_taken' });

        expect(await attachStripeRefundId('ref_1', 're_1', db)).toEqual({ attached: true });
        expect(db.refunds.get('ref_1')?.stripeRefundId).toBe('re_1');

        // Same stripeRefundId already present -> succeeds cleanly
        expect(await attachStripeRefundId('ref_1', 're_1', db)).toEqual({ attached: false });

        // Different stripeRefundId on the same row -> throws
        await expect(attachStripeRefundId('ref_1', 're_different', db)).rejects.toThrow(
            /Failed to attach stripeRefundId/,
        );

        // Null row trying to claim stripeRefundId already owned by another row -> P2002 -> throws
        db.seedRefund({ id: 'ref_2', orderId: 'order_1', stripeRefundId: null });
        await expect(attachStripeRefundId('ref_2', 're_taken', db)).rejects.toThrow(
            /Failed to attach stripeRefundId/,
        );
    });

    it('rejects metadata.refund_record_id when order_id, amount, payment_intent, or existing stripeRefundId mismatches', async () => {
        const cases: Array<{
            name: string;
            refundOverrides: Partial<Stripe.Refund>;
            seedOverrides?: Partial<StoredRefund>;
        }> = [
            {
                name: 'order_id mismatch',
                refundOverrides: {
                    id: 're_bad_order',
                    payment_intent: 'pi_unmatched',
                    charge: 'ch_unmatched',
                    metadata: { order_id: 'order_wrong', refund_record_id: 'ref_1' },
                },
            },
            {
                name: 'amount mismatch',
                refundOverrides: {
                    id: 're_bad_amount',
                    amount: 1500,
                    payment_intent: 'pi_unmatched',
                    charge: 'ch_unmatched',
                    metadata: { order_id: 'order_1', refund_record_id: 'ref_1' },
                },
            },
            {
                name: 'payment_intent mismatch',
                refundOverrides: {
                    id: 're_bad_pi',
                    payment_intent: 'pi_other',
                    charge: 'ch_unmatched',
                    metadata: { order_id: 'order_1', refund_record_id: 'ref_1' },
                },
            },
            {
                name: 'candidate already has different stripeRefundId',
                seedOverrides: { stripeRefundId: 're_existing_other' },
                refundOverrides: {
                    id: 're_new_attempt',
                    payment_intent: 'pi_unmatched',
                    charge: 'ch_unmatched',
                    metadata: { order_id: 'order_1', refund_record_id: 'ref_1' },
                },
            },
        ];

        for (const testCase of cases) {
            const db = new InMemoryRefundDb();
            db.seedOrder({ id: 'order_1', price: 2000, stripePaymentIntent: 'pi_default_1' });
            db.seedRefund({
                id: 'ref_1',
                orderId: 'order_1',
                amount: 2000,
                stripeRefundId: null,
                status: 'PENDING',
                ...testCase.seedOverrides,
            });
            const { deps, undoCalls, withdrawalEmails } = createTestDeps(db);

            await handleRefundUpdated(makeStripeRefund(testCase.refundOverrides), deps);

            const expectedStripeId = testCase.seedOverrides?.stripeRefundId ?? null;
            expect(db.refunds.get('ref_1')?.stripeRefundId).toBe(expectedStripeId);
            expect(db.refunds.get('ref_1')?.status).toBe('PENDING');
            expect(undoCalls).toHaveLength(0);
            expect(withdrawalEmails).toHaveLength(0);
        }
    });

    it('fires undoRefundedOrder and email at most once under concurrent refund.created and refund.updated', async () => {
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_1', price: 2000 });
        db.seedRefund({
            id: 'ref_1',
            orderId: 'order_1',
            stripeRefundId: null,
            status: 'PENDING',
            type: 'REFUND',
            serverAction: 'SHORTEN',
            amount: 2000,
        });

        const { deps, undoCalls, refundEmails, withdrawalEmails, logs } = createTestDeps(db);

        const createdEvent = makeStripeRefund({
            id: 're_concurrent_1',
            status: 'succeeded',
            receipt_number: null,
            amount: 2000,
            metadata: { order_id: 'order_1', refund_record_id: 'ref_1' },
        });
        const updatedEvent = makeStripeRefund({
            id: 're_concurrent_1',
            status: 'succeeded',
            receipt_number: '1234-5678',
            amount: 2000,
            metadata: { order_id: 'order_1', refund_record_id: 'ref_1' },
        });

        await Promise.all([
            handleRefundUpdated(createdEvent, deps),
            handleRefundUpdated(updatedEvent, deps),
        ]);

        expect(db.refunds.size).toBe(1);
        expect(db.refunds.get('ref_1')?.status).toBe('SUCCEEDED');
        expect(db.refunds.get('ref_1')?.receiptNumber).toBe('1234-5678');
        expect(db.orders.get('order_1')?.refundStatus).toBe('FULL');
        expect(db.orders.get('order_1')?.status).toBe('REFUNDED');
        expect(undoCalls).toEqual([{ orderId: 'order_1', serverAction: 'SHORTEN' }]);
        expect(refundEmails).toHaveLength(1);
        expect(withdrawalEmails).toHaveLength(0);
        expect(logs.filter((l) => l.level === 'error')).toHaveLength(0);
    });

    it('ignores out-of-order pending webhook after succeeded and keeps retries idempotent', async () => {
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_1', price: 2000 });
        db.seedRefund({
            id: 'ref_1',
            orderId: 'order_1',
            stripeRefundId: 're_ooo_1',
            status: 'PENDING',
            type: 'WITHDRAWAL',
            serverAction: 'SUSPEND',
            amount: 2000,
        });

        const { deps, undoCalls, withdrawalEmails } = createTestDeps(db);

        await handleRefundUpdated(
            makeStripeRefund({ id: 're_ooo_1', status: 'succeeded', amount: 2000 }),
            deps,
        );
        // Out-of-order pending delivery
        await handleRefundUpdated(
            makeStripeRefund({ id: 're_ooo_1', status: 'pending', amount: 2000 }),
            deps,
        );
        // Duplicate succeeded retry
        await handleRefundUpdated(
            makeStripeRefund({ id: 're_ooo_1', status: 'succeeded', amount: 2000 }),
            deps,
        );

        expect(db.refunds.get('ref_1')?.status).toBe('SUCCEEDED');
        expect(db.orders.get('order_1')?.refundStatus).toBe('FULL');
        expect(db.orders.get('order_1')?.status).toBe('REFUNDED');
        expect(undoCalls).toHaveLength(1);
        expect(withdrawalEmails).toHaveLength(1);
    });

    it('handles concurrent reconcileExternalRefund P2002 cleanly without duplicate rows or errors', async () => {
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_ext', price: 2000, stripePaymentIntent: 'pi_ext_1' });
        const { deps, logs, undoCalls, refundEmails } = createTestDeps(db);

        const extA = makeStripeRefund({
            id: 're_ext_1',
            status: 'succeeded',
            amount: 2000,
            payment_intent: 'pi_ext_1',
        });
        const extB = makeStripeRefund({
            id: 're_ext_1',
            status: 'succeeded',
            amount: 2000,
            payment_intent: 'pi_ext_1',
        });

        await Promise.all([handleRefundUpdated(extA, deps), handleRefundUpdated(extB, deps)]);

        expect(db.refunds.size).toBe(1);
        const created = [...db.refunds.values()][0];
        expect(created?.stripeRefundId).toBe('re_ext_1');
        expect(created?.type).toBe('REFUND');
        expect(created?.serverAction).toBe('NONE');
        expect(created?.status).toBe('SUCCEEDED');
        expect(db.orders.get('order_ext')?.refundStatus).toBe('FULL');
        expect(db.orders.get('order_ext')?.status).toBe('REFUNDED');
        expect(undoCalls).toHaveLength(0);
        expect(refundEmails).toHaveLength(0);
        expect(logs.filter((l) => l.level === 'error')).toHaveLength(0);
    });

    it('recovers when external pending create wins P2002 race against concurrent succeeded webhook', async () => {
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_ext_2', price: 2000, stripePaymentIntent: 'pi_ext_2' });
        const { deps, logs } = createTestDeps(db);

        let releaseSecondCreate!: () => void;
        const waitForFirstCreate = new Promise<void>((resolve) => {
            releaseSecondCreate = resolve;
        });
        let createCallCount = 0;
        db.beforeRefundCreate = async () => {
            createCallCount += 1;
            if (createCallCount === 2) {
                await waitForFirstCreate;
            }
        };

        const pendingWebhook = handleRefundUpdated(
            makeStripeRefund({
                id: 're_ext_race',
                status: 'pending',
                amount: 2000,
                payment_intent: 'pi_ext_2',
            }),
            deps,
        ).then(() => {
            releaseSecondCreate();
        });

        const succeededWebhook = handleRefundUpdated(
            makeStripeRefund({
                id: 're_ext_race',
                status: 'succeeded',
                amount: 2000,
                payment_intent: 'pi_ext_2',
            }),
            deps,
        );

        await Promise.all([pendingWebhook, succeededWebhook]);

        expect(db.refunds.size).toBe(1);
        const created = [...db.refunds.values()][0];
        expect(created?.status).toBe('SUCCEEDED');
        expect(db.orders.get('order_ext_2')?.refundStatus).toBe('FULL');
        expect(db.orders.get('order_ext_2')?.status).toBe('REFUNDED');
        expect(logs.filter((l) => l.level === 'error')).toHaveLength(0);
    });

    it('computes and syncs order refund states cleanly and preserves FAILED webhook state', async () => {
        expect(computeOrderRefundState(2000, [{ amount: 2000, status: 'SUCCEEDED' }])).toEqual({
            orderRefundStatus: 'FULL',
            orderStatus: 'REFUNDED',
            totalSucceeded: 2000,
            totalPending: 0,
        });

        expect(computeOrderRefundState(2000, [{ amount: 2000, status: 'PENDING' }])).toEqual({
            orderRefundStatus: 'PARTIAL',
            orderStatus: 'PARTIALLY_REFUNDED',
            totalSucceeded: 0,
            totalPending: 2000,
        });

        expect(computeOrderRefundState(2000, [{ amount: 500, status: 'SUCCEEDED' }])).toEqual({
            orderRefundStatus: 'PARTIAL',
            orderStatus: 'PARTIALLY_REFUNDED',
            totalSucceeded: 500,
            totalPending: 0,
        });

        expect(
            computeOrderRefundState(2000, [
                { amount: 2000, status: 'FAILED' },
                { amount: 500, status: 'CANCELED' },
            ]),
        ).toEqual({
            orderRefundStatus: 'NONE',
            orderStatus: 'PAID',
            totalSucceeded: 0,
            totalPending: 0,
        });

        expect(computeOrderRefundState(0, [{ amount: 0, status: 'SUCCEEDED' }])).toEqual({
            orderRefundStatus: 'NONE',
            orderStatus: 'PAID',
            totalSucceeded: 0,
            totalPending: 0,
        });

        // If webhook marks a refund FAILED before the server action calls syncOrderRefundStatus,
        // syncOrderRefundStatus leaves the order in NONE / PAID instead of clobbering it.
        const db = new InMemoryRefundDb();
        db.seedOrder({ id: 'order_fail', price: 2000 });
        db.seedRefund({
            id: 'ref_fail',
            orderId: 'order_fail',
            stripeRefundId: null,
            status: 'PENDING',
            amount: 2000,
        });
        const { deps, logs } = createTestDeps(db);

        await handleRefundUpdated(
            makeStripeRefund({
                id: 're_fail_1',
                status: 'failed',
                amount: 2000,
                failure_reason: 'expired_or_canceled_card',
                metadata: { order_id: 'order_fail', refund_record_id: 'ref_fail' },
            }),
            deps,
        );

        await attachStripeRefundId('ref_fail', 're_fail_1', db);
        const stateAfterAction = await syncOrderRefundStatus('order_fail', db);

        expect(stateAfterAction).toEqual({
            orderRefundStatus: 'NONE',
            orderStatus: 'PAID',
            totalSucceeded: 0,
            totalPending: 0,
        });
        expect(db.orders.get('order_fail')?.refundStatus).toBe('NONE');
        expect(db.orders.get('order_fail')?.status).toBe('PAID');
        expect(logs.filter((l) => l.level === 'error')).toHaveLength(1);
    });
});

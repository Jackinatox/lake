import { describe, expect, it } from 'bun:test';
import Stripe from 'stripe';
import { STALE_CHANGE_MS } from '@/lib/upgrade/staleChange';
import { checkRefundReservation, isStripeRejection, submitStripeRefund } from './submitRefund';

const { errors } = Stripe;
const raw = (statusCode: number) => ({ message: 'x', type: 'api_error' as const, statusCode });
const rejected = new errors.StripeInvalidRequestError({ ...raw(400) } as never);
const timeout = new errors.StripeConnectionError({ message: 'timeout' } as never);

describe('checkRefundReservation', () => {
    const now = new Date('2026-12-31T12:00:00Z');
    type Row = Parameters<typeof checkRefundReservation>[3][number];
    const row = (overrides: Partial<Row> = {}): Row => ({
        amount: 500,
        status: 'PENDING',
        type: 'REFUND',
        serverAction: 'NONE',
        stripeRefundId: null,
        createdAt: now,
        ...overrides,
    });
    const goodwill = (amountCents: number) => ({
        amountCents,
        type: 'REFUND' as const,
        serverAction: 'NONE' as const,
    });
    const suspend = { ...goodwill(500), serverAction: 'SUSPEND' as const };

    it('refuses a duplicate confirmed before the first refund was created', () => {
        expect(checkRefundReservation(2000, goodwill(500), 0, [row()], now)).toEqual({
            ok: false,
            reason: 'REFUNDS_CHANGED',
        });
    });

    it('allows a deliberate second refund up to the remaining balance', () => {
        expect(checkRefundReservation(2000, goodwill(1500), 500, [row()], now)).toEqual({
            ok: true,
        });
        expect(checkRefundReservation(2000, goodwill(1501), 500, [row()], now)).toEqual({
            ok: false,
            reason: 'EXCEEDS_BALANCE',
            remainingCents: 1500,
        });
    });

    it('ignores failed and canceled refunds', () => {
        const refunds = [row({ status: 'FAILED' }), row({ status: 'CANCELED' })];
        expect(checkRefundReservation(2000, goodwill(2000), 0, refunds, now)).toEqual({ ok: true });
    });

    it('refuses a second server-ending refund while one is in flight', () => {
        const shorten = row({ serverAction: 'SHORTEN' });
        const old = new Date(now.getTime() - STALE_CHANGE_MS);
        const check = (r: Row, requested: typeof suspend | ReturnType<typeof goodwill> = suspend) =>
            checkRefundReservation(2000, requested, 500, [r], now);
        const refused = { ok: false, reason: 'SERVER_ACTION_PENDING' } as const;

        expect(check(shorten)).toEqual(refused);
        expect(check({ ...shorten, stripeRefundId: 're_1', createdAt: old })).toEqual(refused);
        // Never reached Stripe, a refund without a server action, or nothing server-ending pending
        expect(check({ ...shorten, createdAt: old })).toEqual({ ok: true });
        expect(check(shorten, goodwill(500))).toEqual({ ok: true });
        expect(check(row())).toEqual({ ok: true });
    });
});

describe('isStripeRejection', () => {
    it('accepts only errors after which no refund can exist', () => {
        expect(isStripeRejection(rejected)).toBe(true);
        expect(isStripeRejection(timeout)).toBe(false);
        expect(isStripeRejection(new errors.StripeAPIError(raw(500) as never))).toBe(false);
        expect(isStripeRejection(new errors.StripeRateLimitError(raw(429) as never))).toBe(false);
        expect(
            isStripeRejection(new errors.StripeInvalidRequestError({ ...raw(409) } as never)),
        ).toBe(false);
        expect(isStripeRejection(new Error('db down'))).toBe(false);
    });
});

describe('submitStripeRefund', () => {
    const submit = async (error: Error, release: () => Promise<void>) =>
        submitStripeRefund(
            { refunds: { create: () => Promise.reject(error) } },
            { id: 'refund_1', orderId: 'order_1' },
            { amount: 500 },
            'key',
            release,
        );

    it('releases the record when Stripe rejects the refund, and rethrows', async () => {
        let released = 0;
        const release = async () => void released++;
        await expect(submit(rejected, release)).rejects.toBe(rejected);

        expect(released).toBe(1);
    });

    it('keeps the record pending when the outcome is unknown', async () => {
        let released = 0;
        await submit(timeout, async () => void released++).catch(() => {});
        expect(released).toBe(0);
    });
});

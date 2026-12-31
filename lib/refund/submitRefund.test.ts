import { describe, expect, it } from 'bun:test';
import Stripe from 'stripe';
import { STALE_CHANGE_MS } from '@/lib/upgrade/staleChange';
import { checkRefundReservation, isStripeRejection, submitStripeRefund } from './submitRefund';

const now = new Date('2026-12-31T12:00:00Z');
const row = (overrides: Partial<Parameters<typeof checkRefundReservation>[2][number]> = {}) => ({
    amount: 500,
    status: 'PENDING' as const,
    stripeRefundId: null,
    createdAt: now,
    ...overrides,
});

const { errors } = Stripe;
const raw = (statusCode: number) => ({ message: 'x', type: 'api_error' as const, statusCode });
const rejected = new errors.StripeInvalidRequestError({ ...raw(400) } as never);
const timeout = new errors.StripeConnectionError({ message: 'timeout' } as never);

describe('checkRefundReservation', () => {
    it('refuses a second refund while the first is being submitted', () => {
        expect(checkRefundReservation(2000, 500, [row()], now)).toEqual({
            ok: false,
            reason: 'IN_FLIGHT',
        });
    });

    it('allows a deliberate second refund once the first reached Stripe', () => {
        const refunds = [row({ stripeRefundId: 're_1' })];
        expect(checkRefundReservation(2000, 1500, refunds, now)).toEqual({ ok: true });
    });

    it('stops blocking after the stale limit, but still counts the amount', () => {
        const refunds = [row({ createdAt: new Date(now.getTime() - STALE_CHANGE_MS) })];
        expect(checkRefundReservation(2000, 1500, refunds, now)).toEqual({ ok: true });
        expect(checkRefundReservation(2000, 1501, refunds, now)).toEqual({
            ok: false,
            reason: 'EXCEEDS_BALANCE',
            remainingCents: 1500,
        });
    });

    it('ignores failed and canceled refunds', () => {
        const refunds = [row({ status: 'FAILED' }), row({ status: 'CANCELED' })];
        expect(checkRefundReservation(2000, 2000, refunds, now)).toEqual({ ok: true });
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

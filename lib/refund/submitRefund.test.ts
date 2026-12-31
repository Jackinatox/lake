import { describe, expect, it } from 'bun:test';
import Stripe from 'stripe';
import { checkRefundReservation, isStripeRejection, submitStripeRefund } from './submitRefund';

const { errors } = Stripe;
const raw = (statusCode: number) => ({ message: 'x', type: 'api_error' as const, statusCode });
const rejected = new errors.StripeInvalidRequestError({ ...raw(400) } as never);
const timeout = new errors.StripeConnectionError({ message: 'timeout' } as never);

describe('checkRefundReservation', () => {
    const pending = { amount: 500, status: 'PENDING' as const };

    it('refuses a duplicate confirmed before the first refund was created', () => {
        expect(checkRefundReservation(2000, 500, 0, [pending])).toEqual({
            ok: false,
            reason: 'REFUNDS_CHANGED',
        });
    });

    it('allows a deliberate second refund up to the remaining balance', () => {
        expect(checkRefundReservation(2000, 1500, 500, [pending])).toEqual({ ok: true });
        expect(checkRefundReservation(2000, 1501, 500, [pending])).toEqual({
            ok: false,
            reason: 'EXCEEDS_BALANCE',
            remainingCents: 1500,
        });
    });

    it('ignores failed and canceled refunds', () => {
        const refunds = [
            { amount: 500, status: 'FAILED' as const },
            { amount: 500, status: 'CANCELED' as const },
        ];
        expect(checkRefundReservation(2000, 2000, 0, refunds)).toEqual({ ok: true });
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

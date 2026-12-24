import { describe, expect, test } from 'bun:test';
import Stripe from 'stripe';
import type {
    RefundServerAction,
    RefundStripeStatus,
    RefundType,
} from '@/app/client/generated/enums';
import {
    REFUND_IN_FLIGHT_LEASE_MS,
    calculateRemainingRefundableCents,
    calculateWithdrawalEligibility,
    computeOrderRefundStatusFromActiveRefunds,
    isBlockingWithdrawalRefund,
    isPastStaleReconcileWindow,
    isRefundInFlight,
    isUnsubmittedPendingRefund,
    isWithinStripeIdempotencyWindow,
} from '@/lib/refund/refundLogic';
import {
    type StripeRefundClient,
    buildAdminRefundIdempotencyKey,
    buildAdminRefundStripeParams,
    buildUserWithdrawalIdempotencyKey,
    buildUserWithdrawalStripeParams,
    executeStripeRefundWithRecovery,
    findMatchingStripeRefund,
    getStripeRefundErrorMessage,
    isDefiniteStripeRejection,
    isPrismaUniqueConstraintError,
    isStripeLockTimeoutError,
    mapStripeRefundStatusForAttachment,
} from '@/lib/refund/stripeRefundExecution';

function makeOrder(
    overrides?: Partial<{
        id: string;
        price: number;
        createdAt: Date;
        expiresAt: Date;
        status: 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'PENDING';
        type: 'CONFIGURED' | 'UPGRADE' | 'RENEW' | 'FREE_SERVER';
        refundStatus: 'NONE' | 'PARTIAL' | 'FULL';
        stripePaymentIntent: string | null;
        stripeChargeId: string | null;
    }>,
) {
    const createdAt = overrides?.createdAt ?? new Date('2026-11-20T12:00:00.000Z');
    const expiresAt =
        overrides?.expiresAt ?? new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000);
    return {
        id: overrides?.id ?? 'ord_test_1',
        price: overrides?.price ?? 3000,
        createdAt,
        expiresAt,
        status: overrides?.status ?? 'PAID',
        type: overrides?.type ?? 'CONFIGURED',
        refundStatus: overrides?.refundStatus ?? 'NONE',
        stripePaymentIntent:
            overrides?.stripePaymentIntent !== undefined
                ? overrides.stripePaymentIntent
                : 'pi_test_1',
        stripeChargeId: overrides?.stripeChargeId ?? null,
    };
}

function makeStripeRefund(overrides?: Partial<Stripe.Refund>): Stripe.Refund {
    return {
        id: 're_test_1',
        object: 'refund',
        amount: 750,
        balance_transaction: null,
        charge: 'ch_test_1',
        created: Math.floor(Date.now() / 1000),
        currency: 'eur',
        destination_details: undefined,
        metadata: {},
        payment_intent: 'pi_test_1',
        reason: 'requested_by_customer',
        receipt_number: null,
        source_transfer_reversal: null,
        status: 'succeeded',
        transfer_reversal: null,
        ...overrides,
    };
}

describe('calculateWithdrawalEligibility', () => {
    test('calculates pro-rata withdrawal and ignores FAILED/CANCELED attempts', () => {
        const createdAt = new Date('2026-11-01T00:00:00.000Z');
        const expiresAt = new Date('2026-11-08T00:00:00.000Z'); // 7 days
        const now = new Date('2026-11-06T06:00:00.000Z'); // 5 full days used -> 2/7 unused = 25%? wait floor(3000 * 2/7)
        const order = makeOrder({ price: 2800, createdAt, expiresAt });

        // 2800 * (2/7) = 800 cents
        const resWithFailed = calculateWithdrawalEligibility(
            order,
            [
                { amount: 800, status: 'FAILED', isAutomatic: true },
                { amount: 800, status: 'CANCELED', isAutomatic: true },
            ],
            now,
        );
        expect(resWithFailed.eligible).toBe(true);
        expect(resWithFailed.refundableAmountCents).toBe(800);
        expect(resWithFailed.usedDays).toBe(5);
        expect(resWithFailed.totalDays).toBe(7);
    });

    test('blocks when an active PENDING or SUCCEEDED automatic withdrawal exists', () => {
        const order = makeOrder();
        const now = new Date(order.createdAt.getTime() + 1000);

        const pendingRes = calculateWithdrawalEligibility(
            order,
            [{ amount: 3000, status: 'PENDING', isAutomatic: true }],
            now,
        );
        expect(pendingRes.eligible).toBe(false);
        expect(pendingRes.reason).toContain('already exercised');

        const succeededRes = calculateWithdrawalEligibility(
            order,
            [{ amount: 3000, status: 'SUCCEEDED', isAutomatic: true }],
            now,
        );
        expect(succeededRes.eligible).toBe(false);
    });

    test('subtracts prior active manual/admin refunds from remaining balance', () => {
        const createdAt = new Date('2026-11-01T00:00:00.000Z');
        const expiresAt = new Date('2026-11-11T00:00:00.000Z'); // 10 days
        const now = new Date('2026-11-02T00:00:00.000Z'); // 1 day used -> 9/10 unused = 2700 cents
        const order = makeOrder({
            price: 3000,
            createdAt,
            expiresAt,
            status: 'PARTIALLY_REFUNDED',
        });

        const res = calculateWithdrawalEligibility(
            order,
            [{ amount: 1000, status: 'SUCCEEDED', isAutomatic: false }],
            now,
        );
        expect(res.eligible).toBe(true);
        // Pro-rata = 2700, remaining balance = 2000 -> capped at 2000
        expect(res.refundableAmountCents).toBe(2000);
    });

    test('rejects expired >14d, free server, and fully refunded orders', () => {
        const order = makeOrder();
        const after15Days = new Date(order.createdAt.getTime() + 15 * 24 * 60 * 60 * 1000);
        expect(calculateWithdrawalEligibility(order, [], after15Days).eligible).toBe(false);

        const freeOrder = makeOrder({ type: 'FREE_SERVER' });
        expect(
            calculateWithdrawalEligibility(
                freeOrder,
                [],
                new Date(freeOrder.createdAt.getTime() + 1000),
            ).eligible,
        ).toBe(false);

        const fullOrder = makeOrder({ refundStatus: 'FULL', status: 'REFUNDED' });
        expect(
            calculateWithdrawalEligibility(
                fullOrder,
                [],
                new Date(fullOrder.createdAt.getTime() + 1000),
            ).eligible,
        ).toBe(false);
    });
});

describe('lease and blocking helpers', () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const future = new Date(now.getTime() + 60_000);
    const past = new Date(now.getTime() - 1_000);

    test('isUnsubmittedPendingRefund and isRefundInFlight handle lease states', () => {
        expect(isUnsubmittedPendingRefund({ status: 'PENDING', stripeRefundId: null })).toBe(true);
        expect(isUnsubmittedPendingRefund({ status: 'PENDING', stripeRefundId: 're_1' })).toBe(
            false,
        );
        expect(isUnsubmittedPendingRefund({ status: 'FAILED', stripeRefundId: null })).toBe(false);

        expect(
            isRefundInFlight(
                { status: 'PENDING', stripeRefundId: null, inFlightUntil: future },
                now,
            ),
        ).toBe(true);
        expect(
            isRefundInFlight({ status: 'PENDING', stripeRefundId: null, inFlightUntil: past }, now),
        ).toBe(false);
        expect(
            isRefundInFlight({ status: 'PENDING', stripeRefundId: null, inFlightUntil: null }, now),
        ).toBe(false);
        expect(
            isRefundInFlight(
                { status: 'PENDING', stripeRefundId: 're_1', inFlightUntil: future },
                now,
            ),
        ).toBe(false);
    });

    test('isBlockingWithdrawalRefund handles SUCCEEDED, submitted PENDING, released PENDING, and legacy undefined', () => {
        expect(
            isBlockingWithdrawalRefund({ status: 'SUCCEEDED', stripeRefundId: 're_1' }, now),
        ).toBe(true);
        expect(isBlockingWithdrawalRefund({ status: 'PENDING', stripeRefundId: 're_1' }, now)).toBe(
            true,
        );
        // Active in-flight unsubmitted row blocks concurrent attempt
        expect(
            isBlockingWithdrawalRefund(
                { status: 'PENDING', stripeRefundId: null, inFlightUntil: future },
                now,
            ),
        ).toBe(true);
        // Released or expired unsubmitted row must NOT permanently lock out user
        expect(
            isBlockingWithdrawalRefund(
                { status: 'PENDING', stripeRefundId: null, inFlightUntil: null },
                now,
            ),
        ).toBe(false);
        expect(
            isBlockingWithdrawalRefund(
                { status: 'PENDING', stripeRefundId: null, inFlightUntil: past },
                now,
            ),
        ).toBe(false);
        // FAILED / CANCELED never block
        expect(isBlockingWithdrawalRefund({ status: 'FAILED', stripeRefundId: null }, now)).toBe(
            false,
        );
        expect(isBlockingWithdrawalRefund({ status: 'CANCELED', stripeRefundId: null }, now)).toBe(
            false,
        );
        // Backwards compatibility when stripeRefundId was not selected (`undefined`)
        expect(isBlockingWithdrawalRefund({ status: 'PENDING' }, now)).toBe(true);
    });

    test('window helpers classify 2m stale and 23h idempotency boundaries', () => {
        const createdAt = new Date('2026-12-01T12:00:00.000Z');
        expect(isPastStaleReconcileWindow(createdAt, new Date(createdAt.getTime() + 119_999))).toBe(
            false,
        );
        expect(isPastStaleReconcileWindow(createdAt, new Date(createdAt.getTime() + 120_000))).toBe(
            true,
        );
        expect(
            isWithinStripeIdempotencyWindow(
                createdAt,
                new Date(createdAt.getTime() + 22 * 60 * 60 * 1000),
            ),
        ).toBe(true);
        expect(
            isWithinStripeIdempotencyWindow(
                createdAt,
                new Date(createdAt.getTime() + 23 * 60 * 60 * 1000),
            ),
        ).toBe(false);
    });

    test('computeOrderRefundStatusFromActiveRefunds and calculateRemainingRefundableCents use fresh active totals', () => {
        expect(
            computeOrderRefundStatusFromActiveRefunds(3000, [
                { amount: 3000, status: 'FAILED' },
                { amount: 1000, status: 'CANCELED' },
            ]),
        ).toEqual({
            totalActiveCents: 0,
            isFullRefund: false,
            refundStatus: 'NONE',
            orderStatus: 'PAID',
        });

        expect(
            computeOrderRefundStatusFromActiveRefunds(3000, [
                { amount: 750, status: 'SUCCEEDED' },
                { amount: 500, status: 'PENDING' },
                { amount: 1000, status: 'FAILED' },
            ]),
        ).toEqual({
            totalActiveCents: 1250,
            isFullRefund: false,
            refundStatus: 'PARTIAL',
            orderStatus: 'PARTIALLY_REFUNDED',
        });

        expect(
            computeOrderRefundStatusFromActiveRefunds(3000, [
                { amount: 2000, status: 'SUCCEEDED' },
                { amount: 1000, status: 'PENDING' },
            ]),
        ).toEqual({
            totalActiveCents: 3000,
            isFullRefund: true,
            refundStatus: 'FULL',
            orderStatus: 'REFUNDED',
        });

        // Simulates stale snapshot vs fresh DB re-read: if pre-Stripe had 2000 active and
        // a 1000 refund had actually transitioned to FAILED before finalization, remaining/total
        // reflects fresh DB state (1000) rather than stale 2000 + 1000 = FULL.
        const fresh = computeOrderRefundStatusFromActiveRefunds(3000, [
            { amount: 2000, status: 'FAILED' },
            { amount: 1000, status: 'PENDING' },
        ]);
        expect(fresh.refundStatus).toBe('PARTIAL');
        expect(fresh.orderStatus).toBe('PARTIALLY_REFUNDED');

        expect(
            calculateRemainingRefundableCents(3000, [
                { amount: 1200, status: 'SUCCEEDED' },
                { amount: 300, status: 'PENDING' },
                { amount: 9999, status: 'FAILED' },
            ]),
        ).toEqual({
            priceCents: 3000,
            alreadyRefundedCents: 1500,
            remainingBalanceCents: 1500,
        });
    });
});

describe('Stripe error classification and parameter builders', () => {
    test('isDefiniteStripeRejection distinguishes definite rejections from ambiguous failures', () => {
        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeInvalidRequestError({
                    type: 'invalid_request_error',
                    code: 'charge_already_refunded',
                    statusCode: 400,
                    message: 'Already refunded',
                }),
            ),
        ).toBe(true);

        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeRateLimitError({
                    type: 'rate_limit_error',
                    statusCode: 429,
                    message: 'Rate limit',
                }),
            ),
        ).toBe(true);

        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeCardError({
                    type: 'card_error',
                    statusCode: 402,
                    message: 'Card error',
                }),
            ),
        ).toBe(true);

        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeAuthenticationError({
                    type: 'authentication_error',
                    statusCode: 401,
                    message: 'Auth error',
                }),
            ),
        ).toBe(true);

        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripePermissionError({
                    type: 'invalid_request_error',
                    statusCode: 403,
                    message: 'Forbidden',
                }),
            ),
        ).toBe(true);

        // Ambiguous failures must return false
        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeConnectionError({
                    type: 'api_error',
                    message: 'Request timed out',
                }),
            ),
        ).toBe(false);

        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeAPIError({
                    type: 'api_error',
                    statusCode: 503,
                    message: 'Service unavailable',
                }),
            ),
        ).toBe(false);

        expect(
            isDefiniteStripeRejection(
                new Stripe.errors.StripeIdempotencyError({
                    type: 'idempotency_error',
                    statusCode: 400,
                    message: 'Idempotency mismatch',
                }),
            ),
        ).toBe(false);

        const http409 = new Stripe.errors.StripeInvalidRequestError({
            type: 'invalid_request_error',
            statusCode: 409,
            message: 'Concurrent lock timeout',
        });
        expect(isDefiniteStripeRejection(http409)).toBe(false);
        expect(isStripeLockTimeoutError(http409)).toBe(true);

        const unknownErrCtor = (
            Stripe.errors as unknown as {
                StripeUnknownError: new (raw: { message: string }) => Error;
            }
        ).StripeUnknownError;
        expect(isDefiniteStripeRejection(new unknownErrCtor({ message: 'unknown' }))).toBe(false);
        expect(isDefiniteStripeRejection(new Error('network ECONNRESET'))).toBe(false);
    });

    test('isPrismaUniqueConstraintError, getStripeRefundErrorMessage, and mapStripeRefundStatusForAttachment', () => {
        expect(isPrismaUniqueConstraintError({ code: 'P2002' })).toBe(true);
        expect(isPrismaUniqueConstraintError({ code: 'P2025' })).toBe(false);
        expect(isPrismaUniqueConstraintError(null)).toBe(false);

        expect(
            getStripeRefundErrorMessage(
                new Stripe.errors.StripeInvalidRequestError({
                    type: 'invalid_request_error',
                    code: 'charge_already_refunded',
                    message: 'x',
                }),
                'fallback',
            ),
        ).toBe('This charge has already been fully refunded');

        expect(
            getStripeRefundErrorMessage(
                new Stripe.errors.StripeInvalidRequestError({
                    type: 'invalid_request_error',
                    code: 'amount_too_large',
                    message: 'x',
                }),
                'fallback',
            ),
        ).toBe('Refund amount exceeds the original charge');

        expect(getStripeRefundErrorMessage(new Error('boom'), 'fallback')).toBe('fallback');

        expect(mapStripeRefundStatusForAttachment('pending')).toBeNull();
        expect(mapStripeRefundStatusForAttachment('succeeded')).toBeNull();
        expect(mapStripeRefundStatusForAttachment('failed')).toBe('FAILED');
        expect(mapStripeRefundStatusForAttachment('canceled')).toBe('CANCELED');
    });

    test('builds identical Stripe params and idempotency keys across payment_intent and charge fallback', () => {
        const orderPi = makeOrder({
            id: 'ord_1',
            stripePaymentIntent: 'pi_1',
            stripeChargeId: 'ch_1',
        });
        const orderChargeOnly = makeOrder({
            id: 'ord_2',
            stripePaymentIntent: null,
            stripeChargeId: 'ch_2',
        });

        expect(buildUserWithdrawalIdempotencyKey('ord_1', 'ref_1')).toBe('refund-ord_1-ref_1');
        expect(buildAdminRefundIdempotencyKey('ord_1', 'ref_1')).toBe('admin-refund-ord_1-ref_1');

        const userParamsPi = buildUserWithdrawalStripeParams(
            orderPi,
            { id: 'ref_1', amount: 750 },
            'usr_1',
        );
        expect(userParamsPi).toEqual({
            amount: 750,
            reason: 'requested_by_customer',
            payment_intent: 'pi_1',
            metadata: {
                order_id: 'ord_1',
                refund_record_id: 'ref_1',
                user_id: 'usr_1',
            },
        });

        const userParamsCharge = buildUserWithdrawalStripeParams(
            orderChargeOnly,
            { id: 'ref_2', amount: 500 },
            'usr_1',
        );
        expect(userParamsCharge).toEqual({
            amount: 500,
            reason: 'requested_by_customer',
            charge: 'ch_2',
            metadata: {
                order_id: 'ord_2',
                refund_record_id: 'ref_2',
                user_id: 'usr_1',
            },
        });

        const adminParams = buildAdminRefundStripeParams(
            orderChargeOnly,
            {
                id: 'ref_3',
                amount: 1200,
                initiatedBy: 'adm_original',
                type: 'REFUND' as RefundType,
                serverAction: 'NONE' as RefundServerAction,
                internalNote: 'goodwill',
            },
            'adm_retry',
        );
        expect(adminParams).toEqual({
            amount: 1200,
            reason: 'requested_by_customer',
            charge: 'ch_2',
            metadata: {
                order_id: 'ord_2',
                refund_record_id: 'ref_3',
                admin_id: 'adm_original',
                refund_type: 'REFUND',
                server_action: 'NONE',
                internal_note: 'goodwill',
            },
        });
    });
});

describe('findMatchingStripeRefund', () => {
    test('paginates through Stripe refunds and matches metadata.refund_record_id', async () => {
        const seenParams: Stripe.RefundListParams[] = [];
        const stripeMock = {
            refunds: {
                list: (async (params: Stripe.RefundListParams) => {
                    seenParams.push(params);
                    if (!params.starting_after) {
                        return {
                            object: 'list' as const,
                            url: '/v1/refunds',
                            has_more: true,
                            data: [
                                makeStripeRefund({
                                    id: 're_page1_1',
                                    metadata: { refund_record_id: 'other_1' },
                                }),
                            ],
                        };
                    }
                    return {
                        object: 'list' as const,
                        url: '/v1/refunds',
                        has_more: false,
                        data: [
                            makeStripeRefund({
                                id: 're_page2_target',
                                metadata: { refund_record_id: 'ref_target' },
                            }),
                        ],
                    };
                }) as unknown as Stripe.RefundsResource['list'],
            },
        };

        const found = await findMatchingStripeRefund(
            stripeMock,
            { stripePaymentIntent: 'pi_1', stripeChargeId: null },
            'ref_target',
        );
        expect(found?.id).toBe('re_page2_target');
        expect(seenParams).toEqual([
            { limit: 100, payment_intent: 'pi_1' },
            { limit: 100, payment_intent: 'pi_1', starting_after: 're_page1_1' },
        ]);
    });

    test('returns null when absent and propagates Stripe lookup errors', async () => {
        const emptyStripe = {
            refunds: {
                list: (async () => ({
                    object: 'list' as const,
                    url: '/v1/refunds',
                    has_more: false,
                    data: [],
                })) as unknown as Stripe.RefundsResource['list'],
            },
        };
        expect(
            await findMatchingStripeRefund(
                emptyStripe,
                { stripePaymentIntent: null, stripeChargeId: 'ch_1' },
                'ref_missing',
            ),
        ).toBeNull();

        const downStripe = {
            refunds: {
                list: (async () => {
                    throw new Stripe.errors.StripeConnectionError({
                        type: 'api_error',
                        message: 'Stripe down',
                    });
                }) as unknown as Stripe.RefundsResource['list'],
            },
        };
        await expect(
            findMatchingStripeRefund(
                downStripe,
                { stripePaymentIntent: 'pi_1', stripeChargeId: null },
                'ref_1',
            ),
        ).rejects.toBeInstanceOf(Stripe.errors.StripeConnectionError);
    });
});

describe('concurrency & failure recovery state machine', () => {
    type SimRefundRow = {
        id: string;
        orderId: string;
        amount: number;
        status: RefundStripeStatus;
        type: RefundType;
        serverAction: RefundServerAction;
        isAutomatic: boolean;
        stripeRefundId: string | null;
        inFlightUntil: Date | null;
        createdAt: Date;
    };

    function createHarness(initialOrder?: Partial<ReturnType<typeof makeOrder>>) {
        const order = makeOrder(initialOrder);
        const rows: SimRefundRow[] = [];
        const stripeRefunds: Stripe.Refund[] = [];
        const seenIdempotencyKeys: string[] = [];
        let nextRefundSeq = 1;
        let nextStripeSeq = 1;
        let mutexChain = Promise.resolve();
        let stripeCreateBehavior: (
            params: Stripe.RefundCreateParams,
            options?: Stripe.RequestOptions,
        ) => Promise<Stripe.Refund> = async (params) => {
            const created = makeStripeRefund({
                id: `re_sim_${nextStripeSeq++}`,
                amount: params.amount ?? 0,
                metadata: (params.metadata as Stripe.Metadata) ?? {},
                status: 'succeeded',
            });
            stripeRefunds.push(created);
            return created;
        };

        const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
            const next = mutexChain.then(fn, fn);
            mutexChain = next.then(
                () => undefined,
                () => undefined,
            );
            return next;
        };

        const stripeClient: StripeRefundClient = {
            refunds: {
                create: (async (
                    params: Stripe.RefundCreateParams,
                    options?: Stripe.RequestOptions,
                ) => {
                    if (options?.idempotencyKey) {
                        seenIdempotencyKeys.push(options.idempotencyKey);
                    }
                    return await stripeCreateBehavior(params, options);
                }) as unknown as Stripe.RefundsResource['create'],
                list: (async () => ({
                    object: 'list' as const,
                    url: '/v1/refunds',
                    has_more: false,
                    data: [...stripeRefunds],
                })) as unknown as Stripe.RefundsResource['list'],
            },
        };

        type SimWithdrawalResult =
            | { success: true; amountCents: number; recovered?: boolean }
            | { success: false; message: string };

        type SimAdminResult = { success: boolean; message: string };

        async function runUserWithdrawal(now: Date = new Date()): Promise<SimWithdrawalResult> {
            for (let pass = 0; pass < 2; pass++) {
                const reservation = await runSerialized(async () => {
                    const leaseUntil = new Date(now.getTime() + REFUND_IN_FLIGHT_LEASE_MS);
                    const unsubmitted = rows.find(isUnsubmittedPendingRefund);
                    if (unsubmitted) {
                        if (isRefundInFlight(unsubmitted, now)) {
                            return { kind: 'rejected' as const, message: 'in_flight' };
                        }
                        unsubmitted.inFlightUntil = leaseUntil;
                        return { kind: 'reconcile' as const, refundRecord: { ...unsubmitted } };
                    }

                    const eligibility = calculateWithdrawalEligibility(order, rows, now);
                    if (!eligibility.eligible) {
                        return {
                            kind: 'rejected' as const,
                            message: eligibility.reason ?? 'not_eligible',
                        };
                    }

                    const created: SimRefundRow = {
                        id: `ref_${nextRefundSeq++}`,
                        orderId: order.id,
                        amount: eligibility.refundableAmountCents,
                        status: 'PENDING',
                        type: 'WITHDRAWAL',
                        serverAction: 'SUSPEND',
                        isAutomatic: true,
                        stripeRefundId: null,
                        inFlightUntil: leaseUntil,
                        createdAt: now,
                    };
                    rows.push(created);
                    return { kind: 'created' as const, refundRecord: { ...created } };
                });

                if (reservation.kind === 'rejected') {
                    return { success: false as const, message: reservation.message };
                }

                const rec = reservation.refundRecord;
                if (reservation.kind === 'reconcile') {
                    const found = await findMatchingStripeRefund(stripeClient, order, rec.id);
                    if (found) {
                        await runSerialized(async () => {
                            const target = rows.find((r) => r.id === rec.id)!;
                            target.stripeRefundId = found.id;
                            target.inFlightUntil = null;
                        });
                        return { success: true as const, amountCents: rec.amount, recovered: true };
                    }
                    if (!isWithinStripeIdempotencyWindow(rec.createdAt, now)) {
                        await runSerialized(async () => {
                            const target = rows.find((r) => r.id === rec.id)!;
                            target.status = 'FAILED';
                            target.inFlightUntil = null;
                        });
                        continue;
                    }
                }

                const params = buildUserWithdrawalStripeParams(order, rec, 'usr_1');
                const idempotencyKey = buildUserWithdrawalIdempotencyKey(order.id, rec.id);

                return await executeStripeRefundWithRecovery<SimWithdrawalResult>({
                    stripeClient,
                    order,
                    refundRecordId: rec.id,
                    refundParams: params,
                    idempotencyKey,
                    onSucceeded: async (sr) => {
                        await runSerialized(async () => {
                            const target = rows.find((r) => r.id === rec.id)!;
                            target.stripeRefundId = sr.id;
                            target.inFlightUntil = null;
                            const computed = computeOrderRefundStatusFromActiveRefunds(
                                order.price,
                                rows,
                            );
                            order.refundStatus = computed.refundStatus;
                            order.status = computed.orderStatus;
                        });
                        return { success: true as const, amountCents: rec.amount };
                    },
                    onDefiniteRejection: async (err) => {
                        await runSerialized(async () => {
                            const target = rows.find((r) => r.id === rec.id)!;
                            if (target.status === 'PENDING' && target.stripeRefundId === null) {
                                target.status = 'FAILED';
                                target.inFlightUntil = null;
                            }
                        });
                        return {
                            success: false as const,
                            message: getStripeRefundErrorMessage(err, 'failed'),
                        };
                    },
                    onRecoveredFromStripe: async (sr) => {
                        await runSerialized(async () => {
                            const target = rows.find((r) => r.id === rec.id)!;
                            target.stripeRefundId = sr.id;
                            target.inFlightUntil = null;
                        });
                        return { success: true as const, amountCents: rec.amount, recovered: true };
                    },
                    onAmbiguousFailure: async (err) => {
                        await runSerialized(async () => {
                            const target = rows.find((r) => r.id === rec.id)!;
                            if (target.status === 'PENDING' && target.stripeRefundId === null) {
                                target.inFlightUntil = null;
                            }
                        });
                        return {
                            success: false as const,
                            message: getStripeRefundErrorMessage(err, 'ambiguous'),
                        };
                    },
                });
            }
            return { success: false as const, message: 'exhausted' };
        }

        async function runAdminRefund(
            amountCents: number,
            now: Date = new Date(),
        ): Promise<SimAdminResult> {
            const reservation = await runSerialized(async () => {
                const leaseUntil = new Date(now.getTime() + REFUND_IN_FLIGHT_LEASE_MS);
                const unsubmitted = rows.find(isUnsubmittedPendingRefund);
                if (unsubmitted) {
                    if (isRefundInFlight(unsubmitted, now)) {
                        return { kind: 'rejected' as const, message: 'in_flight' };
                    }
                    unsubmitted.inFlightUntil = leaseUntil;
                    return { kind: 'reconcile' as const, refundRecord: { ...unsubmitted } };
                }

                const { remainingBalanceCents } = calculateRemainingRefundableCents(
                    order.price,
                    rows,
                );
                if (amountCents > remainingBalanceCents) {
                    return { kind: 'rejected' as const, message: 'exceeds_balance' };
                }

                const created: SimRefundRow = {
                    id: `ref_${nextRefundSeq++}`,
                    orderId: order.id,
                    amount: amountCents,
                    status: 'PENDING',
                    type: 'REFUND',
                    serverAction: 'NONE',
                    isAutomatic: false,
                    stripeRefundId: null,
                    inFlightUntil: leaseUntil,
                    createdAt: now,
                };
                rows.push(created);
                return { kind: 'created' as const, refundRecord: { ...created } };
            });

            if (reservation.kind === 'rejected') {
                return { success: false as const, message: reservation.message };
            }

            const rec = reservation.refundRecord;
            const params = buildAdminRefundStripeParams(
                order,
                {
                    id: rec.id,
                    amount: rec.amount,
                    initiatedBy: 'adm_1',
                    type: rec.type,
                    serverAction: rec.serverAction,
                    internalNote: null,
                },
                'adm_1',
            );
            const idempotencyKey = buildAdminRefundIdempotencyKey(order.id, rec.id);

            return await executeStripeRefundWithRecovery<SimAdminResult>({
                stripeClient,
                order,
                refundRecordId: rec.id,
                refundParams: params,
                idempotencyKey,
                onSucceeded: async (sr) => {
                    await runSerialized(async () => {
                        const target = rows.find((r) => r.id === rec.id)!;
                        target.stripeRefundId = sr.id;
                        target.inFlightUntil = null;
                    });
                    return { success: true as const, message: 'ok' };
                },
                onDefiniteRejection: async () => {
                    await runSerialized(async () => {
                        const target = rows.find((r) => r.id === rec.id)!;
                        target.status = 'FAILED';
                        target.inFlightUntil = null;
                    });
                    return { success: false as const, message: 'rejected' };
                },
                onRecoveredFromStripe: async (sr) => {
                    await runSerialized(async () => {
                        const target = rows.find((r) => r.id === rec.id)!;
                        target.stripeRefundId = sr.id;
                        target.inFlightUntil = null;
                    });
                    return { success: true as const, message: 'recovered' };
                },
                onAmbiguousFailure: async () => {
                    await runSerialized(async () => {
                        const target = rows.find((r) => r.id === rec.id)!;
                        target.inFlightUntil = null;
                    });
                    return { success: false as const, message: 'ambiguous' };
                },
            });
        }

        return {
            order,
            rows,
            stripeRefunds,
            seenIdempotencyKeys,
            setStripeCreateBehavior: (fn: typeof stripeCreateBehavior) => {
                stripeCreateBehavior = fn;
            },
            runUserWithdrawal,
            runAdminRefund,
        };
    }

    test('4 concurrent 25% withdrawal attempts produce strictly 1 Stripe refund and 3 rejections', async () => {
        const createdAt = new Date('2026-11-20T00:00:00.000Z');
        const expiresAt = new Date('2026-11-28T00:00:00.000Z'); // 8 days
        const now = new Date('2026-11-26T06:00:00.000Z'); // 6 days used -> 2/8 = 25% = 750 cents
        const h = createHarness({ price: 3000, createdAt, expiresAt });

        h.setStripeCreateBehavior(async (params) => {
            await new Promise((r) => setTimeout(r, 20));
            const created = makeStripeRefund({
                id: 're_single_withdrawal',
                amount: params.amount ?? 0,
                metadata: (params.metadata as Stripe.Metadata) ?? {},
            });
            h.stripeRefunds.push(created);
            return created;
        });

        const results = await Promise.all([
            h.runUserWithdrawal(now),
            h.runUserWithdrawal(now),
            h.runUserWithdrawal(now),
            h.runUserWithdrawal(now),
        ]);

        const successes = results.filter((r) => r.success);
        const failures = results.filter((r) => !r.success);
        expect(successes).toHaveLength(1);
        expect(successes[0]).toEqual({ success: true, amountCents: 750 });
        expect(failures).toHaveLength(3);
        expect(h.stripeRefunds).toHaveLength(1);
        expect(h.rows).toHaveLength(1);
        expect(h.order.refundStatus).toBe('PARTIAL');
    });

    test('concurrent admin partial refunds cannot exceed remaining order balance', async () => {
        const h = createHarness({ price: 3000 });
        h.setStripeCreateBehavior(async (params) => {
            await new Promise((r) => setTimeout(r, 15));
            const created = makeStripeRefund({
                id: `re_adm_${h.stripeRefunds.length + 1}`,
                amount: params.amount ?? 0,
                metadata: (params.metadata as Stripe.Metadata) ?? {},
            });
            h.stripeRefunds.push(created);
            return created;
        });

        // Fire two concurrent 20.00 € refunds against a 30.00 € order
        const firstWave = await Promise.all([h.runAdminRefund(2000), h.runAdminRefund(2000)]);
        expect(firstWave.filter((r) => r.success)).toHaveLength(1);
        expect(firstWave.filter((r) => !r.success)).toHaveLength(1);
        expect(h.stripeRefunds).toHaveLength(1);

        // Next 15.00 € exceeds remaining 10.00 €
        const overLimit = await h.runAdminRefund(1500);
        expect(overLimit).toEqual({ success: false, message: 'exceeds_balance' });

        // Remaining 10.00 € succeeds
        const validRemainder = await h.runAdminRefund(1000);
        expect(validRemainder.success).toBe(true);
        expect(h.stripeRefunds.reduce((s, r) => s + r.amount, 0)).toBe(3000);
    });

    test('definite 4xx Stripe rejection marks row FAILED immediately and allows retry', async () => {
        const createdAt = new Date('2026-11-20T00:00:00.000Z');
        const now = new Date('2026-11-21T00:00:00.000Z');
        const h = createHarness({ price: 3000, createdAt });

        h.setStripeCreateBehavior(async () => {
            throw new Stripe.errors.StripeRateLimitError({
                type: 'rate_limit_error',
                statusCode: 429,
                message: 'Too many requests',
            });
        });

        const first = await h.runUserWithdrawal(now);
        expect(first.success).toBe(false);
        expect(h.rows).toHaveLength(1);
        expect(h.rows[0].status).toBe('FAILED');
        expect(h.rows[0].inFlightUntil).toBeNull();
        expect(isBlockingWithdrawalRefund(h.rows[0], now)).toBe(false);

        // Second attempt succeeds with a fresh Refund row
        h.setStripeCreateBehavior(async (params) => {
            const created = makeStripeRefund({
                id: 're_retry_after_429',
                amount: params.amount ?? 0,
                metadata: (params.metadata as Stripe.Metadata) ?? {},
            });
            h.stripeRefunds.push(created);
            return created;
        });

        const second = await h.runUserWithdrawal(now);
        expect(second).toEqual({ success: true, amountCents: 2571 });
        expect(h.rows).toHaveLength(2);
        expect(h.rows[1].stripeRefundId).toBe('re_retry_after_429');
    });

    test('ambiguous StripeConnectionError where Stripe DID create refund recovers immediately without double-refund', async () => {
        const createdAt = new Date('2026-11-20T00:00:00.000Z');
        const now = new Date('2026-11-21T00:00:00.000Z');
        const h = createHarness({ price: 3000, createdAt });

        h.setStripeCreateBehavior(async (params) => {
            // Stripe processed it, then network dropped before response reached us
            h.stripeRefunds.push(
                makeStripeRefund({
                    id: 're_created_before_drop',
                    amount: params.amount ?? 0,
                    metadata: (params.metadata as Stripe.Metadata) ?? {},
                }),
            );
            throw new Stripe.errors.StripeConnectionError({
                type: 'api_error',
                message: 'Socket hang up',
            });
        });

        const res = await h.runUserWithdrawal(now);
        expect(res).toEqual({ success: true, amountCents: 2571, recovered: true });
        expect(h.stripeRefunds).toHaveLength(1);
        expect(h.rows[0].stripeRefundId).toBe('re_created_before_drop');
        expect(h.rows[0].inFlightUntil).toBeNull();
    });

    test('ambiguous 503 where Stripe did NOT create refund releases lease and retry reuses exact idempotency key', async () => {
        const createdAt = new Date('2026-11-20T00:00:00.000Z');
        const now = new Date('2026-11-21T00:00:00.000Z');
        const h = createHarness({ price: 3000, createdAt });

        h.setStripeCreateBehavior(async () => {
            throw new Stripe.errors.StripeAPIError({
                type: 'api_error',
                statusCode: 503,
                message: 'Upstream timeout',
            });
        });

        const first = await h.runUserWithdrawal(now);
        expect(first.success).toBe(false);
        expect(h.rows).toHaveLength(1);
        // Crucial: NOT marked FAILED (might have succeeded in-flight), lease released so user is not locked out
        expect(h.rows[0].status).toBe('PENDING');
        expect(h.rows[0].stripeRefundId).toBeNull();
        expect(h.rows[0].inFlightUntil).toBeNull();
        expect(isBlockingWithdrawalRefund(h.rows[0], now)).toBe(false);

        // Retry succeeds and reuses the EXACT same Refund row and idempotencyKey
        h.setStripeCreateBehavior(async (params) => {
            const created = makeStripeRefund({
                id: 're_replayed_same_key',
                amount: params.amount ?? 0,
                metadata: (params.metadata as Stripe.Metadata) ?? {},
            });
            h.stripeRefunds.push(created);
            return created;
        });

        const retryTime = new Date(now.getTime() + 10_000);
        const second = await h.runUserWithdrawal(retryTime);
        expect(second).toEqual({ success: true, amountCents: 2571 });
        expect(h.rows).toHaveLength(1);
        expect(h.rows[0].stripeRefundId).toBe('re_replayed_same_key');
        expect(h.seenIdempotencyKeys).toEqual([
            'refund-ord_test_1-ref_1',
            'refund-ord_test_1-ref_1',
        ]);
    });

    test('expired inFlightUntil lease after simulated worker crash is reclaimed and reconciled safely', async () => {
        const createdAt = new Date('2026-11-20T00:00:00.000Z');
        const crashTime = new Date('2026-11-21T00:00:00.000Z');
        const h = createHarness({ price: 3000, createdAt });

        // Simulate a worker that inserted PENDING + lease, got Stripe refund, then crashed before DB update
        h.rows.push({
            id: 'ref_crashed',
            orderId: h.order.id,
            amount: 2571,
            status: 'PENDING',
            type: 'WITHDRAWAL',
            serverAction: 'SUSPEND',
            isAutomatic: true,
            stripeRefundId: null,
            inFlightUntil: new Date(crashTime.getTime() + REFUND_IN_FLIGHT_LEASE_MS),
            createdAt: crashTime,
        });
        h.stripeRefunds.push(
            makeStripeRefund({
                id: 're_after_crash',
                amount: 2571,
                metadata: { refund_record_id: 'ref_crashed' },
            }),
        );

        // Before lease expires, concurrent attempt is rejected
        const whileActive = await h.runUserWithdrawal(new Date(crashTime.getTime() + 30_000));
        expect(whileActive).toEqual({ success: false, message: 'in_flight' });

        // After lease expires, retry reclaims row, finds Stripe refund, and finishes without calling refunds.create
        const afterExpiry = await h.runUserWithdrawal(
            new Date(crashTime.getTime() + REFUND_IN_FLIGHT_LEASE_MS + 1_000),
        );
        expect(afterExpiry).toEqual({ success: true, amountCents: 2571, recovered: true });
        expect(h.seenIdempotencyKeys).toHaveLength(0);
        expect(h.rows[0].stripeRefundId).toBe('re_after_crash');
        expect(h.rows[0].inFlightUntil).toBeNull();
    });

    test('HTTP 409 lock conflict skips refunds.list and routes to onAmbiguousFailure', async () => {
        let listCalls = 0;
        let ambiguousCalls = 0;
        const stripeMock: StripeRefundClient = {
            refunds: {
                create: (async () => {
                    throw new Stripe.errors.StripeInvalidRequestError({
                        type: 'invalid_request_error',
                        statusCode: 409,
                        message: 'lock_timeout',
                    });
                }) as unknown as Stripe.RefundsResource['create'],
                list: (async () => {
                    listCalls++;
                    return {
                        object: 'list' as const,
                        url: '/v1/refunds',
                        has_more: false,
                        data: [],
                    };
                }) as unknown as Stripe.RefundsResource['list'],
            },
        };

        const result = await executeStripeRefundWithRecovery<string>({
            stripeClient: stripeMock,
            order: { stripePaymentIntent: 'pi_1', stripeChargeId: null },
            refundRecordId: 'ref_409',
            refundParams: { amount: 500, payment_intent: 'pi_1' },
            idempotencyKey: 'refund-ord_1-ref_409',
            onSucceeded: async () => 'succeeded',
            onDefiniteRejection: async () => 'definite',
            onRecoveredFromStripe: async () => 'recovered',
            onAmbiguousFailure: async () => {
                ambiguousCalls++;
                return 'ambiguous';
            },
        });

        expect(result).toBe('ambiguous');
        expect(listCalls).toBe(0);
        expect(ambiguousCalls).toBe(1);
    });

    test('errors inside onSucceeded are not misclassified as Stripe failures', async () => {
        let definiteCalls = 0;
        let ambiguousCalls = 0;
        const stripeMock: StripeRefundClient = {
            refunds: {
                create: (async () =>
                    makeStripeRefund({
                        id: 're_ok',
                    })) as unknown as Stripe.RefundsResource['create'],
                list: (async () => ({
                    object: 'list' as const,
                    url: '/v1/refunds',
                    has_more: false,
                    data: [],
                })) as unknown as Stripe.RefundsResource['list'],
            },
        };

        await expect(
            executeStripeRefundWithRecovery<string>({
                stripeClient: stripeMock,
                order: { stripePaymentIntent: 'pi_1', stripeChargeId: null },
                refundRecordId: 'ref_db_err',
                refundParams: { amount: 500, payment_intent: 'pi_1' },
                idempotencyKey: 'refund-ord_1-ref_db_err',
                onSucceeded: async () => {
                    throw new Error('DB connection lost');
                },
                onDefiniteRejection: async () => {
                    definiteCalls++;
                    return 'definite';
                },
                onRecoveredFromStripe: async () => 'recovered',
                onAmbiguousFailure: async () => {
                    ambiguousCalls++;
                    return 'ambiguous';
                },
            }),
        ).rejects.toThrow('DB connection lost');

        expect(definiteCalls).toBe(0);
        expect(ambiguousCalls).toBe(0);
    });
});

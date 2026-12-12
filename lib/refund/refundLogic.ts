import { GameServerOrder, OrderStatus, Refund, RefundStatus } from '@/app/client/generated/browser';

/**
 * The maximum number of days after purchase that a user can exercise their
 * right of withdrawal (Widerrufsrecht) under §355 BGB.
 * EU consumer protection: 14-day withdrawal period.
 */
export const WITHDRAWAL_WINDOW_DAYS = 14;

/**
 * Active lease duration while a request is calling Stripe and reconciling.
 * Prevents concurrent duplicate requests without holding a DB lock over HTTP.
 */
export const REFUND_IN_FLIGHT_LEASE_MS = 2 * 60 * 1000;

/**
 * Minimum age of an unsubmitted PENDING refund row before an incompatible retry
 * may assume a prior crashed worker never reached Stripe and mark it FAILED
 * after Stripe returns no matching refund.
 */
export const STRIPE_STALE_RECONCILE_MS = 2 * 60 * 1000;

/**
 * Safe window within Stripe's 24-hour idempotency key retention window.
 */
export const STRIPE_IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;

export type RefundLeaseCandidate = Pick<Refund, 'status'> & {
    stripeRefundId?: string | null;
    inFlightUntil?: Date | null;
};

/**
 * True when a Refund row is still PENDING and has never received a Stripe refund ID.
 */
export function isUnsubmittedPendingRefund(
    refund: Pick<Refund, 'status'> & { stripeRefundId?: string | null },
): boolean {
    return refund.status === 'PENDING' && refund.stripeRefundId === null;
}

/**
 * True when an unsubmitted PENDING refund has an unexpired active worker lease.
 */
export function isRefundInFlight(refund: RefundLeaseCandidate, now: Date = new Date()): boolean {
    return (
        isUnsubmittedPendingRefund(refund) &&
        refund.inFlightUntil != null &&
        new Date(refund.inFlightUntil).getTime() > now.getTime()
    );
}

/**
 * True when a refund row should block a new user self-service withdrawal.
 * Released or expired unsubmitted PENDING rows (`stripeRefundId === null` with no
 * active lease) do NOT permanently lock the customer out after a transient error.
 */
export function isBlockingWithdrawalRefund(
    refund: RefundLeaseCandidate,
    now: Date = new Date(),
): boolean {
    if (refund.status === 'SUCCEEDED') return true;
    if (refund.status !== 'PENDING') return false;
    if (refund.stripeRefundId !== null) return true;
    return isRefundInFlight(refund, now);
}

export function isWithinStripeIdempotencyWindow(createdAt: Date, now: Date = new Date()): boolean {
    return now.getTime() - new Date(createdAt).getTime() < STRIPE_IDEMPOTENCY_WINDOW_MS;
}

export function isPastStaleReconcileWindow(createdAt: Date, now: Date = new Date()): boolean {
    return now.getTime() - new Date(createdAt).getTime() >= STRIPE_STALE_RECONCILE_MS;
}

export function calculateRemainingRefundableCents(
    priceCentsRaw: number,
    refunds: Pick<Refund, 'amount' | 'status'>[],
): {
    priceCents: number;
    alreadyRefundedCents: number;
    remainingBalanceCents: number;
} {
    const priceCents = Math.round(priceCentsRaw);
    const alreadyRefundedCents = refunds
        .filter((r) => r.status === 'SUCCEEDED' || r.status === 'PENDING')
        .reduce((sum, r) => sum + r.amount, 0);
    const remainingBalanceCents = Math.max(0, priceCents - alreadyRefundedCents);

    return {
        priceCents,
        alreadyRefundedCents,
        remainingBalanceCents,
    };
}

export function computeOrderRefundStatusFromActiveRefunds(
    priceCentsRaw: number,
    refunds: Pick<Refund, 'amount' | 'status'>[],
): {
    totalActiveCents: number;
    isFullRefund: boolean;
    refundStatus: RefundStatus;
    orderStatus: Extract<OrderStatus, 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED'>;
} {
    const priceCents = Math.round(priceCentsRaw);
    const totalActiveCents = refunds
        .filter((r) => r.status === 'SUCCEEDED' || r.status === 'PENDING')
        .reduce((sum, r) => sum + r.amount, 0);

    if (totalActiveCents <= 0) {
        return {
            totalActiveCents: 0,
            isFullRefund: false,
            refundStatus: 'NONE',
            orderStatus: 'PAID',
        };
    }

    if (totalActiveCents >= priceCents) {
        return {
            totalActiveCents,
            isFullRefund: true,
            refundStatus: 'FULL',
            orderStatus: 'REFUNDED',
        };
    }

    return {
        totalActiveCents,
        isFullRefund: false,
        refundStatus: 'PARTIAL',
        orderStatus: 'PARTIALLY_REFUNDED',
    };
}

/**
 * Calculate the pro-rata withdrawal amount for a user self-service withdrawal (Widerruf).
 *
 * The user gets refunded for the portion of time they *didn't* use.
 * Days used are rounded DOWN (floor) — e.g. if the user withdraws within
 * the first 24h, usedDays = 0, so they get 100% back.
 *
 * E.g. ordered 30 days, used 5 full days → refund = floor((25/30) * price)
 *
 * Users can only request ONE self-service withdrawal per order.
 * For additional refunds, an admin must process them manually.
 *
 * @param order - The GameServerOrder
 * @param existingRefunds - Already-processed refunds on this order
 * @param now - Evaluation timestamp (defaults to current time)
 * @returns { eligible, refundableAmountCents, usedDays, totalDays, reason }
 */
export function calculateWithdrawalEligibility(
    order: Pick<
        GameServerOrder,
        'price' | 'createdAt' | 'expiresAt' | 'status' | 'type' | 'refundStatus'
    >,
    existingRefunds: Array<
        Pick<Refund, 'amount' | 'status' | 'isAutomatic'> & {
            stripeRefundId?: string | null;
            inFlightUntil?: Date | null;
        }
    >,
    now: Date = new Date(),
) {
    const createdAt = new Date(order.createdAt);
    const expiresAt = new Date(order.expiresAt);

    // Only PAID orders (not already fully refunded) are eligible
    if (order.status !== 'PAID' && order.status !== 'PARTIALLY_REFUNDED') {
        return {
            eligible: false,
            refundableAmountCents: 0,
            usedDays: 0,
            totalDays: 0,
            reason: 'Order is not in a refundable state',
        };
    }

    if (order.refundStatus === 'FULL') {
        return {
            eligible: false,
            refundableAmountCents: 0,
            usedDays: 0,
            totalDays: 0,
            reason: 'Order has already been fully refunded',
        };
    }

    // Users can only request ONE self-service withdrawal per order.
    // For additional refunds, an admin must process them via the admin panel.
    const hasExistingUserWithdrawal = existingRefunds.some(
        (r) => r.isAutomatic && isBlockingWithdrawalRefund(r, now),
    );
    if (hasExistingUserWithdrawal) {
        return {
            eligible: false,
            refundableAmountCents: 0,
            usedDays: 0,
            totalDays: 0,
            reason: 'You have already exercised your right of withdrawal for this order. Please contact support for further assistance.',
        };
    }

    // Free servers are not eligible for withdrawal
    if (order.type === 'FREE_SERVER') {
        return {
            eligible: false,
            refundableAmountCents: 0,
            usedDays: 0,
            totalDays: 0,
            reason: 'Free server orders are not eligible for withdrawal',
        };
    }

    // Check if within the 14-day withdrawal window (Widerrufsfrist)
    const daysSincePurchase = Math.floor(
        (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24),
    );

    if (daysSincePurchase > WITHDRAWAL_WINDOW_DAYS) {
        return {
            eligible: false,
            refundableAmountCents: 0,
            usedDays: daysSincePurchase,
            totalDays: 0,
            reason: `Withdrawal window of ${WITHDRAWAL_WINDOW_DAYS} days has expired`,
        };
    }

    // Calculate total subscription period and used time
    // Days used are rounded DOWN (floor) to favor the consumer.
    // E.g. purchased at 14:00 and withdraws at 13:59 next day → 0 used days → 100% refund
    const totalMs = expiresAt.getTime() - createdAt.getTime();
    const usedMs = Math.max(0, now.getTime() - createdAt.getTime());
    const totalDays = Math.max(1, Math.ceil(totalMs / (1000 * 60 * 60 * 24)));
    const usedDays = Math.floor(usedMs / (1000 * 60 * 60 * 24));

    // Remaining chargeable balance
    const { remainingBalanceCents, priceCents } = calculateRemainingRefundableCents(
        order.price,
        existingRefunds,
    );

    // Pro-rata: refund unused portion
    const unusedFraction = Math.max(0, (totalDays - usedDays) / totalDays);
    const proRataRefund = Math.floor(priceCents * unusedFraction);
    const refundableAmountCents = Math.min(proRataRefund, remainingBalanceCents);

    if (refundableAmountCents <= 0) {
        return {
            eligible: false,
            refundableAmountCents: 0,
            usedDays,
            totalDays,
            reason: 'No refundable amount remaining',
        };
    }

    return {
        eligible: true,
        refundableAmountCents,
        usedDays,
        totalDays,
        reason: null,
    };
}

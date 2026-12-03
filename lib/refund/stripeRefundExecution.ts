import type { RefundServerAction, RefundType } from '@/app/client/generated/browser';
import Stripe from 'stripe';

const MAX_REFUND_LIST_PAGES = 10;

const DEFINITE_STRIPE_REJECTION_TYPES = new Set<string>([
    'StripeInvalidRequestError',
    'StripeCardError',
    'StripeAuthenticationError',
    'StripePermissionError',
    'StripeRateLimitError',
]);

export type StripeRefundClient = {
    refunds: Pick<Stripe.RefundsResource, 'create' | 'list'>;
};

export type StripeOrderPaymentTarget = {
    id: string;
    stripePaymentIntent: string | null;
    stripeChargeId: string | null;
};

/**
 * True only when Stripe definitively rejected the request before creating a refund.
 * Timeouts, connection errors, 5xx errors, HTTP 409 lock conflicts, idempotency errors,
 * unknown Stripe errors, and non-Stripe errors return false so callers reconcile instead
 * of assuming no refund was created.
 */
export function isDefiniteStripeRejection(error: unknown): boolean {
    if (!(error instanceof Stripe.errors.StripeError)) return false;
    if (error.statusCode === 409 || error.type === 'StripeIdempotencyError') return false;
    if (DEFINITE_STRIPE_REJECTION_TYPES.has(error.type)) return true;
    return error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500;
}

export function isStripeLockTimeoutError(error: unknown): boolean {
    return error instanceof Stripe.errors.StripeError && error.statusCode === 409;
}

export function isPrismaUniqueConstraintError(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: unknown }).code === 'P2002'
    );
}

export function getStripeRefundErrorMessage(error: unknown, fallbackMessage: string): string {
    if (error instanceof Stripe.errors.StripeError) {
        if (error.code === 'charge_already_refunded') {
            return 'This charge has already been fully refunded';
        }
        if (error.code === 'amount_too_large') {
            return 'Refund amount exceeds the original charge';
        }
    }
    return fallbackMessage;
}

export function buildUserWithdrawalIdempotencyKey(orderId: string, refundRecordId: string): string {
    return `refund-${orderId}-${refundRecordId}`;
}

export function buildAdminRefundIdempotencyKey(orderId: string, refundRecordId: string): string {
    return `admin-refund-${orderId}-${refundRecordId}`;
}

export function buildUserWithdrawalStripeParams(
    order: StripeOrderPaymentTarget,
    refundRecord: { id: string; amount: number },
    userId: string,
): Stripe.RefundCreateParams {
    const refundParams: Stripe.RefundCreateParams = {
        amount: refundRecord.amount,
        reason: 'requested_by_customer',
        metadata: {
            order_id: order.id,
            refund_record_id: refundRecord.id,
            user_id: userId,
        },
    };

    if (order.stripePaymentIntent) {
        refundParams.payment_intent = order.stripePaymentIntent;
    } else if (order.stripeChargeId) {
        refundParams.charge = order.stripeChargeId;
    }

    return refundParams;
}

export function buildAdminRefundStripeParams(
    order: StripeOrderPaymentTarget,
    refundRecord: {
        id: string;
        amount: number;
        initiatedBy: string | null;
        type: RefundType;
        serverAction: RefundServerAction;
        internalNote: string | null;
    },
    fallbackAdminId: string,
): Stripe.RefundCreateParams {
    const refundParams: Stripe.RefundCreateParams = {
        amount: refundRecord.amount,
        reason: 'requested_by_customer',
        metadata: {
            order_id: order.id,
            refund_record_id: refundRecord.id,
            admin_id: refundRecord.initiatedBy ?? fallbackAdminId,
            refund_type: refundRecord.type,
            server_action: refundRecord.serverAction,
            internal_note: refundRecord.internalNote ?? '',
        },
    };

    if (order.stripePaymentIntent) {
        refundParams.payment_intent = order.stripePaymentIntent;
    } else if (order.stripeChargeId) {
        refundParams.charge = order.stripeChargeId;
    }

    return refundParams;
}

/**
 * Preserves PENDING status when Stripe returns pending or succeeded so the
 * Stripe webhook still handles undoRefundedOrder and confirmation emails.
 * Only explicitly terminal failure statuses are mapped here.
 */
export function mapStripeRefundStatusForAttachment(
    stripeStatus: string | null | undefined,
): 'FAILED' | 'CANCELED' | null {
    if (stripeStatus === 'failed') return 'FAILED';
    if (stripeStatus === 'canceled') return 'CANCELED';
    return null;
}

/**
 * Searches Stripe refunds on the order's PaymentIntent or Charge for a matching
 * `metadata.refund_record_id`. Propagates Stripe errors so callers never mistake
 * a failed lookup for "refund does not exist".
 */
export async function findMatchingStripeRefund(
    stripeClient: { refunds: Pick<Stripe.RefundsResource, 'list'> },
    order: { stripePaymentIntent: string | null; stripeChargeId: string | null },
    refundRecordId: string,
): Promise<Stripe.Refund | null> {
    if (!order.stripePaymentIntent && !order.stripeChargeId) return null;

    let startingAfter: string | undefined;
    for (let page = 0; page < MAX_REFUND_LIST_PAGES; page++) {
        const listParams: Stripe.RefundListParams = {
            limit: 100,
            ...(order.stripePaymentIntent
                ? { payment_intent: order.stripePaymentIntent }
                : { charge: order.stripeChargeId! }),
            ...(startingAfter ? { starting_after: startingAfter } : {}),
        };

        const response = await stripeClient.refunds.list(listParams);
        const match = response.data.find(
            (refund) => refund.metadata?.refund_record_id === refundRecordId,
        );
        if (match) return match;
        if (!response.has_more || response.data.length === 0) break;
        startingAfter = response.data[response.data.length - 1].id;
    }

    return null;
}

export async function executeStripeRefundWithRecovery<T>({
    stripeClient,
    order,
    refundRecordId,
    refundParams,
    idempotencyKey,
    onSucceeded,
    onDefiniteRejection,
    onRecoveredFromStripe,
    onAmbiguousFailure,
}: {
    stripeClient: StripeRefundClient;
    order: { stripePaymentIntent: string | null; stripeChargeId: string | null };
    refundRecordId: string;
    refundParams: Stripe.RefundCreateParams;
    idempotencyKey: string;
    onSucceeded: (stripeRefund: Stripe.Refund) => Promise<T>;
    onDefiniteRejection: (error: unknown) => Promise<T>;
    onRecoveredFromStripe: (stripeRefund: Stripe.Refund) => Promise<T>;
    onAmbiguousFailure: (error: unknown, recoveryLookupError?: unknown) => Promise<T>;
}): Promise<T> {
    let stripeRefund: Stripe.Refund;
    try {
        stripeRefund = await stripeClient.refunds.create(refundParams, { idempotencyKey });
    } catch (error) {
        if (isDefiniteStripeRejection(error)) {
            return await onDefiniteRejection(error);
        }

        let matched: Stripe.Refund | null = null;
        let recoveryLookupError: unknown;
        if (!isStripeLockTimeoutError(error)) {
            try {
                matched = await findMatchingStripeRefund(stripeClient, order, refundRecordId);
            } catch (lookupError) {
                recoveryLookupError = lookupError;
            }
        }

        if (matched) {
            return await onRecoveredFromStripe(matched);
        }

        return await onAmbiguousFailure(error, recoveryLookupError);
    }

    return await onSucceeded(stripeRefund);
}

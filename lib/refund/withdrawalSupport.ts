/**
 * Why an order can't be withdrawn in self-service: a later order on the same server builds on it.
 * `FREE_CHANGE` = only free downgrades/rebalances came later, `PAID_ORDER` = at least one paid one.
 */
export type WithdrawalBlock = 'FREE_CHANGE' | 'PAID_ORDER';

type OrderRef = { id: string; createdAt: Date };

/** `serverOrders` are the active paid orders (`activePaidOrderWhere`) of the order's server. */
export function withdrawalBlock(
    order: OrderRef,
    serverOrders: readonly (OrderRef & { type: string })[],
): WithdrawalBlock | null {
    const later = serverOrders.filter((o) => o.id !== order.id && o.createdAt > order.createdAt);
    if (later.length === 0) return null;
    return later.every((o) => o.type === 'DOWNGRADE') ? 'FREE_CHANGE' : 'PAID_ORDER';
}

/** New billing ticket, fully prefilled (`/support/tickets/new` reads these parameters). */
export function withdrawalTicketHref(params: {
    subject: string;
    message: string;
    ptServerId: string | null;
}): string {
    const query = new URLSearchParams({
        category: 'BILLING',
        subject: params.subject,
        message: params.message,
    });
    if (params.ptServerId) query.set('server', params.ptServerId);
    return `/support/tickets/new?${query.toString()}`;
}

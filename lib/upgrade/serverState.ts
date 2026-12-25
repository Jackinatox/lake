/** The fields a server change is priced from. */
export type ServerState = {
    expires: Date;
    cpuPercent: number;
    ramMB: number;
    diskMB: number;
    backupCount: number;
    allocations: number;
    resourceTierId: number | null;
};

/** Whether the server still has the build a quote was made for (the expiry is not compared). */
export function hasSameBuild(a: ServerState, b: ServerState): boolean {
    return (
        a.cpuPercent === b.cpuPercent &&
        a.ramMB === b.ramMB &&
        a.diskMB === b.diskMB &&
        a.backupCount === b.backupCount &&
        a.allocations === b.allocations &&
        a.resourceTierId === b.resourceTierId
    );
}

/**
 * Build + expiry as a string. Stored in the metadata of an upgrade's Stripe session, so the
 * webhook can tell whether the server is still the one the price was calculated for.
 */
export function serverStateKey(state: ServerState): string {
    return [
        state.expires.toISOString(),
        state.cpuPercent,
        state.ramMB,
        state.diskMB,
        state.backupCount,
        state.allocations,
        state.resourceTierId ?? '-',
    ].join('|');
}

/** Start of `errorText` on a paid order that must never be applied, not even by a manual retry. */
const SUPERSEDED_PREFIX = 'Superseded: ';

export function supersededErrorText(reason: string): string {
    return `${SUPERSEDED_PREFIX}${reason}. Not applied. Refund it with server action NONE`;
}

export function isSuperseded(order: { errorText: string | null }): boolean {
    return order.errorText?.startsWith(SUPERSEDED_PREFIX) ?? false;
}

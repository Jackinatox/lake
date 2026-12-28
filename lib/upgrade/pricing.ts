import { calculateNew } from '@/lib/GlobalFunctions/paymentLogic';
import type { PerformanceGroup } from '@/models/prisma';

/**
 * Prices of changing a paid server. Pure, so the configurator and the server actions compute
 * the exact same numbers. See `docs/server-upgrade.md`. Two modes:
 *
 * Upgrade & extend (`quoteServerChange`, paid through Stripe):
 *   adjustment = (new daily rate − current daily rate) × remaining time   (never negative)
 *   extension  = full price of the NEW config for the extension days      (with the
 *                usual duration discount / short-term surcharge of `calculateNew`)
 *   total      = adjustment + extension
 *   A cheaper config while time is left is refused (`USE_DOWNGRADE`): that is the free mode's
 *   job, so a credit never has to be netted against anything.
 *
 * Downgrade & rebalance (`quoteRuntimeChange`, free, no Stripe): any CPU/RAM/tier mix; the
 * value of the remaining time is kept and converted to the new config. Cheaper → the expiry
 * moves later, pricier → earlier (paid with runtime), same price → unchanged. The shift is
 * rounded DOWN to whole days, always to the user's disadvantage, and paid upgrades charge the
 * exact difference, so no sequence of changes can ever gain time.
 */

/** Stripe needs a minimum charge; we use 1 € like the rest of the shop. */
export const UPGRADE_MIN_CHARGE_CENTS = 100;

export const DAY_MS = 24 * 60 * 60 * 1000;

export type ServerSpec = {
    cpuPercent: number;
    ramMb: number;
    tierId: number | null;
    /** Monthly flat fee of the resource tier */
    tierPriceCents: number;
};

export type ServerChangeStatus =
    /** Nothing changes and nothing is extended */
    | 'NO_CHANGE'
    /** The server has already expired: any change needs an extension */
    | 'EXTENSION_REQUIRED'
    /** The new config is cheaper while time is left: has to go through the downgrade mode */
    | 'USE_DOWNGRADE'
    /** Positive, but under `UPGRADE_MIN_CHARGE_CENTS` */
    | 'BELOW_MINIMUM'
    | 'OK';

export type ServerChangeQuote = {
    remainingMs: number;
    /** Surcharge for the remaining time (0 for an expired server) */
    adjustmentCents: number;
    extension: {
        days: number;
        /** Before the duration modifier */
        subtotalCents: number;
        /** Signed like `calculateNew`: positive = discount, negative = surcharge */
        modifierCents: number;
        modifierPercent: number;
        totalCents: number;
    };
    /** What the user pays: adjustment + extension */
    totalCents: number;
    specChanged: boolean;
    status: ServerChangeStatus;
};

/** Daily price of a spec in (fractional) cents, at today's prices of the location. */
export function dailyRateCents(pf: PerformanceGroup, spec: ServerSpec): number {
    const monthly =
        (pf.cpu.pricePerCore * spec.cpuPercent) / 100 +
        (pf.ram.pricePerGb * spec.ramMb) / 1024 +
        spec.tierPriceCents;
    return monthly / 30;
}

export function quoteServerChange(params: {
    pf: PerformanceGroup;
    current: ServerSpec;
    target: ServerSpec;
    /** Time until the server's current expiry; negative values count as 0 (already expired) */
    remainingMs: number;
    extendDays: number;
}): ServerChangeQuote {
    const { pf, current, target, extendDays } = params;
    const remainingMs = Math.max(0, params.remainingMs);

    const specChanged =
        current.cpuPercent !== target.cpuPercent ||
        current.ramMb !== target.ramMb ||
        current.tierId !== target.tierId;

    const rateDelta = dailyRateCents(pf, target) - dailyRateCents(pf, current);
    const cheaper = specChanged && remainingMs > 0 && rateDelta < 0;
    const adjustmentCents =
        specChanged && !cheaper ? Math.round(rateDelta * (remainingMs / DAY_MS)) : 0;

    const ext =
        extendDays > 0
            ? calculateNew(pf, target.cpuPercent, target.ramMb, extendDays, target.tierPriceCents)
            : null;
    const extension = {
        days: extendDays,
        subtotalCents: ext ? ext.totalCents + ext.discount.cents : 0,
        modifierCents: ext?.discount.cents ?? 0,
        modifierPercent: ext?.discount.percent ?? 0,
        totalCents: ext?.totalCents ?? 0,
    };

    const totalCents = adjustmentCents + extension.totalCents;

    let status: ServerChangeStatus;
    if (!specChanged && extendDays === 0) status = 'NO_CHANGE';
    else if (cheaper) status = 'USE_DOWNGRADE';
    else if (remainingMs === 0 && extendDays === 0) status = 'EXTENSION_REQUIRED';
    else if (totalCents < UPGRADE_MIN_CHARGE_CENTS) status = 'BELOW_MINIMUM';
    else status = 'OK';

    return { remainingMs, adjustmentCents, extension, totalCents, specChanged, status };
}

/** A free change must leave at least this much runtime; less has to go through a paid extension. */
export const MIN_RUNTIME_AFTER_CHANGE_MS = DAY_MS;

/**
 * Tolerance (in days) before flooring the shift: equal daily prices can differ by float noise
 * (e.g. -1e-15 days), which must not turn into "−1 day".
 */
const DAY_EPSILON = 1e-9;

export type RuntimeChangeStatus =
    /** Nothing changes */
    | 'NO_CHANGE'
    /** No time left to convert; an expired server is changed together with a paid extension */
    | 'EXPIRED'
    /** The pricier config would leave less than `MIN_RUNTIME_AFTER_CHANGE_MS` */
    | 'TOO_LITTLE_TIME'
    | 'OK';

export type RuntimeChangeQuote = {
    remainingMs: number;
    /** Signed whole days the expiry moves: positive = later, negative = earlier, 0 = unchanged */
    deltaDays: number;
    /** Runtime lost by rounding the shift down to whole days (0 ≤ lostMs < 1 day) */
    lostMs: number;
    newExpiresAt: Date;
    /** Daily prices in (fractional) cents, for the summary */
    currentDailyCents: number;
    targetDailyCents: number;
    status: RuntimeChangeStatus;
};

/**
 * Free change of a paid server (downgrade, or rebalancing e.g. less RAM for more CPU): the
 * remaining time keeps its value on the new config.
 *
 *   exact shift = remaining × (current daily rate / new daily rate − 1)
 *   deltaDays   = floor(exact shift in days)          (signed; floor = user's disadvantage)
 *   new expiry  = current expiry + deltaDays
 *
 * Tier usage checks (`tierBlockers`) are done by the callers, which know the live usage.
 */
export function quoteRuntimeChange(params: {
    pf: PerformanceGroup;
    current: ServerSpec;
    target: ServerSpec;
    currentExpires: Date;
    now?: Date;
}): RuntimeChangeQuote {
    const { pf, current, target, currentExpires } = params;
    const now = params.now ?? new Date();
    const remainingMs = Math.max(0, currentExpires.getTime() - now.getTime());

    const specChanged =
        current.cpuPercent !== target.cpuPercent ||
        current.ramMb !== target.ramMb ||
        current.tierId !== target.tierId;

    const currentDailyCents = dailyRateCents(pf, current);
    const targetDailyCents = dailyRateCents(pf, target);

    const convertible = specChanged && remainingMs > 0 && targetDailyCents > 0;
    const exactShiftMs = convertible ? remainingMs * (currentDailyCents / targetDailyCents - 1) : 0;
    const deltaDays = convertible ? Math.floor(exactShiftMs / DAY_MS + DAY_EPSILON) : 0;
    const newExpiresAt = new Date(currentExpires.getTime() + deltaDays * DAY_MS);

    let status: RuntimeChangeStatus;
    if (!specChanged) status = 'NO_CHANGE';
    else if (remainingMs === 0) status = 'EXPIRED';
    else if (newExpiresAt.getTime() - now.getTime() < MIN_RUNTIME_AFTER_CHANGE_MS)
        status = 'TOO_LITTLE_TIME';
    else status = 'OK';

    return {
        remainingMs,
        deltaDays,
        lostMs: convertible ? Math.max(0, exactShiftMs - deltaDays * DAY_MS) : 0,
        newExpiresAt,
        currentDailyCents,
        targetDailyCents,
        status,
    };
}

/** New expiry after paying: extension starts at the current expiry, or now if already expired. */
export function extendedExpiry(currentExpires: Date, extendDays: number, now = new Date()): Date {
    const base = Math.max(currentExpires.getTime(), now.getTime());
    return new Date(base + extendDays * DAY_MS);
}

/** CPU/RAM range the configurator offers for a location (whole vCores, 0.5 GiB RAM steps). */
export function hardwareBounds(location: PerformanceGroup) {
    return {
        cpuMinPercent: location.cpu.minThreads * 100,
        cpuMaxPercent: location.cpu.maxThreads * 100,
        ramMinMb: Math.round(location.ram.minGb * 1024),
        ramMaxMb: Math.round(location.ram.maxGb * 1024),
    };
}

/**
 * Whether a CPU/RAM pick is valid for the location. The server's current values are always
 * allowed, even if the location's range changed since it was bought.
 */
export function isValidHardware(
    location: PerformanceGroup,
    current: Pick<ServerSpec, 'cpuPercent' | 'ramMb'>,
    target: Pick<ServerSpec, 'cpuPercent' | 'ramMb'>,
): boolean {
    const b = hardwareBounds(location);
    const cpuOk =
        target.cpuPercent === current.cpuPercent ||
        (target.cpuPercent % 100 === 0 &&
            target.cpuPercent >= b.cpuMinPercent &&
            target.cpuPercent <= b.cpuMaxPercent);
    const ramOk =
        target.ramMb === current.ramMb ||
        (target.ramMb % 512 === 0 && target.ramMb >= b.ramMinMb && target.ramMb <= b.ramMaxMb);
    return cpuOk && ramOk;
}

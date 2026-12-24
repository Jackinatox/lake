import { describe, expect, test } from 'bun:test';
import { needsManualRetry, STALE_CHANGE_MS } from './staleChange';

const now = new Date('2026-01-01T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

describe('needsManualRetry', () => {
    test('failed changes always need an admin, applied ones never', () => {
        const old = { paidAt: ago(STALE_CHANGE_MS * 5), createdAt: ago(STALE_CHANGE_MS * 5) };
        expect(
            needsManualRetry({ provisioningStatus: 'FAILED', paidAt: now, createdAt: now }, now),
        ).toBe(true);
        expect(needsManualRetry({ provisioningStatus: 'SUBMITTED', ...old }, now)).toBe(false);
    });

    test('a pending change only counts once the automatic attempts are over', () => {
        const pending = (paidAt: Date | null, createdAt: Date) =>
            needsManualRetry({ provisioningStatus: 'PENDING', paidAt, createdAt }, now);
        expect(pending(ago(60_000), ago(60_000))).toBe(false);
        expect(pending(ago(STALE_CHANGE_MS + 1), ago(STALE_CHANGE_MS + 1))).toBe(true);
        // A checkout can be paid long after it was opened: the payment time counts
        expect(pending(ago(60_000), ago(STALE_CHANGE_MS * 2))).toBe(false);
        expect(pending(null, ago(STALE_CHANGE_MS + 1))).toBe(true);
    });
});

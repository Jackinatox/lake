import { describe, expect, test } from 'bun:test';
import { hasSameBuild, isSuperseded, serverStateKey, supersededErrorText } from './serverState';

const state = {
    expires: new Date('2026-02-01T10:00:00.123Z'),
    cpuPercent: 400,
    ramMB: 4096,
    diskMB: 35840,
    backupCount: 6,
    allocations: 3,
    resourceTierId: 2,
};

describe('serverStateKey', () => {
    test('is stable for the same state and fits into Stripe metadata (500 characters)', () => {
        expect(serverStateKey({ ...state, expires: new Date(state.expires) })).toBe(
            serverStateKey(state),
        );
        expect(serverStateKey(state).length).toBeLessThan(500);
    });

    test('changes with every field, including only the expiry (reverted extension)', () => {
        const changes = [
            { expires: new Date('2026-01-01T10:00:00.123Z') },
            { cpuPercent: 500 },
            { ramMB: 2048 },
            { diskMB: 15360 },
            { backupCount: 3 },
            { allocations: 2 },
            { resourceTierId: null },
        ];
        for (const change of changes) {
            expect(serverStateKey({ ...state, ...change })).not.toBe(serverStateKey(state));
            expect(hasSameBuild({ ...state, ...change }, state)).toBe('expires' in change);
        }
    });
});

test('only superseded orders are recognised as such', () => {
    expect(isSuperseded({ errorText: supersededErrorText('server changed') })).toBe(true);
    expect(isSuperseded({ errorText: 'Provisioning failed: PT API Error 500' })).toBe(false);
    expect(isSuperseded({ errorText: null })).toBe(false);
});

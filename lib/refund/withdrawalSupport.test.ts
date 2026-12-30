import { describe, expect, test } from 'bun:test';
import { withdrawalBlock, withdrawalTicketHref } from './withdrawalSupport';

const order = (id: string, day: number, type = 'UPGRADE') => ({
    id,
    type,
    createdAt: new Date(Date.UTC(2026, 0, day)),
});

describe('withdrawalBlock', () => {
    const bought = order('a', 1, 'CONFIGURED');

    test('is free without a later order', () => {
        expect(withdrawalBlock(bought, [bought])).toBeNull();
        expect(withdrawalBlock(order('b', 3), [bought, order('b', 3)])).toBeNull();
    });

    test('tells a free change from a later paid order', () => {
        const free = order('b', 2, 'DOWNGRADE');
        expect(withdrawalBlock(bought, [bought, free])).toBe('FREE_CHANGE');
        expect(withdrawalBlock(bought, [bought, free, order('c', 3)])).toBe('PAID_ORDER');
    });
});

test('the ticket link preselects category, server, subject and message', () => {
    const href = withdrawalTicketHref({
        subject: 'S & T',
        message: 'Zeile 1\nä',
        ptServerId: 'ab12',
    });
    const query = new URL(href, 'https://example.com').searchParams;
    expect(Object.fromEntries(query)).toEqual({
        category: 'BILLING',
        subject: 'S & T',
        message: 'Zeile 1\nä',
        server: 'ab12',
    });
});

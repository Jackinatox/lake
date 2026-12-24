import 'server-only';

import prisma from '@/lib/prisma';
import type { Prisma } from '@/app/client/generated/client';
import { EmailStatus, EmailType } from '@/app/client/generated/enums';
import {
    EMAIL_RANGE_HOURS,
    EMAIL_PAGE_SIZE,
    type EmailFilterState,
    type EmailStats,
    type EmailStatusCounts,
    type EmailUser,
} from './emailPresentation';

/**
 * `Email` has no `userId`. An email counts as a user's when it went to their current address or
 * is tied to one of their game servers (which also catches mail sent before an address change).
 */
function userWhere(user: { id: string; email: string }): Prisma.EmailWhereInput {
    return {
        OR: [
            { recipient: { equals: user.email, mode: 'insensitive' } },
            { GameServer: { userId: user.id } },
        ],
    };
}

/**
 * Every filter except `status` (and optionally `type`), so the chart can show the split of the
 * selection instead of collapsing to the one bucket that is filtered on.
 */
function scopeWhere(
    filters: EmailFilterState,
    user: { id: string; email: string } | null,
    options: { includeType: boolean } = { includeType: true },
): Prisma.EmailWhereInput {
    const and: Prisma.EmailWhereInput[] = [];
    if (user) and.push(userWhere(user));
    if (filters.type && options.includeType) and.push({ type: filters.type });
    if (filters.range !== 'all') {
        const since = new Date(Date.now() - EMAIL_RANGE_HOURS[filters.range] * 3_600_000);
        and.push({ createdAt: { gte: since } });
    }
    if (filters.retried) and.push({ retries: { gt: 0 } });
    if (filters.search) {
        const contains = { contains: filters.search, mode: 'insensitive' as const };
        and.push({
            OR: [{ recipient: contains }, { subject: contains }, { errorText: contains }],
        });
    }
    return { AND: and };
}

/** List columns only — `html` and attachment bytes are loaded per email when it is opened. */
const emailListSelect = {
    id: true,
    recipient: true,
    subject: true,
    type: true,
    status: true,
    retries: true,
    errorText: true,
    nodeMailerResponse: true,
    sentAt: true,
    expiresAt: true,
    createdAt: true,
    updatedAt: true,
    GameServerId: true,
    GameServer: {
        select: {
            id: true,
            name: true,
            user: { select: { id: true, name: true, username: true, email: true, image: true } },
        },
    },
    attachments: { select: { id: true, filename: true, contentType: true } },
} satisfies Prisma.EmailSelect;

type EmailRecord = Prisma.EmailGetPayload<{ select: typeof emailListSelect }>;
export type AdminEmailRow = Omit<EmailRecord, 'GameServer'> & {
    GameServer: { id: string; name: string } | null;
    /** The account this email belongs to, when one can be found. */
    user: EmailUser | null;
};

export async function getAdminEmails(filters: EmailFilterState) {
    const filterUser = filters.userId
        ? await prisma.user.findUnique({
              where: { id: filters.userId },
              select: { id: true, name: true, username: true, email: true, image: true },
          })
        : null;

    // A user id that no longer exists must not silently widen the list to every email.
    if (filters.userId && !filterUser) {
        return { emails: [], filteredTotal: 0, stats: emptyStats(), filterUser: null };
    }

    const scope = scopeWhere(filters, filterUser);
    const chartScope = scopeWhere(filters, filterUser, { includeType: false });
    const where: Prisma.EmailWhereInput = filters.status
        ? { AND: [scope, { status: filters.status }] }
        : scope;

    const [records, filteredTotal, byTypeStatus, retried] = await Promise.all([
        prisma.email.findMany({
            where,
            select: emailListSelect,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: (filters.page - 1) * EMAIL_PAGE_SIZE,
            take: EMAIL_PAGE_SIZE,
        }),
        prisma.email.count({ where }),
        prisma.email.groupBy({
            by: ['type', 'status'],
            where: chartScope,
            _count: { _all: true },
        }),
        prisma.email.count({ where: { AND: [scope, { retries: { gt: 0 } }] } }),
    ]);

    const stats = emptyStats();
    const byType = new Map<EmailType, EmailStatusCounts>();
    for (const row of byTypeStatus) {
        const n = row._count._all;
        const bucket = byType.get(row.type) ?? { SENT: 0, FAILED: 0, PENDING: 0, total: 0 };
        bucket[row.status] += n;
        bucket.total += n;
        byType.set(row.type, bucket);
        // The status bar follows the category filter; the category bars deliberately don't.
        if (!filters.type || row.type === filters.type) stats[row.status] += n;
    }
    stats.total = stats.SENT + stats.FAILED + stats.PENDING;
    stats.retried = retried;
    stats.byType = [...byType.entries()]
        .map(([type, counts]) => ({ type, ...counts }))
        .sort((a, b) => b.total - a.total);

    const emails = await attachUsers(records);
    return { emails, filteredTotal, stats, filterUser };
}

function emptyStats(): EmailStats {
    return { total: 0, SENT: 0, FAILED: 0, PENDING: 0, retried: 0, byType: [] };
}

/** Resolves each email's account: the server owner first, else the account with that address. */
async function attachUsers(records: EmailRecord[]): Promise<AdminEmailRow[]> {
    const recipients = [
        ...new Set(records.filter((r) => !r.GameServer).map((r) => r.recipient.toLowerCase())),
    ];
    const byEmail = new Map<string, EmailUser>();
    if (recipients.length > 0) {
        const users = await prisma.user.findMany({
            where: {
                OR: recipients.map((email) => ({
                    email: { equals: email, mode: 'insensitive' as const },
                })),
            },
            select: { id: true, name: true, username: true, email: true, image: true },
        });
        for (const user of users) byEmail.set(user.email.toLowerCase(), user);
    }

    return records.map(({ GameServer, ...email }) => ({
        ...email,
        GameServer: GameServer ? { id: GameServer.id, name: GameServer.name } : null,
        user: GameServer?.user ?? byEmail.get(email.recipient.toLowerCase()) ?? null,
    }));
}

export function parseEmailFilters(params: Record<string, string | undefined>): EmailFilterState {
    const isEnum = <T extends Record<string, string>>(e: T, v?: string): v is T[keyof T] =>
        !!v && (Object.values(e) as string[]).includes(v);
    const page = Number(params.page);
    const range = params.range;

    return {
        userId: params.userId || undefined,
        status: isEnum(EmailStatus, params.status) ? params.status : undefined,
        type: isEnum(EmailType, params.type) ? params.type : undefined,
        range: range && range in EMAIL_RANGE_HOURS ? (range as EmailFilterState['range']) : 'all',
        search: params.search?.trim().slice(0, 200) || undefined,
        retried: params.retried === '1',
        page: Number.isInteger(page) && page > 0 ? page : 1,
    };
}

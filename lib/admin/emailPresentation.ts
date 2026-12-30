import type { EmailStatus, EmailType } from '@/app/client/generated/browser';

/** Shared by the server page and the client components of `/admin/emails`. */

export const EMAIL_PAGE_SIZE = 50;

export const EMAIL_RANGE_HOURS = {
    '24h': 24,
    '7d': 24 * 7,
    '30d': 24 * 30,
    '90d': 24 * 90,
} as const;

export type EmailRange = keyof typeof EMAIL_RANGE_HOURS | 'all';

export const EMAIL_RANGE_LABELS: Record<EmailRange, string> = {
    '24h': 'Last 24 hours',
    '7d': 'Last 7 days',
    '30d': 'Last 30 days',
    '90d': 'Last 90 days',
    all: 'All time',
};

export type EmailFilterState = {
    userId?: string;
    status?: EmailStatus;
    type?: EmailType;
    range: EmailRange;
    search?: string;
    retried: boolean;
    page: number;
};

export type EmailStatusCounts = Record<EmailStatus, number> & { total: number };

export type EmailStats = EmailStatusCounts & {
    retried: number;
    /** Per category, largest first. Ignores the category filter so every bar stays visible. */
    byType: (EmailStatusCounts & { type: EmailType })[];
};

export type EmailUser = {
    id: string;
    name: string;
    username: string | null;
    email: string;
    image: string | null;
};

/** The categories, grouped so the filter dropdown isn't one flat list of 21 enum values. */
export const EMAIL_TYPE_GROUPS: { label: string; types: EmailType[] }[] = [
    {
        label: 'Account',
        types: [
            'EMAIL_VERIFICATION',
            'REQUEST_PASSWORD_RESET',
            'PASSWORD_RESET_SUCCESS',
            'TWO_FACTOR_CREATED',
            'TWO_FACTOR_REMOVED',
            'TWO_FAKTOR_OPT_SEND',
        ],
    },
    {
        label: 'Game server',
        types: [
            'SERVER_BOOKING_CONFIRMATION',
            'FREE_SERVER_CREATED',
            'GAME_SERVER_EXPIRING_7_DAYS',
            'GAME_SERVER_EXPIRING_1_DAY',
            'GAME_SERVER_EXPIRED',
            'GAME_SERVER_DELETION_7_DAYS',
            'GAME_SERVER_DELETION_1_DAY',
            'GAME_SERVER_SUSPENDED',
            'GAME_SERVER_UNSUSPENDED',
        ],
    },
    { label: 'Billing', types: ['INVOICE', 'REFUND', 'WITHDRAWAL'] },
    {
        label: 'Support',
        types: ['SUPPORT_TICKET_CREATED', 'SUPPORT_TICKET_RESPONSE', 'SUPPORT_TICKET_RESOLVED'],
    },
];

const TYPE_LABEL_OVERRIDES: Partial<Record<EmailType, string>> = {
    TWO_FAKTOR_OPT_SEND: '2FA one-time code',
    TWO_FACTOR_CREATED: '2FA enabled',
    TWO_FACTOR_REMOVED: '2FA disabled',
    REQUEST_PASSWORD_RESET: 'Password reset request',
};

/** `GAME_SERVER_EXPIRING_7_DAYS` → `Game server expiring 7 days`. */
export function emailTypeLabel(type: EmailType): string {
    const override = TYPE_LABEL_OVERRIDES[type];
    if (override) return override;
    const words = type.toLowerCase().split('_');
    return [words[0][0].toUpperCase() + words[0].slice(1), ...words.slice(1)].join(' ');
}

export const EMAIL_STATUS_META: Record<
    EmailStatus,
    { label: string; dot: string; badge: string; text: string }
> = {
    SENT: {
        label: 'Sent',
        dot: 'bg-green-500',
        badge: 'bg-green-500/15 text-green-700 dark:text-green-400',
        text: 'text-green-600 dark:text-green-400',
    },
    PENDING: {
        label: 'Pending',
        dot: 'bg-amber-500',
        badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
        text: 'text-amber-600 dark:text-amber-400',
    },
    FAILED: {
        label: 'Failed',
        dot: 'bg-destructive',
        badge: 'bg-destructive/15 text-destructive',
        text: 'text-destructive',
    },
};

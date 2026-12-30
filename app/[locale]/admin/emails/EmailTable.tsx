'use client';

import React, { useState } from 'react';
import { ChevronRight, Paperclip } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getUserDisplayName } from '@/lib/auth/getUserDisplayName';
import { EMAIL_STATUS_META, emailTypeLabel } from '@/lib/admin/emailPresentation';
import type { AdminEmailRow } from '@/lib/admin/emails';
import EmailDetails from './EmailDetails';
import { formatEmailDate } from './format';

const COLUMN_COUNT = 9;

/** Dense table: one 32px line per email, click a row to expand its details underneath. */
export default function EmailTable({
    emails,
    hideUser,
    onFilterUser,
}: {
    emails: AdminEmailRow[];
    /** The list is already filtered to one user, so that column would repeat one name. */
    hideUser: boolean;
    onFilterUser: (userId: string) => void;
}) {
    const [expanded, setExpanded] = useState<number | null>(null);

    return (
        <div className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-xs">
                <thead className="sticky top-0 z-10 bg-muted/60 backdrop-blur">
                    <tr className="border-b text-left text-[10px] uppercase tracking-wide text-muted-foreground">
                        <th className="w-6" />
                        <th className="w-[6.75rem] px-2 py-1.5 font-medium">Created</th>
                        <th className="w-20 px-2 py-1.5 font-medium">Status</th>
                        <th className="w-44 px-2 py-1.5 font-medium">Category</th>
                        <th className="px-2 py-1.5 font-medium">Subject</th>
                        <th className="hidden w-52 px-2 py-1.5 font-medium xl:table-cell">
                            Recipient
                        </th>
                        {!hideUser && (
                            <th className="hidden w-36 px-2 py-1.5 font-medium md:table-cell">
                                User
                            </th>
                        )}
                        <th className="w-14 px-2 py-1.5 text-right font-medium">Retries</th>
                        <th className="hidden w-72 px-2 py-1.5 font-medium lg:table-cell">Error</th>
                    </tr>
                </thead>
                <tbody>
                    {emails.map((email) => {
                        const open = expanded === email.id;
                        const status = EMAIL_STATUS_META[email.status];
                        return (
                            <React.Fragment key={email.id}>
                                <tr
                                    onClick={() => setExpanded(open ? null : email.id)}
                                    className={cn(
                                        'h-8 cursor-pointer border-b border-border/60 hover:bg-accent/50',
                                        open && 'bg-accent/40',
                                        email.status === 'FAILED' &&
                                            !open &&
                                            'bg-destructive/[0.04]',
                                    )}
                                >
                                    <td className="pl-2">
                                        <ChevronRight
                                            className={cn(
                                                'h-3.5 w-3.5 text-muted-foreground transition-transform',
                                                open && 'rotate-90',
                                            )}
                                        />
                                    </td>
                                    <td className="whitespace-nowrap px-2 tabular-nums text-muted-foreground">
                                        {formatEmailDate(email.createdAt, true)}
                                    </td>
                                    <td className="px-2">
                                        <span className="inline-flex items-center gap-1.5">
                                            <span
                                                className={cn('h-2 w-2 rounded-full', status.dot)}
                                            />
                                            <span
                                                className={
                                                    email.status !== 'SENT'
                                                        ? status.text
                                                        : undefined
                                                }
                                            >
                                                {status.label}
                                            </span>
                                        </span>
                                    </td>
                                    <td
                                        className="truncate px-2 text-muted-foreground"
                                        title={email.type}
                                    >
                                        {emailTypeLabel(email.type)}
                                    </td>
                                    <td className="px-2">
                                        <span className="flex min-w-0 items-center gap-1">
                                            <span className="truncate" title={email.subject}>
                                                {email.subject}
                                            </span>
                                            {email.attachments.length > 0 && (
                                                <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />
                                            )}
                                        </span>
                                    </td>
                                    <td
                                        className="hidden truncate px-2 font-mono text-[11px] text-muted-foreground xl:table-cell"
                                        title={email.recipient}
                                    >
                                        {email.recipient}
                                    </td>
                                    {!hideUser && (
                                        <td className="hidden truncate px-2 md:table-cell">
                                            {email.user ? (
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onFilterUser(email.user!.id);
                                                    }}
                                                    title={`Only ${email.user.email}`}
                                                    className="max-w-full truncate hover:underline"
                                                >
                                                    {getUserDisplayName(email.user)}
                                                </button>
                                            ) : (
                                                <span className="text-muted-foreground/50">—</span>
                                            )}
                                        </td>
                                    )}
                                    <td
                                        className={cn(
                                            'px-2 text-right tabular-nums',
                                            email.retries > 0
                                                ? 'font-semibold text-amber-600 dark:text-amber-400'
                                                : 'text-muted-foreground/50',
                                        )}
                                    >
                                        {email.retries}
                                    </td>
                                    <td
                                        className="hidden truncate px-2 text-destructive lg:table-cell"
                                        title={email.errorText ?? undefined}
                                    >
                                        {email.errorText}
                                    </td>
                                </tr>
                                {open && (
                                    <tr className="border-b bg-muted/20">
                                        <td colSpan={COLUMN_COUNT}>
                                            <EmailDetails email={email} />
                                        </td>
                                    </tr>
                                )}
                            </React.Fragment>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

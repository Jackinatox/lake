'use client';

import React, { useEffect, useState } from 'react';
import { Check, Copy, Loader2, Paperclip } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { getUserDisplayName } from '@/lib/auth/getUserDisplayName';
import { getAdminEmailHtml } from '@/app/actions/emails/adminEmails';
import { emailTypeLabel } from '@/lib/admin/emailPresentation';
import type { AdminEmailRow } from '@/lib/admin/emails';
import { formatEmailDate } from './format';

/** The expanded part of a table row: every column, the error, the mailer response, a preview. */
export default function EmailDetails({ email }: { email: AdminEmailRow }) {
    const [html, setHtml] = useState<{ loading: boolean; value?: string | null; error?: string }>({
        loading: true,
    });

    // The body is the heavy column, so it is fetched only once a row is opened.
    useEffect(() => {
        let cancelled = false;
        getAdminEmailHtml(email.id)
            .then((value) => !cancelled && setHtml({ loading: false, value }))
            .catch(
                (error) =>
                    !cancelled &&
                    setHtml({
                        loading: false,
                        error: error instanceof Error ? error.message : 'Failed to load',
                    }),
            );
        return () => {
            cancelled = true;
        };
    }, [email.id]);

    const fields: [string, React.ReactNode][] = [
        ['ID', <CopyValue key="id" value={String(email.id)} />],
        ['Recipient', <CopyValue key="to" value={email.recipient} />],
        [
            'Category',
            <span key="type">
                {emailTypeLabel(email.type)}{' '}
                <span className="font-mono text-[10px] text-muted-foreground">{email.type}</span>
            </span>,
        ],
        ['User', email.user ? `${getUserDisplayName(email.user)} · ${email.user.email}` : '—'],
        [
            'Server',
            email.GameServer ? (
                <Link
                    key="server"
                    href={`/admin/gameservers?serverId=${email.GameServer.id}`}
                    className="text-primary underline underline-offset-2"
                >
                    {email.GameServer.name}
                </Link>
            ) : (
                '—'
            ),
        ],
        ['Retries', email.retries],
        ['Created', formatEmailDate(email.createdAt)],
        ['Sent at', formatEmailDate(email.sentAt)],
        ['Updated', formatEmailDate(email.updatedAt)],
        ['Expires', formatEmailDate(email.expiresAt)],
    ];

    return (
        <div className="grid gap-3 px-3 py-3 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
            <div className="min-w-0 space-y-3">
                <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
                    {fields.map(([label, value]) => (
                        <React.Fragment key={label}>
                            <dt className="text-muted-foreground">{label}</dt>
                            <dd className="min-w-0 break-words">{value}</dd>
                        </React.Fragment>
                    ))}
                </dl>

                {email.errorText && (
                    <Block title="Error" action={<CopyButton value={email.errorText} />}>
                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-destructive/30 bg-destructive/10 p-2 font-mono text-[11px] text-destructive">
                            {email.errorText}
                        </pre>
                    </Block>
                )}

                {email.nodeMailerResponse != null && (
                    <Block title="Mailer response">
                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border bg-background p-2 font-mono text-[11px]">
                            {JSON.stringify(email.nodeMailerResponse, null, 2)}
                        </pre>
                    </Block>
                )}

                {email.attachments.length > 0 && (
                    <Block title={`Attachments (${email.attachments.length})`}>
                        {email.attachments.map((a) => (
                            <div key={a.id} className="flex items-center gap-1.5 text-xs">
                                <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />
                                <span className="truncate font-mono">{a.filename}</span>
                                <span className="shrink-0 text-muted-foreground">
                                    {a.contentType}
                                </span>
                            </div>
                        ))}
                    </Block>
                )}
            </div>

            <Block title="Preview">
                {html.loading ? (
                    <div className="flex h-80 items-center justify-center rounded border bg-background">
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                    </div>
                ) : html.error ? (
                    <p className="text-xs text-destructive">{html.error}</p>
                ) : html.value ? (
                    // Empty sandbox: the stored HTML can't run scripts or reach the admin session.
                    <iframe
                        title={`Email ${email.id}`}
                        sandbox=""
                        srcDoc={html.value}
                        className="h-80 w-full rounded border bg-white"
                    />
                ) : (
                    <p className="text-xs text-muted-foreground">No content stored.</p>
                )}
            </Block>
        </div>
    );
}

function Block({
    title,
    action,
    children,
}: {
    title: string;
    action?: React.ReactNode;
    children: React.ReactNode;
}) {
    return (
        <div className="min-w-0 space-y-1">
            <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {title}
                </span>
                {action}
            </div>
            {children}
        </div>
    );
}

function CopyValue({ value }: { value: string }) {
    return (
        <span className="inline-flex max-w-full items-center gap-1 align-middle">
            <span className="truncate font-mono">{value}</span>
            <CopyButton value={value} />
        </span>
    );
}

function CopyButton({ value }: { value: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <button
            type="button"
            title="Copy"
            onClick={() => {
                navigator.clipboard.writeText(value);
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
            }}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        </button>
    );
}

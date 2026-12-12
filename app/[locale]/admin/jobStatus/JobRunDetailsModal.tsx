'use client';

import { useState, type ReactNode } from 'react';
import { useJobRunDetails } from '@/hooks/useJobsApi';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
    AlertCircle,
    CheckCircle2,
    ChevronRight,
    Clock,
    ExternalLink,
    Loader2,
    Server,
    User,
    XCircle,
    type LucideIcon,
} from 'lucide-react';
import { JobRunStatus, LogLevel } from '@/app/client/generated/browser';
import type { JobRunLog } from '@/types/jobs';
import { formatDistanceToNow, format } from 'date-fns';
import { getUserDisplayName } from '@/lib/auth/getUserDisplayName';
import { cn } from '@/lib/utils';
import { Link } from '@/i18n/navigation';

interface JobRunDetailsModalProps {
    runId: string | null;
    isOpen: boolean;
    onClose: () => void;
}

const STATUS_CONFIG: Record<
    JobRunStatus,
    { variant: 'default' | 'destructive' | 'secondary' | 'outline'; icon: LucideIcon }
> = {
    [JobRunStatus.RUNNING]: { variant: 'default', icon: Loader2 },
    [JobRunStatus.COMPLETED]: { variant: 'secondary', icon: CheckCircle2 },
    [JobRunStatus.FAILED]: { variant: 'destructive', icon: XCircle },
    [JobRunStatus.CANCELLED]: { variant: 'outline', icon: XCircle },
};

const LOG_LEVEL_STYLES: Record<
    LogLevel,
    { accent: string; badge: string; row?: string; label: string }
> = {
    [LogLevel.TRACE]: {
        accent: 'border-l-muted-foreground/30',
        badge: 'border-border bg-muted/60 text-muted-foreground',
        label: 'TRACE',
    },
    [LogLevel.INFO]: {
        accent: 'border-l-sky-500/70',
        badge: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-400',
        label: 'INFO',
    },
    [LogLevel.WARN]: {
        accent: 'border-l-amber-500',
        badge: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400',
        label: 'WARN',
    },
    [LogLevel.ERROR]: {
        accent: 'border-l-red-500',
        badge: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400',
        row: 'bg-red-500/[0.03] dark:bg-red-500/[0.06]',
        label: 'ERROR',
    },
    [LogLevel.FATAL]: {
        accent: 'border-l-red-700 dark:border-l-red-500',
        badge: 'border-red-600/40 bg-red-500/15 text-red-800 dark:text-red-300',
        row: 'bg-red-500/[0.06] dark:bg-red-500/10',
        label: 'FATAL',
    },
};

function formatDuration(startedAt: string, endedAt: string): string {
    const ms = Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime());
    if (ms < 1000) return `${ms}ms`;
    const totalSeconds = Math.round(ms / 1000);
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="flex gap-2">
            <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
            <span className="min-w-0 break-all font-mono text-foreground">{children}</span>
        </div>
    );
}

function LogEntryRow({ log }: { log: JobRunLog }) {
    const [expanded, setExpanded] = useState(false);
    const style = LOG_LEVEL_STYLES[log.level] ?? LOG_LEVEL_STYLES[LogLevel.TRACE];

    const hasDetails = log.details !== null && log.details !== undefined;
    const hasMetadata = Boolean(log.gameServer || log.user || log.component);
    const isLongMessage = log.message.includes('\n') || log.message.length > 90;
    const isExpandable = hasDetails || hasMetadata || isLongMessage;

    const createdDate = new Date(log.createdAt);
    const serverHref = log.gameServer
        ? `/admin/gameservers?${new URLSearchParams({
              ...(log.user ? { userId: log.user.id } : {}),
              serverId: log.gameServer.id,
          }).toString()}`
        : '';

    const toggleExpanded = () => {
        if (isExpandable) {
            setExpanded((value) => !value);
        }
    };

    return (
        <div
            className={cn(
                'border-l-2 border-b border-b-border/50 last:border-b-0',
                style.accent,
                style.row,
            )}
        >
            <div
                role={isExpandable ? 'button' : undefined}
                tabIndex={isExpandable ? 0 : undefined}
                aria-expanded={isExpandable ? expanded : undefined}
                onClick={isExpandable ? toggleExpanded : undefined}
                onKeyDown={
                    isExpandable
                        ? (e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  toggleExpanded();
                              }
                          }
                        : undefined
                }
                className={cn(
                    'flex min-h-8 items-center gap-2 px-2 py-1 text-xs transition-colors',
                    isExpandable ? 'cursor-pointer hover:bg-muted/60' : 'hover:bg-muted/30',
                )}
            >
                {isExpandable ? (
                    <ChevronRight
                        className={cn(
                            'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform',
                            expanded && 'rotate-90',
                        )}
                    />
                ) : (
                    <span className="w-3.5 shrink-0" aria-hidden="true" />
                )}

                <time
                    dateTime={createdDate.toISOString()}
                    title={format(createdDate, 'PPpp')}
                    className="w-[78px] shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums text-muted-foreground"
                >
                    {format(createdDate, 'HH:mm:ss.SSS')}
                </time>

                <span
                    className={cn(
                        'inline-flex w-12 shrink-0 items-center justify-center rounded border px-1 py-0.5 font-mono text-[10px] font-semibold uppercase leading-none',
                        style.badge,
                    )}
                >
                    {style.label}
                </span>

                <span className="min-w-0 flex-1 truncate text-foreground" title={log.message}>
                    {log.message}
                </span>

                <div className="hidden shrink-0 items-center gap-1 sm:flex">
                    {log.gameServer && (
                        <span
                            title={`Server: ${log.gameServer.name} (${log.gameServer.id})`}
                            className="inline-flex max-w-32 items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                        >
                            <Server className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">{log.gameServer.name}</span>
                        </span>
                    )}
                    {log.user && (
                        <span
                            title={`User: ${getUserDisplayName(log.user)} (${log.user.email})`}
                            className="inline-flex max-w-28 items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                        >
                            <User className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">{getUserDisplayName(log.user)}</span>
                        </span>
                    )}
                    {hasDetails && (
                        <span
                            title="Contains JSON details"
                            className="rounded border border-border bg-muted/40 px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
                        >
                            {'{}'}
                        </span>
                    )}
                </div>
            </div>

            {expanded && isExpandable && (
                <div className="space-y-2 border-t border-border/60 bg-muted/40 px-3 py-2 text-[11px] sm:pl-8">
                    <p className="whitespace-pre-wrap break-words font-mono text-foreground">
                        {log.message}
                    </p>

                    <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                        <DetailRow label="Time">{format(createdDate, 'PPpp')}</DetailRow>
                        <DetailRow label="Type">{log.type}</DetailRow>
                        {log.component && <DetailRow label="Component">{log.component}</DetailRow>}
                        {log.gameServer && (
                            <DetailRow label="Server">
                                <Link
                                    href={serverHref}
                                    className="underline underline-offset-2 hover:text-primary"
                                >
                                    {log.gameServer.name}
                                </Link>{' '}
                                <span className="text-muted-foreground">({log.gameServer.id})</span>
                            </DetailRow>
                        )}
                        {log.user && (
                            <DetailRow label="User">
                                <Link
                                    href={`/admin/gameservers?userId=${encodeURIComponent(log.user.id)}`}
                                    className="underline underline-offset-2 hover:text-primary"
                                >
                                    {getUserDisplayName(log.user)}
                                </Link>{' '}
                                <span className="text-muted-foreground">({log.user.email})</span>
                            </DetailRow>
                        )}
                    </div>

                    {hasDetails && (
                        <pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-[11px] leading-snug text-foreground">
                            {JSON.stringify(log.details, null, 2)}
                        </pre>
                    )}
                </div>
            )}
        </div>
    );
}

export function JobRunDetailsModal({ runId, isOpen, onClose }: JobRunDetailsModalProps) {
    const { data, error, isLoading } = useJobRunDetails(runId, isOpen);

    const statusConfig = data ? STATUS_CONFIG[data.status] : null;
    const StatusIcon = statusConfig?.icon;
    const logsViewerHref = data
        ? `/admin/logs?${new URLSearchParams({
              source: 'WORKER',
              jobRunId: data.id,
              range: 'ALL',
          }).toString()}`
        : null;

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
        >
            <DialogContent className="flex max-h-[90vh] w-[calc(100vw-2rem)] max-w-4xl flex-col gap-4 overflow-hidden">
                <DialogHeader className="shrink-0">
                    <DialogTitle>Job Run Details</DialogTitle>
                    <DialogDescription>
                        {runId ? (
                            <>
                                Run ID: <span className="font-mono text-xs">{runId}</span>
                            </>
                        ) : (
                            'No run selected'
                        )}
                    </DialogDescription>
                </DialogHeader>

                {isLoading && !data && (
                    <div className="flex items-center justify-center py-12">
                        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
                    </div>
                )}

                {error && (
                    <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                        <AlertCircle className="h-4 w-4 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}

                {data && statusConfig && StatusIcon && (
                    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
                        {/* Summary Strip */}
                        <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/40 p-3 md:grid-cols-4">
                            <div>
                                <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                    Status
                                </p>
                                <Badge variant={statusConfig.variant} className="gap-1">
                                    <StatusIcon
                                        className={cn(
                                            'h-3 w-3',
                                            data.status === JobRunStatus.RUNNING && 'animate-spin',
                                        )}
                                    />
                                    {data.status}
                                </Badge>
                            </div>
                            <div className="min-w-0">
                                <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                    Job Type
                                </p>
                                <p
                                    className="truncate font-mono text-xs font-medium text-foreground"
                                    title={data.jobType}
                                >
                                    {data.jobType}
                                </p>
                            </div>
                            <div>
                                <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                    Progress
                                </p>
                                <p className="text-sm font-medium tabular-nums text-foreground">
                                    {data.itemsProcessed}/{data.itemsTotal}
                                </p>
                            </div>
                            <div>
                                <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                    Failed
                                </p>
                                <p
                                    className={cn(
                                        'text-sm font-medium tabular-nums',
                                        data.itemsFailed > 0
                                            ? 'text-destructive'
                                            : 'text-foreground',
                                    )}
                                >
                                    {data.itemsFailed}
                                </p>
                            </div>
                        </div>

                        {/* Timing Information */}
                        <div className="grid grid-cols-1 gap-3 rounded-lg border border-border/70 bg-card/50 px-3 py-2.5 text-xs sm:grid-cols-2">
                            <div className="flex items-start gap-2">
                                <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                <div>
                                    <p className="text-muted-foreground">Started</p>
                                    <p className="font-medium text-foreground">
                                        {format(new Date(data.startedAt), 'PPpp')}
                                    </p>
                                    <p className="text-[11px] text-muted-foreground">
                                        {formatDistanceToNow(new Date(data.startedAt), {
                                            addSuffix: true,
                                        })}
                                    </p>
                                </div>
                            </div>
                            {data.endedAt && (
                                <div className="flex items-start gap-2">
                                    <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                    <div>
                                        <p className="text-muted-foreground">Ended</p>
                                        <p className="font-medium text-foreground">
                                            {format(new Date(data.endedAt), 'PPpp')}
                                        </p>
                                        <p className="text-[11px] text-muted-foreground">
                                            Duration: {formatDuration(data.startedAt, data.endedAt)}
                                        </p>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Error Message */}
                        {data.errorMessage && (
                            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3">
                                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-destructive">
                                    Error Message
                                </p>
                                <p className="text-sm text-foreground">{data.errorMessage}</p>
                                {data.errorStack && (
                                    <details className="mt-2">
                                        <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                                            Show stack trace
                                        </summary>
                                        <pre className="mt-2 max-h-60 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-[11px] leading-snug text-foreground">
                                            {data.errorStack}
                                        </pre>
                                    </details>
                                )}
                            </div>
                        )}

                        {/* Metadata */}
                        {data.metadata && (
                            <details className="rounded-lg border border-border bg-muted/20 px-3 py-2">
                                <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                                    Metadata
                                </summary>
                                <pre className="mt-2 max-h-60 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-[11px] leading-snug text-foreground">
                                    {JSON.stringify(data.metadata, null, 2)}
                                </pre>
                            </details>
                        )}

                        {/* Logs Section */}
                        <div>
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <h3 className="text-sm font-medium text-foreground">
                                        Logs ({data.logs.length})
                                    </h3>
                                    {data.status === JobRunStatus.RUNNING && (
                                        <Badge variant="outline" className="h-5 gap-1 text-[11px]">
                                            <Loader2 className="h-3 w-3 animate-spin" />
                                            Auto-refreshing
                                        </Badge>
                                    )}
                                </div>

                                {logsViewerHref && (
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        asChild
                                        className="h-7 gap-1.5 text-xs"
                                    >
                                        <Link href={logsViewerHref}>
                                            <ExternalLink className="h-3 w-3" />
                                            Open in Logs
                                        </Link>
                                    </Button>
                                )}
                            </div>

                            <div className="overflow-hidden rounded-md border border-border bg-background">
                                <div className="flex h-7 items-center gap-2 border-b border-border border-l-2 border-l-transparent bg-muted/50 px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                    <span className="w-3.5 shrink-0" />
                                    <span className="w-[78px] shrink-0">Time</span>
                                    <span className="w-12 shrink-0">Level</span>
                                    <span className="min-w-0 flex-1">Message</span>
                                    <span className="hidden shrink-0 sm:block">Context</span>
                                </div>

                                {data.logs.length > 0 ? (
                                    <div className="max-h-96 overflow-y-auto">
                                        {data.logs.map((log) => (
                                            <LogEntryRow key={log.id} log={log} />
                                        ))}
                                    </div>
                                ) : (
                                    <p className="py-8 text-center text-xs text-muted-foreground">
                                        No logs available
                                    </p>
                                )}
                            </div>
                        </div>
                    </div>
                )}
            </DialogContent>
        </Dialog>
    );
}

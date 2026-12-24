'use client';

import { RotateCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
    EMAIL_RANGE_LABELS,
    EMAIL_STATUS_META,
    emailTypeLabel,
    type EmailFilterState,
    type EmailStats,
    type EmailStatusCounts,
} from '@/lib/admin/emailPresentation';
import type { EmailStatus } from '@/app/client/generated/browser';
import type { EmailParamPatch } from './useEmailParams';

const STATUSES: EmailStatus[] = ['SENT', 'FAILED', 'PENDING'];
const MAX_CATEGORY_BARS = 8;

const nf = new Intl.NumberFormat('de-DE');
const pct = (part: number, total: number) =>
    total === 0 ? '0 %' : `${((part / total) * 100).toFixed(1).replace('.', ',')} %`;

/**
 * One stacked bar split by status. Segments are separated by a 2px gap and only the outer ends
 * are rounded; every segment has a tooltip with the exact count.
 */
function StackedBar({
    counts,
    scale,
    label,
    activeStatus,
    onSegment,
    className,
}: {
    counts: EmailStatusCounts;
    /** The value that fills the whole track — the largest bar, so bars compare by length. */
    scale: number;
    label: string;
    activeStatus?: EmailStatus;
    onSegment?: (status: EmailStatus) => void;
    className?: string;
}) {
    const segments = STATUSES.filter((s) => counts[s] > 0);
    return (
        <div
            className={cn('flex h-full gap-[2px]', className)}
            style={{ width: `${(counts.total / Math.max(scale, 1)) * 100}%` }}
        >
            {segments.map((status, i) => (
                <Tooltip key={status}>
                    <TooltipTrigger asChild>
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                onSegment?.(status);
                            }}
                            aria-label={`${label}: ${counts[status]} ${EMAIL_STATUS_META[status].label}`}
                            className={cn(
                                'h-full min-w-[3px] transition-opacity hover:opacity-80',
                                EMAIL_STATUS_META[status].dot,
                                i === 0 && 'rounded-l-[3px]',
                                i === segments.length - 1 && 'rounded-r-[3px]',
                                activeStatus && activeStatus !== status && 'opacity-30',
                            )}
                            style={{ flexGrow: counts[status], flexBasis: 0 }}
                        />
                    </TooltipTrigger>
                    <TooltipContent side="top" className="text-xs">
                        <div className="font-medium">{label}</div>
                        <div className="flex items-center gap-1.5">
                            <span
                                className={cn(
                                    'h-2 w-2 rounded-full',
                                    EMAIL_STATUS_META[status].dot,
                                )}
                            />
                            {EMAIL_STATUS_META[status].label}: {nf.format(counts[status])} (
                            {pct(counts[status], counts.total)})
                        </div>
                    </TooltipContent>
                </Tooltip>
            ))}
        </div>
    );
}

/**
 * The aggregate at the top of `/admin/emails`: the status split of the selection and one bar
 * per category. Both double as filters — click a segment, a legend entry or a category row.
 */
export default function EmailChart({
    stats,
    filters,
    setParams,
}: {
    stats: EmailStats;
    filters: EmailFilterState;
    setParams: (patch: EmailParamPatch) => void;
}) {
    const toggleStatus = (status: EmailStatus) =>
        setParams({ status: filters.status === status ? undefined : status });
    const toggleType = (type: string) =>
        setParams({ type: filters.type === type ? undefined : type });

    const shown = stats.byType.slice(0, MAX_CATEGORY_BARS);
    const hidden = stats.byType.slice(MAX_CATEGORY_BARS);
    const hiddenTotal = hidden.reduce((sum, t) => sum + t.total, 0);
    const maxCategory = stats.byType[0]?.total ?? 0;

    return (
        <TooltipProvider delayDuration={100}>
            <div className="grid gap-x-8 gap-y-3 rounded-md border bg-card px-3 py-2.5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                {/* Status */}
                <div className="min-w-0 space-y-2">
                    <div className="flex items-baseline justify-between gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                            Status
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                            <span className="font-semibold tabular-nums text-foreground">
                                {nf.format(stats.total)}
                            </span>{' '}
                            emails · {EMAIL_RANGE_LABELS[filters.range].toLowerCase()}
                        </span>
                    </div>
                    <div className="h-3 rounded-[3px] bg-muted">
                        {stats.total > 0 && (
                            <StackedBar
                                counts={stats}
                                scale={stats.total}
                                label="All emails"
                                activeStatus={filters.status}
                                onSegment={toggleStatus}
                            />
                        )}
                    </div>
                    <div className="flex flex-wrap gap-x-1 gap-y-1">
                        {STATUSES.map((status) => (
                            <button
                                key={status}
                                type="button"
                                onClick={() => toggleStatus(status)}
                                className={cn(
                                    'flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs hover:bg-accent',
                                    filters.status === status && 'bg-accent',
                                )}
                            >
                                <span
                                    className={cn(
                                        'h-2 w-2 rounded-full',
                                        EMAIL_STATUS_META[status].dot,
                                    )}
                                />
                                <span className="text-muted-foreground">
                                    {EMAIL_STATUS_META[status].label}
                                </span>
                                <span className="font-medium tabular-nums">
                                    {nf.format(stats[status])}
                                </span>
                                <span className="text-[10px] tabular-nums text-muted-foreground">
                                    {pct(stats[status], stats.total)}
                                </span>
                            </button>
                        ))}
                        <button
                            type="button"
                            onClick={() =>
                                setParams({ retried: filters.retried ? undefined : '1' })
                            }
                            className={cn(
                                'flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs hover:bg-accent',
                                filters.retried && 'bg-accent',
                            )}
                            title="Emails that needed more than one attempt"
                        >
                            <RotateCw className="h-3 w-3 text-muted-foreground" />
                            <span className="text-muted-foreground">Retried</span>
                            <span className="font-medium tabular-nums">
                                {nf.format(stats.retried)}
                            </span>
                        </button>
                    </div>
                </div>

                {/* Categories */}
                <div className="min-w-0">
                    <div className="mb-1 flex items-baseline justify-between">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                            By category
                        </span>
                        {hidden.length > 0 && (
                            <span className="text-[11px] text-muted-foreground">
                                +{hidden.length} more ({nf.format(hiddenTotal)})
                            </span>
                        )}
                    </div>
                    {shown.length === 0 ? (
                        <p className="py-2 text-xs text-muted-foreground">No emails.</p>
                    ) : (
                        <div className="grid gap-x-6 sm:grid-cols-2">
                            {shown.map((row) => {
                                const label = emailTypeLabel(row.type);
                                const active = filters.type === row.type;
                                return (
                                    <div
                                        key={row.type}
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => toggleType(row.type)}
                                        onKeyDown={(e) => e.key === 'Enter' && toggleType(row.type)}
                                        className={cn(
                                            'grid cursor-pointer grid-cols-[11.5rem_1fr_2.5rem] items-center gap-2 rounded px-1 py-[3px] hover:bg-accent/60',
                                            active && 'bg-accent',
                                            filters.type && !active && 'opacity-50',
                                        )}
                                        title={`${label} — click to filter`}
                                    >
                                        <span className="truncate text-[11px]">{label}</span>
                                        <div className="h-2">
                                            <StackedBar
                                                counts={row}
                                                scale={maxCategory}
                                                label={label}
                                                activeStatus={filters.status}
                                                onSegment={(status) =>
                                                    setParams({ type: row.type, status })
                                                }
                                            />
                                        </div>
                                        <span className="text-right text-[11px] tabular-nums text-muted-foreground">
                                            {nf.format(row.total)}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </TooltipProvider>
    );
}

'use client';

import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
    EMAIL_PAGE_SIZE,
    type EmailFilterState,
    type EmailStats,
    type EmailUser,
} from '@/lib/admin/emailPresentation';
import type { AdminEmailRow } from '@/lib/admin/emails';
import EmailChart from './EmailChart';
import EmailFilters from './EmailFilters';
import EmailTable from './EmailTable';
import { useEmailParams } from './useEmailParams';

type EmailLogProps = {
    emails: AdminEmailRow[];
    filteredTotal: number;
    stats: EmailStats;
    filters: EmailFilterState;
    filterUser: EmailUser | null;
};

export default function EmailLog({
    emails,
    filteredTotal,
    stats,
    filters,
    filterUser,
}: EmailLogProps) {
    const { setParams, pending } = useEmailParams();
    const pageCount = Math.max(1, Math.ceil(filteredTotal / EMAIL_PAGE_SIZE));
    const from = filteredTotal === 0 ? 0 : (filters.page - 1) * EMAIL_PAGE_SIZE + 1;
    const to = Math.min(filters.page * EMAIL_PAGE_SIZE, filteredTotal);
    const goTo = (page: number) => setParams({ page }, { keepPage: true });

    return (
        <div className={cn('space-y-2 transition-opacity', pending && 'opacity-60')}>
            <EmailChart stats={stats} filters={filters} setParams={setParams} />

            <div className="overflow-hidden rounded-md border bg-card">
                <div className="border-b p-2">
                    <EmailFilters filters={filters} filterUser={filterUser} setParams={setParams} />
                </div>

                {emails.length === 0 ? (
                    <p className="py-10 text-center text-xs text-muted-foreground">
                        No emails match these filters.
                    </p>
                ) : (
                    <EmailTable
                        emails={emails}
                        hideUser={!!filters.userId}
                        onFilterUser={(userId) => setParams({ userId })}
                    />
                )}

                <div className="flex h-9 items-center justify-between border-t px-3 text-[11px] text-muted-foreground">
                    <span className="tabular-nums">
                        {from}–{to} of {filteredTotal}
                    </span>
                    {pageCount > 1 && (
                        <div className="flex items-center gap-1">
                            <span className="mr-1 tabular-nums">
                                {filters.page} / {pageCount}
                            </span>
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-6 w-6"
                                disabled={filters.page <= 1}
                                onClick={() => goTo(filters.page - 1)}
                                aria-label="Previous page"
                            >
                                <ChevronLeft className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-6 w-6"
                                disabled={filters.page >= pageCount}
                                onClick={() => goTo(filters.page + 1)}
                                aria-label="Next page"
                            >
                                <ChevronRight className="h-3.5 w-3.5" />
                            </Button>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

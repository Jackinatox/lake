'use client';

import { useEffect, useState } from 'react';
import { Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
    Select,
    SelectContent,
    SelectGroup,
    SelectItem,
    SelectLabel,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import AdminUserPicker from '@/components/admin/AdminUserPicker';
import { useDebounce } from '@/hooks/use-debounce';
import {
    EMAIL_RANGE_LABELS,
    EMAIL_STATUS_META,
    EMAIL_TYPE_GROUPS,
    emailTypeLabel,
    type EmailFilterState,
    type EmailRange,
    type EmailUser,
} from '@/lib/admin/emailPresentation';
import { EmailStatus } from '@/app/client/generated/browser';
import type { EmailParamPatch } from './useEmailParams';

const ALL = 'all';

/** Label-free in the toolbar; the label stays for screen readers and as a hover hint. */
function Field({
    label,
    className,
    children,
}: {
    label: string;
    className?: string;
    children: React.ReactNode;
}) {
    return (
        <div className={className} title={label} aria-label={label} role="group">
            {children}
        </div>
    );
}

export default function EmailFilters({
    filters,
    filterUser,
    setParams,
}: {
    filters: EmailFilterState;
    filterUser: EmailUser | null;
    setParams: (patch: EmailParamPatch) => void;
}) {
    const [search, setSearch] = useState(filters.search ?? '');
    const debouncedSearch = useDebounce(search, 400);

    useEffect(() => {
        if ((filters.search ?? '') !== debouncedSearch.trim()) {
            setParams({ search: debouncedSearch.trim() || undefined });
        }
        // Only react to typing; the URL is the source of truth for everything else.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [debouncedSearch]);

    const activeCount = [
        filters.userId,
        filters.status,
        filters.type,
        filters.range !== 'all',
        filters.search,
        filters.retried,
    ].filter(Boolean).length;

    return (
        <div className="flex flex-wrap items-center gap-2">
            <Field label="Search" className="min-w-48 flex-1">
                <div className="relative">
                    <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Recipient, subject or error text…"
                        className="h-8 pl-8 text-xs"
                    />
                </div>
            </Field>

            <Field label="User" className="w-48">
                <AdminUserPicker
                    value={filters.userId}
                    selectedUser={filterUser}
                    onChange={(userId) => setParams({ userId })}
                />
            </Field>

            <Field label="Status" className="w-32">
                <Select
                    value={filters.status ?? ALL}
                    onValueChange={(v) => setParams({ status: v === ALL ? undefined : v })}
                >
                    <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={ALL} className="text-xs">
                            All statuses
                        </SelectItem>
                        {Object.values(EmailStatus).map((status) => (
                            <SelectItem key={status} value={status} className="text-xs">
                                <span className="flex items-center gap-2">
                                    <span
                                        className={`h-2 w-2 rounded-full ${EMAIL_STATUS_META[status].dot}`}
                                    />
                                    {EMAIL_STATUS_META[status].label}
                                </span>
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </Field>

            <Field label="Category" className="w-48">
                <Select
                    value={filters.type ?? ALL}
                    onValueChange={(v) => setParams({ type: v === ALL ? undefined : v })}
                >
                    <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={ALL} className="text-xs">
                            All categories
                        </SelectItem>
                        {EMAIL_TYPE_GROUPS.map((group) => (
                            <SelectGroup key={group.label}>
                                <SelectLabel className="text-[10px] uppercase tracking-wide">
                                    {group.label}
                                </SelectLabel>
                                {group.types.map((type) => (
                                    <SelectItem key={type} value={type} className="text-xs">
                                        {emailTypeLabel(type)}
                                    </SelectItem>
                                ))}
                            </SelectGroup>
                        ))}
                    </SelectContent>
                </Select>
            </Field>

            <Field label="Time range" className="w-36">
                <Select
                    value={filters.range}
                    onValueChange={(v) => setParams({ range: v === 'all' ? undefined : v })}
                >
                    <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {(Object.keys(EMAIL_RANGE_LABELS) as EmailRange[]).map((range) => (
                            <SelectItem key={range} value={range} className="text-xs">
                                {EMAIL_RANGE_LABELS[range]}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </Field>

            {activeCount > 0 && (
                <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={() => {
                        setSearch('');
                        setParams({
                            userId: undefined,
                            status: undefined,
                            type: undefined,
                            range: undefined,
                            search: undefined,
                            retried: undefined,
                        });
                    }}
                >
                    <X className="mr-1 h-3.5 w-3.5" />
                    Clear {activeCount} {activeCount === 1 ? 'filter' : 'filters'}
                </Button>
            )}
        </div>
    );
}

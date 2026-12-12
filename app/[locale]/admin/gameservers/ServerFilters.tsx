'use client';

import { useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import AdminUserPicker from '@/components/admin/AdminUserPicker';
import type { LogUserOption } from '@/app/actions/logs/getLogs';
import { useDebounce } from '@/hooks/use-debounce';
import { GameServerType } from '@/app/client/generated/enums';
import type { GameServerStatus } from '@/app/client/generated/enums';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
    CREATED_RANGE_KEYS,
    CREATED_RANGE_META,
    DEFAULT_CREATED_RANGE,
    DEFAULT_SUSPENSION_FILTER,
    STATUS_GROUPS,
    SUSPENSION_FILTER_KEYS,
    statusParam,
    SUSPENSION_FILTER_META,
} from '@/lib/gameserver/adminServers';
import { ChevronsUpDown, Search, X } from 'lucide-react';
import { ThemeImage } from '@/components/ui/theme-image';
import { cn } from '@/lib/utils';
import { STATUS_META, TYPE_META } from './presentation';
import type { ServerFilterState } from './types';
import { useServerParams } from './useServerParams';

type ServerFiltersProps = {
    filters: ServerFilterState;
    locations: { id: number; name: string }[];
    games: { id: number; name: string; slug: string; hasIcon: boolean }[];
    /** The user behind `filters.userId`, resolved server-side. */
    selectedUser: LogUserOption | null;
    /** Number of active filters; drives the clear-all button. */
    filterCount: number;
};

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
        <div className={cn('space-y-1', className)}>
            <span className="block text-[11px] font-medium text-muted-foreground">{label}</span>
            {children}
        </div>
    );
}

const ALL_STATUSES = STATUS_GROUPS.flatMap((group) => group.statuses);

/** No status param = everything except deleted servers. */
const DEFAULT_STATUSES = ALL_STATUSES.filter((status) => status !== 'DELETED');

const sameSet = (a: GameServerStatus[], b: GameServerStatus[]) =>
    a.length === b.length && a.every((status) => b.includes(status));

/** What the trigger says about a set of statuses — the group name when it is exactly one group. */
function statusSummary(statuses: GameServerStatus[]): string {
    if (statuses.length === 0) return 'All, excl. deleted';
    if (statuses.length === ALL_STATUSES.length) return 'All, incl. deleted';
    if (statuses.length === 1) return STATUS_META[statuses[0]].label;
    const group = STATUS_GROUPS.find((candidate) => sameSet(candidate.statuses, statuses));
    return group ? group.label : `${statuses.length} statuses`;
}

/**
 * Checkboxes in two groups (active / not active) instead of a single-choice select. The boxes
 * always show what is *visible*: with no param that is everything but deleted, so the default
 * view reads as checked boxes, not as an empty filter. Getting back to that set — or unticking
 * everything — drops the param again.
 */
function StatusFilter({
    statuses,
    onChange,
}: {
    statuses: GameServerStatus[];
    onChange: (statuses: GameServerStatus[]) => void;
}) {
    const visible = statuses.length ? statuses : DEFAULT_STATUSES;

    const apply = (next: GameServerStatus[]) =>
        onChange(next.length === 0 || sameSet(next, DEFAULT_STATUSES) ? [] : next);

    const toggle = (toggled: GameServerStatus[], checked: boolean) =>
        apply(
            checked
                ? [...new Set([...visible, ...toggled])]
                : visible.filter((status) => !toggled.includes(status)),
        );

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button
                    variant="outline"
                    role="combobox"
                    className="h-8 w-full justify-between px-3 text-xs font-normal"
                >
                    <span className="truncate">{statusSummary(statuses)}</span>
                    <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 opacity-50" />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-52 space-y-3 p-3" align="start">
                {STATUS_GROUPS.map((group) => {
                    const picked = group.statuses.filter((status) => visible.includes(status));
                    const groupState =
                        picked.length === group.statuses.length
                            ? true
                            : picked.length > 0
                              ? 'indeterminate'
                              : false;

                    return (
                        <div key={group.label} className="space-y-1.5">
                            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                                <Checkbox
                                    checked={groupState}
                                    className="data-[state=indeterminate]:bg-primary/40"
                                    onCheckedChange={(checked) =>
                                        toggle(group.statuses, checked === true)
                                    }
                                />
                                {group.label}
                            </label>
                            <div className="space-y-1.5 pl-6">
                                {group.statuses.map((status) => (
                                    <label
                                        key={status}
                                        className="flex cursor-pointer items-center gap-2 text-xs"
                                    >
                                        <Checkbox
                                            checked={visible.includes(status)}
                                            onCheckedChange={(checked) =>
                                                toggle([status], checked === true)
                                            }
                                        />
                                        <span
                                            className={cn(
                                                'h-2 w-2 shrink-0 rounded-full',
                                                STATUS_META[status].dot,
                                            )}
                                        />
                                        {STATUS_META[status].label}
                                    </label>
                                ))}
                            </div>
                        </div>
                    );
                })}
            </PopoverContent>
        </Popover>
    );
}

export default function ServerFilters({
    filters,
    locations,
    games,
    selectedUser,
    filterCount,
}: ServerFiltersProps) {
    const { setParams, clearAll, pending } = useServerParams();
    const inputRef = useRef<HTMLInputElement>(null);

    const [search, setSearch] = useState(filters.search ?? '');
    const debouncedSearch = useDebounce(search, 400);
    // What we last wrote to (or read from) the URL — keeps typing from fighting the router and
    // still lets an outside change, like "clear all", reset the box.
    const syncedSearch = useRef(filters.search ?? '');

    useEffect(() => {
        if (debouncedSearch === syncedSearch.current) return;
        syncedSearch.current = debouncedSearch;
        setParams({ search: debouncedSearch || undefined });
        // setParams is recreated each render; depending on it would push on every render
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [debouncedSearch]);

    useEffect(() => {
        const incoming = filters.search ?? '';
        if (incoming === syncedSearch.current) return;
        syncedSearch.current = incoming;
        setSearch(incoming);
    }, [filters.search]);

    // "/" jumps to the search box, the way it works in most log/console UIs
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== '/' || event.metaKey || event.ctrlKey) return;
            const target = event.target as HTMLElement | null;
            if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
            if (target?.isContentEditable) return;
            event.preventDefault();
            inputRef.current?.focus();
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, []);

    return (
        // The clear button rides in the same row as the fields and is only ever disabled,
        // never removed — a button that appears on the first filter would push the whole
        // page down a line.
        <div className={cn('flex items-end gap-2 transition-opacity', pending && 'opacity-60')}>
            {/* Widths follow the content, not an equal-column grid: only Search and Owner
                need room, so the whole bar stays on one line well below 1280px. */}
            {/* One line, grouped identity → what → state → when. Widths follow the
                content so the whole bar still fits above ~1250px. */}
            <div className="flex min-w-0 flex-1 flex-wrap items-end gap-x-2 gap-y-2">
                <Field label="Search" className="min-w-[140px] flex-1">
                    <div className="relative">
                        <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                            ref={inputRef}
                            placeholder="Name, id, PT id, owner…  ( / )"
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            maxLength={200}
                            className="h-8 pl-7 text-base md:text-xs"
                        />
                    </div>
                </Field>

                <Field label="Owner" className="w-40 shrink-0">
                    <AdminUserPicker
                        value={filters.userId}
                        selectedUser={selectedUser}
                        onChange={(userId) =>
                            // A server filter without its owner is meaningless
                            setParams({ userId, serverId: undefined })
                        }
                    />
                </Field>

                <Field label="Game" className="w-36 shrink-0">
                    <Select
                        value={filters.gameId ?? 'all'}
                        onValueChange={(value) =>
                            setParams({ gameId: value === 'all' ? undefined : value })
                        }
                    >
                        <SelectTrigger className="h-8 text-xs">
                            <SelectValue placeholder="All games" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all" className="text-xs">
                                All games
                            </SelectItem>
                            {games.map((game) => (
                                <SelectItem
                                    key={game.id}
                                    value={String(game.id)}
                                    className="text-xs"
                                >
                                    <span className="flex items-center gap-2">
                                        {game.hasIcon && (
                                            // Theme-less path: ThemeImage picks the light or
                                            // dark file — see docs/game-images.md
                                            <ThemeImage
                                                src={`games/icons/${game.slug}.webp`}
                                                alt=""
                                                width={16}
                                                height={16}
                                                className="h-4 w-4 shrink-0 rounded-[3px] object-contain"
                                            />
                                        )}
                                        {game.name}
                                    </span>
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </Field>

                <Field label="Location" className="w-28 shrink-0">
                    <Select
                        value={filters.locationId ?? 'all'}
                        onValueChange={(value) =>
                            setParams({ locationId: value === 'all' ? undefined : value })
                        }
                    >
                        <SelectTrigger className="h-8 text-xs">
                            <SelectValue placeholder="All locations" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all" className="text-xs">
                                All locations
                            </SelectItem>
                            {locations.map((location) => (
                                <SelectItem
                                    key={location.id}
                                    value={String(location.id)}
                                    className="text-xs"
                                >
                                    {location.name}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </Field>

                <Field label="Plan" className="w-24 shrink-0">
                    <Select
                        value={filters.type ?? 'all'}
                        onValueChange={(value) =>
                            setParams({ type: value === 'all' ? undefined : value })
                        }
                    >
                        <SelectTrigger className="h-8 text-xs">
                            <SelectValue placeholder="All" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all" className="text-xs">
                                All plans
                            </SelectItem>
                            {Object.values(GameServerType).map((type) => (
                                <SelectItem key={type} value={type} className="text-xs">
                                    {TYPE_META[type].label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </Field>

                <Field label="Status" className="w-36 shrink-0">
                    <StatusFilter
                        statuses={filters.statuses}
                        onChange={(statuses) => setParams({ status: statusParam(statuses) })}
                    />
                </Field>

                <Field label="Quarantine" className="w-44 shrink-0">
                    <div className="flex h-8 items-stretch gap-0.5 rounded-md border p-0.5">
                        {SUSPENSION_FILTER_KEYS.map((key) => {
                            const active =
                                (filters.suspension ?? DEFAULT_SUSPENSION_FILTER) === key;

                            return (
                                <button
                                    key={key}
                                    type="button"
                                    title={SUSPENSION_FILTER_META[key].hint}
                                    aria-pressed={active}
                                    onClick={() =>
                                        setParams({
                                            suspension:
                                                key === DEFAULT_SUSPENSION_FILTER ? undefined : key,
                                        })
                                    }
                                    className={cn(
                                        'flex-1 rounded px-1 py-1 text-[11px] transition-colors hover:bg-muted',
                                        active && 'bg-muted font-medium',
                                    )}
                                >
                                    {SUSPENSION_FILTER_META[key].label}
                                </button>
                            );
                        })}
                    </div>
                </Field>

                <Field label="Created" className="w-32 shrink-0">
                    <Select
                        value={filters.created ?? DEFAULT_CREATED_RANGE}
                        onValueChange={(value) =>
                            setParams({
                                created: value === DEFAULT_CREATED_RANGE ? undefined : value,
                            })
                        }
                    >
                        <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {CREATED_RANGE_KEYS.map((key) => (
                                <SelectItem key={key} value={key} className="text-xs">
                                    {CREATED_RANGE_META[key]}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </Field>
            </div>

            <Button
                variant="outline"
                size="sm"
                className="h-8 shrink-0 text-xs"
                disabled={filterCount === 0}
                onClick={clearAll}
                title="Remove every filter"
            >
                <X className="h-3.5 w-3.5" />
                Clear
            </Button>
        </div>
    );
}

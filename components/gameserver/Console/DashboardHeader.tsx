'use client';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { GameServer } from '@/models/gameServerModel';
import { ChevronDown, Gauge, Play, Power, RefreshCw, Skull } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { StatusIndicator } from './StatusIndicator';
import { ServerAddress } from './ServerAddress';
import GameInfo from '../settings/gameSpecific/info/GameInfo';
import { Link, usePathname } from '@/i18n/navigation';

interface DashboardHeaderProps {
    server: GameServer;
    ptApiKey: string;
    serverStatus: string | null;
    loading: boolean;
    isConnected: boolean;
    onPowerAction: (action: 'start' | 'stop' | 'restart' | 'kill') => void;
}

const POWER_BUTTON_CLASSES = {
    start: 'bg-emerald-600 text-white hover:bg-emerald-700 focus-visible:border-emerald-600 focus-visible:ring-emerald-600/30 dark:hover:bg-emerald-500',
    restart:
        'border-amber-500/60 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 hover:text-amber-800 focus-visible:border-amber-500 focus-visible:ring-amber-500/30 dark:border-amber-500/50 dark:bg-amber-500/15 dark:text-amber-400 dark:hover:bg-amber-500/25 dark:hover:text-amber-300',
    stop: 'border-red-500/60 bg-red-500/10 text-red-600 hover:bg-red-500/20 hover:text-red-700 focus-visible:border-red-500 focus-visible:ring-red-500/30 dark:border-red-500/50 dark:bg-red-500/15 dark:text-red-400 dark:hover:bg-red-500/25 dark:hover:text-red-300',
    kill: 'dark:bg-red-600 dark:text-white dark:hover:bg-red-500 dark:focus-visible:border-red-500 dark:focus-visible:ring-red-500/40',
} as const;

// Separate PowerControls component defined outside
interface PowerControlsProps {
    isRunning: boolean;
    isOffline: boolean;
    loading: boolean;
    serverStatus: string | null;
    onPowerAction: (action: 'start' | 'stop' | 'restart' | 'kill') => void;
}

function PowerControls({
    isRunning,
    isOffline,
    loading,
    serverStatus,
    onPowerAction,
}: PowerControlsProps) {
    const t = useTranslations('gameserver.dashboard.power');
    return (
        <>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="default"
                        size="icon"
                        aria-label={t('start')}
                        onClick={() => onPowerAction('start')}
                        disabled={
                            loading ||
                            isRunning ||
                            serverStatus === 'stopping' ||
                            serverStatus === 'starting'
                        }
                        className={cn('h-8 w-8', POWER_BUTTON_CLASSES.start)}
                    >
                        <Play className="h-4 w-4" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>{t('start')}</TooltipContent>
            </Tooltip>

            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="outline"
                        size="icon"
                        aria-label={t('restart')}
                        onClick={() => onPowerAction('restart')}
                        disabled={loading || isOffline}
                        className={cn('h-8 w-8', POWER_BUTTON_CLASSES.restart)}
                    >
                        <RefreshCw className="h-4 w-4" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>{t('restart')}</TooltipContent>
            </Tooltip>

            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="outline"
                        size="icon"
                        aria-label={t('stop')}
                        onClick={() => onPowerAction('stop')}
                        disabled={loading || isOffline}
                        className={cn('h-8 w-8', POWER_BUTTON_CLASSES.stop)}
                    >
                        <Power className="h-4 w-4" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>{t('stop')}</TooltipContent>
            </Tooltip>

            <AlertDialog>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <AlertDialogTrigger asChild>
                            <Button
                                variant="destructive"
                                size="icon"
                                aria-label={t('kill')}
                                disabled={loading || isOffline}
                                className={cn('h-8 w-8 ml-1.5', POWER_BUTTON_CLASSES.kill)}
                            >
                                <Skull className="h-4 w-4" />
                            </Button>
                        </AlertDialogTrigger>
                    </TooltipTrigger>
                    <TooltipContent>{t('kill')}</TooltipContent>
                </Tooltip>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{t('killConfirm.title')}</AlertDialogTitle>
                        <AlertDialogDescription>{t('killConfirm.description')}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>{t('killConfirm.cancel')}</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={() => onPowerAction('kill')}
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                            <Skull className="h-4 w-4 mr-2" />
                            {t('killConfirm.confirm')}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

// Separate MobilePowerDropdown component defined outside
interface MobilePowerDropdownProps {
    isRunning: boolean;
    isOffline: boolean;
    loading: boolean;
    serverStatus: string | null;
    onPowerAction: (action: 'start' | 'stop' | 'restart' | 'kill') => void;
}

function MobilePowerDropdown({
    isRunning,
    isOffline,
    loading,
    serverStatus,
    onPowerAction,
}: MobilePowerDropdownProps) {
    const t = useTranslations('gameserver.dashboard.power');
    const tDashboard = useTranslations('gameserver.dashboard');

    const isTransitioning = serverStatus === 'starting' || serverStatus === 'stopping';
    const primaryAction = isTransitioning ? 'kill' : isRunning ? 'stop' : 'start';
    const PrimaryIcon = isTransitioning ? Skull : isRunning ? Power : Play;
    const primaryVariant = isTransitioning ? 'destructive' : isRunning ? 'outline' : 'default';
    const primaryButtonClass = cn(
        'h-8 px-2 rounded-r-none border-r-0',
        POWER_BUTTON_CLASSES[primaryAction],
    );
    const chevronButtonClass = cn(
        'h-8 px-1 rounded-l-none',
        POWER_BUTTON_CLASSES[primaryAction],
        primaryVariant === 'outline'
            ? 'aria-expanded:bg-red-500/20 aria-expanded:text-red-700 dark:aria-expanded:bg-red-500/25 dark:aria-expanded:text-red-300'
            : 'border-l-white/25',
    );

    return (
        <AlertDialog>
            <div className="flex items-center">
                {isTransitioning ? (
                    <AlertDialogTrigger asChild>
                        <Button
                            variant={primaryVariant}
                            size="sm"
                            aria-label={t(primaryAction)}
                            className={primaryButtonClass}
                            disabled={loading}
                        >
                            <PrimaryIcon className="h-4 w-4" />
                        </Button>
                    </AlertDialogTrigger>
                ) : (
                    <Button
                        variant={primaryVariant}
                        size="sm"
                        aria-label={t(primaryAction)}
                        className={primaryButtonClass}
                        onClick={() => onPowerAction(primaryAction)}
                        disabled={loading}
                    >
                        <PrimaryIcon className="h-4 w-4" />
                    </Button>
                )}
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant={primaryVariant}
                            size="sm"
                            aria-label={tDashboard('serverControls')}
                            className={chevronButtonClass}
                        >
                            <ChevronDown className="h-3 w-3" />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        <DropdownMenuItem
                            onClick={() => onPowerAction('start')}
                            disabled={
                                loading ||
                                isRunning ||
                                serverStatus === 'stopping' ||
                                serverStatus === 'starting'
                            }
                            className="gap-2"
                        >
                            <Play className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                            {t('start')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            onClick={() => onPowerAction('restart')}
                            disabled={loading || isOffline}
                            className="gap-2"
                        >
                            <RefreshCw className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                            {t('restart')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            onClick={() => onPowerAction('stop')}
                            disabled={loading || isOffline}
                            className="gap-2"
                        >
                            <Power className="h-4 w-4 text-red-600 dark:text-red-400" />
                            {t('stop')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <AlertDialogTrigger asChild disabled={loading || isOffline}>
                            <DropdownMenuItem
                                className="gap-2 font-medium text-red-600 dark:text-red-400 focus:text-red-700 focus:bg-red-500/10 dark:focus:text-red-300 dark:focus:bg-red-500/20"
                                onSelect={(e) => e.preventDefault()}
                            >
                                <Skull className="h-4 w-4" />
                                {t('kill')}
                            </DropdownMenuItem>
                        </AlertDialogTrigger>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{t('killConfirm.title')}</AlertDialogTitle>
                    <AlertDialogDescription>{t('killConfirm.description')}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>{t('killConfirm.cancel')}</AlertDialogCancel>
                    <AlertDialogAction
                        onClick={() => onPowerAction('kill')}
                        className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    >
                        <Skull className="h-4 w-4 mr-2" />
                        {t('killConfirm.confirm')}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

/**
 * DashboardHeader - Responsive header bar for the gameserver dashboard
 *
 * Layout strategy:
 * - Mobile (<640px): Status dot + Power dropdown + Upgrade button (single row)
 * - Tablet (640-1024px): Server name (truncated) + Status + Address dropdown + Controls
 * - Desktop (>1024px): Full layout with all elements visible
 */
export function DashboardHeader({
    server,
    ptApiKey,
    serverStatus,
    loading,
    isConnected,
    onPowerAction,
}: DashboardHeaderProps) {
    const t = useTranslations();
    const pathname = usePathname();

    // Get allocation info
    const allocations = server.relationships.allocations.data.map((a) => a.attributes);
    const hasAllocation = allocations.length > 0;

    const isOffline = serverStatus === 'unknown' || serverStatus === 'offline' || !isConnected;
    const isRunning = serverStatus === 'running';

    return (
        <Card className="sticky top-16 z-20 shadow-sm bg-background/95 backdrop-blur supports-backdrop-filter:bg-background/80">
            <CardContent className="p-1 sm:p-2 md:p-3">
                {/* Mobile Layout: Status dot + controls + upgrade */}
                <div className="flex md:hidden items-center justify-between gap-1">
                    {/* Left: Status indicator + server name (truncated) */}
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <h1 className="text-xs font-semibold truncate">{server.name}</h1>
                        <StatusIndicator state={serverStatus} size="sm" showTooltip />
                    </div>

                    {/* Right: Power dropdown + Upgrade */}
                    <div className="flex items-center gap-1 shrink-0">
                        {hasAllocation && (
                            <ServerAddress
                                gameSlug={server.gameSlug}
                                allocations={allocations}
                                compact
                            />
                        )}
                        <MobilePowerDropdown
                            isRunning={isRunning}
                            isOffline={isOffline}
                            loading={loading}
                            serverStatus={serverStatus}
                            onPowerAction={onPowerAction}
                        />
                        <Button asChild variant="outline" size="sm" className="h-8 px-2">
                            <Link href={`${pathname}/upgrade`}>
                                <Gauge className="h-4 w-4" />
                            </Link>
                        </Button>
                    </div>
                </div>

                {/* Tablet/Desktop Layout */}
                <div className="hidden md:flex items-center justify-between gap-2">
                    {/* Left section: Server name + Status */}
                    <div className="flex items-center gap-2 min-w-0 shrink">
                        <h1 className="text-sm font-bold truncate">{server.name}</h1>
                        {/* Status label - hidden on smaller screens to give name more space */}
                        <div className="hidden lg:block shrink-0">
                            <StatusIndicator
                                state={serverStatus}
                                showLabel
                                size="sm"
                                showTooltip={false}
                            />
                        </div>
                        {/* Status dot only on medium screens */}
                        <div className="lg:hidden shrink-0">
                            <StatusIndicator
                                state={serverStatus}
                                showLabel={false}
                                size="sm"
                                showTooltip
                            />
                        </div>
                    </div>

                    {/* Center section: Address + Game Info (flexible width) */}
                    <div className="flex items-center gap-2 flex-1 justify-center min-w-0">
                        {/* Game Info - hidden on smaller tablets */}
                        <div className="hidden lg:block shrink-0 text-sm">
                            <GameInfo server={server} apiKey={ptApiKey} />
                        </div>

                        {/* Server Address */}
                        {hasAllocation ? (
                            <ServerAddress
                                gameSlug={server.gameSlug}
                                allocations={allocations}
                            />
                        ) : (
                            <span className="text-sm text-muted-foreground">
                                {t('gameserver.dashboard.noAllocation')}
                            </span>
                        )}
                    </div>

                    {/* Right section: Power controls + Upgrade (fixed width, never wraps) */}
                    <div className="flex items-center gap-1 shrink-0">
                        {/* Power buttons - show at lg breakpoint */}
                        <div className="hidden lg:flex items-center gap-1">
                            <PowerControls
                                isRunning={isRunning}
                                isOffline={isOffline}
                                loading={loading}
                                serverStatus={serverStatus}
                                onPowerAction={onPowerAction}
                            />
                        </div>

                        {/* Power dropdown for medium screens */}
                        <div className="lg:hidden">
                            <MobilePowerDropdown
                                isRunning={isRunning}
                                isOffline={isOffline}
                                loading={loading}
                                serverStatus={serverStatus}
                                onPowerAction={onPowerAction}
                            />
                        </div>

                        {/* Upgrade button - matches power button height */}
                        <Button asChild variant="outline" size="sm" className="h-8 px-2 text-xs">
                            <Link href={`${pathname}/upgrade`}>
                                {t('gameserver.dashboard.header.upgrade')}
                            </Link>
                        </Button>
                    </div>
                </div>
            </CardContent>
        </Card>
    );
}

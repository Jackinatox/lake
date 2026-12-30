'use client';

import { EggFeature } from '@/app/client/generated/browser';
import DynamicFeatures from '@/components/gameserver/features/DynamicFeatures';
import { Card, CardContent } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useServerWebSocket } from '@/hooks/useServerWebSocket';
import { formatMilliseconds } from '@/lib/formatTime';
import { GameServer } from '@/models/gameServerModel';
import {
    ArrowDownToLine,
    ArrowUpFromLine,
    Clock,
    Cpu,
    HardDrive,
    MemoryStickIcon,
    Zap,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import dynamic from 'next/dynamic';
import { formatBytes, formatMBToGiB } from '@/lib/GlobalFunctions/ptResourceLogic';
import { formatVCores } from '@/lib/GlobalFunctions/formatVCores';
import BackupManager from '../BackupManager/BackupManager';
import { ConnectionStatusBanner } from '../ConnectionStatusBanner';
import { TabsComponent } from '../GameserverTabs';
import GameServerSettings from '../settings/GameServerSettings';
import GameInfo from '../settings/gameSpecific/info/GameInfo';
import ConsoleV2 from './ConsoleV2';
import { DashboardHeader } from './DashboardHeader';
import DebugPanel from './DebugPanel';
import CPUChart from './graphs/CPUChart';
import RAMChart from './graphs/RAMChart';
import NetworkManager from '../settings/NetworkManager/NetworkManager';
import GameConfigAttentionDot from '../gameConfig/GameConfigAttentionDot';
import GameConfigTab from '../gameConfig/GameConfigTab';
import { getGameConfig } from '../gameConfig/registry';
import { DEFAULT_FILE_UPLOAD_MAX_SIZE_MB } from '@/app/GlobalConstants';

interface serverProps {
    server: GameServer;
    ptApiKey: string;
    features: EggFeature[];
    maxUploadFileSizeMB?: number;
}

/**
 * GameDashboard - Main dashboard content (WebSocketProvider is in ServerLoader)
 */
function GameDashboard({
    server,
    ptApiKey,
    features,
    maxUploadFileSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
}: serverProps) {
    return (
        <>
            <GameDashboardContent
                server={server}
                ptApiKey={ptApiKey}
                features={features}
                maxUploadFileSizeMB={maxUploadFileSizeMB}
            />
            <DynamicFeatures features={features} />
        </>
    );
}

/**
 * GameDashboardContent - Inner component that consumes WebSocket context via hooks
 */
function GameDashboardContent({
    server,
    ptApiKey,
    features,
    maxUploadFileSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
}: serverProps) {
    const isMobile = useIsMobile();
    const gameConfig = getGameConfig(server.gameSlug);

    // WebSocket hooks - replacing the old useWebSocket hook
    const {
        isConnected,
        serverStatus,
        stats: serverStats,
        initialContentLoaded,
        sendPowerAction,
    } = useServerWebSocket();
    const t = useTranslations();

    // Wrapper function for power actions
    const handlePowerAction = (action: 'start' | 'stop' | 'restart' | 'kill') =>
        sendPowerAction(action);

    const loading = !isConnected && !initialContentLoaded;
    // Compact Mobile Stats Component - all info in one card
    const MobileStatsCard = (
        <Card className="md:hidden border-0 shadow-sm">
            <CardContent className="py-2 px-3">
                {/* Resource bars row */}
                <div className="grid grid-cols-3 gap-2 mb-2">
                    {/* CPU */}
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <div className="flex items-center gap-1">
                                <Cpu className="h-3 w-3 text-blue-500" />
                                <span className="text-muted-foreground">CPU</span>
                            </div>
                            <span className="font-medium tabular-nums">
                                {loading
                                    ? '—'
                                    : `${(((serverStats?.cpu_absolute ?? 0) / server.limits.cpu) * 100).toFixed(0)}%`}
                            </span>
                        </div>
                        <Progress
                            value={((serverStats?.cpu_absolute ?? 0) / server.limits.cpu) * 100}
                            className="bg-blue-500/20 [&>div]:bg-blue-500 [&>div]:rounded-full h-1.5"
                        />
                    </div>

                    {/* RAM */}
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <div className="flex items-center gap-1">
                                <MemoryStickIcon className="h-3 w-3 text-purple-500" />
                                <span className="text-muted-foreground">RAM</span>
                            </div>
                            <span className="font-medium tabular-nums">
                                {loading ? '—' : `${serverStats?.formated_memory}`}
                            </span>
                        </div>
                        <Progress
                            value={Math.min(
                                ((serverStats?.memory_bytes ?? 0) /
                                    (server.limits.memory * 1024 * 1024)) *
                                    100,
                                100,
                            )}
                            className="bg-purple-500/20 [&>div]:bg-purple-500 [&>div]:rounded-full h-1.5"
                        />
                    </div>

                    {/* Disk */}
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <div className="flex items-center gap-1">
                                <HardDrive className="h-3 w-3 text-emerald-500" />
                                <span className="text-muted-foreground">Disk</span>
                            </div>
                            <span className="font-medium tabular-nums">
                                {loading ? '—' : `${serverStats?.formated_disk}`}
                            </span>
                        </div>
                        <Progress
                            value={Math.min(
                                ((serverStats?.disk_bytes ?? 0) /
                                    (server.limits.disk * 1024 * 1024)) *
                                    100,
                                100,
                            )}
                            className="bg-emerald-500/20 [&>div]:bg-emerald-500 [&>div]:rounded-full h-1.5"
                        />
                    </div>
                </div>

                {/* Bottom row: Uptime + Network */}
                <div className="flex items-center justify-between text-xs border-t pt-2">
                    <div className="flex items-center gap-3">
                        <div className="flex items-center gap-1">
                            <Clock className="h-3 w-3 text-cyan-500" />
                            <span className="font-medium tabular-nums">
                                {loading
                                    ? '—'
                                    : formatMilliseconds(serverStats?.uptime_seconds ?? 0)}
                            </span>
                        </div>
                        <div className="flex items-center gap-1 text-muted-foreground">
                            <GameInfo server={server} apiKey={ptApiKey} />
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <div className="flex items-center gap-1">
                            <ArrowDownToLine className="h-3 w-3 text-emerald-500" />
                            <span className="tabular-nums">
                                {loading ? '—' : formatBytes(serverStats?.network?.rx_bytes ?? 0)}
                            </span>
                        </div>
                        <div className="flex items-center gap-1">
                            <ArrowUpFromLine className="h-3 w-3 text-blue-500" />
                            <span className="tabular-nums">
                                {loading ? '—' : formatBytes(serverStats?.network?.tx_bytes ?? 0)}
                            </span>
                        </div>
                    </div>
                </div>
            </CardContent>
        </Card>
    );

    // Desktop Sidebar component - charts + compact stats
    const DesktopSidebar = (
        <>
            {/* CPU Chart */}
            <Card className="border-0 shadow-sm">
                <CardContent className="p-2 md:p-3">
                    <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                            <Cpu className="h-4 w-4 text-blue-500" />
                            <span className="text-sm font-medium">CPU</span>
                        </div>
                        <span className="text-sm font-medium tabular-nums">
                            {(((serverStats?.cpu_absolute || 0) / server.limits.cpu) * 100).toFixed(
                                0,
                            )}
                            %/{formatVCores(server.limits.cpu / 100)}
                        </span>
                    </div>
                    <CPUChart
                        newData={{
                            cpu_absolute:
                                ((serverStats?.cpu_absolute || 0) / server.limits.cpu) * 100,
                        }}
                        cpuLimit={server.limits.cpu / 100}
                    />
                </CardContent>
            </Card>

            {/* RAM Chart */}
            <Card className="border-0 shadow-sm">
                <CardContent className="p-2 md:p-3">
                    <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                            <MemoryStickIcon className="h-4 w-4 text-purple-500" />
                            <span className="text-sm font-medium">RAM</span>
                        </div>
                        <span className="text-sm font-medium tabular-nums">
                            {formatBytes(serverStats?.memory_bytes || 0)}/
                            {formatBytes((server.limits.memory || 0) * 1024 * 1024)}
                        </span>
                    </div>
                    <RAMChart
                        newData={{
                            memory_bytes: (serverStats?.memory_bytes || 0) / 1024 / 1024 / 1024,
                        }}
                        memoryLimit={server.limits.memory / 1024}
                    />
                </CardContent>
            </Card>

            {/* Compact Stats Card - Disk, Network, Uptime, Game Info */}
            <Card className="border-0 shadow-sm">
                <CardContent className="p-3 space-y-2">
                    {/* Disk */}
                    <div className="flex items-center justify-between text-sm">
                        <div className="flex items-center gap-2">
                            <HardDrive className="h-3.5 w-3.5 text-emerald-500" />
                            <span>Disk</span>
                        </div>
                        <span className="font-medium tabular-nums">
                            {loading
                                ? '—'
                                : `${formatBytes(serverStats?.disk_bytes ?? 0)}/${formatMBToGiB(server.limits.disk)}`}
                        </span>
                    </div>
                    <Progress
                        value={
                            ((serverStats?.disk_bytes ?? 0) / (server.limits.disk * 1024 * 1024)) *
                            100
                        }
                        className="bg-emerald-500/20 [&>div]:bg-emerald-500 [&>div]:rounded-full h-1.5"
                    />

                    {/* Network */}
                    <div className="flex items-center justify-between text-sm pt-1">
                        <div className="flex items-center gap-2">
                            <Zap className="h-3.5 w-3.5 text-amber-500" />
                            <span>Network</span>
                        </div>
                        <div className="flex items-center gap-2 text-xs">
                            <span className="flex items-center gap-1">
                                <ArrowDownToLine className="h-3 w-3 text-emerald-500" />
                                {loading ? '—' : formatBytes(serverStats?.network?.rx_bytes ?? 0)}
                            </span>
                            <span className="flex items-center gap-1">
                                <ArrowUpFromLine className="h-3 w-3 text-blue-500" />
                                {loading ? '—' : formatBytes(serverStats?.network?.tx_bytes ?? 0)}
                            </span>
                        </div>
                    </div>

                    {/* Uptime */}
                    <div className="flex items-center justify-between text-sm pt-1">
                        <div className="flex items-center gap-2">
                            <Clock className="h-3.5 w-3.5 text-cyan-500" />
                            <span>{t('gameserver.dashboard.uptime')}</span>
                        </div>
                        <span className="font-medium tabular-nums">
                            {loading ? '—' : formatMilliseconds(serverStats?.uptime_seconds ?? 0)}
                        </span>
                    </div>
                </CardContent>
            </Card>
        </>
    );

    const ConsoleComponent = (
        <Card className="border-0 shadow-sm w-full min-w-0 p-0 h-full">
            <CardContent className="h-full p-0 md:p-0">
                <ConsoleV2 />
            </CardContent>
        </Card>
    );

    // Charts are now integrated into DesktopSidebar

    return (
        <TooltipProvider>
            <div className="space-y-3">
                {/* Connection Status Banner - shows when disconnected/reconnecting */}
                <ConnectionStatusBanner />

                {/* New Responsive Header */}
                <DashboardHeader
                    server={server}
                    ptApiKey={ptApiKey}
                    serverStatus={serverStatus}
                    loading={loading}
                    isConnected={isConnected}
                    onPowerAction={handlePowerAction}
                />
                {/* Mobile Stats Card */}
                {isMobile && MobileStatsCard}
                {/* Main Content Grid */}
                <div className="grid grid-cols-1 gap-3 md:grid-cols-12 items-stretch">
                    {/* Main Content Area - Tabs */}
                    <div className="w-full md:col-span-8 min-w-0 h-full">
                        <TabsComponent
                            consoleComponent={ConsoleComponent}
                            fileManagerComponent={
                                <LazyFileManager
                                    server={server}
                                    apiKey={ptApiKey}
                                    maxUploadFileSizeMB={maxUploadFileSizeMB}
                                />
                            }
                            backupManagerComponent={
                                <BackupManager server={server} apiKey={ptApiKey} />
                            }
                            settingsComponent={
                                <GameServerSettings server={server} apiKey={ptApiKey} />
                            }
                            networkControlComponent={
                                <NetworkManager server={server} apiKey={ptApiKey} />
                            }
                            configComponent={
                                gameConfig && (
                                    <GameConfigTab
                                        module={gameConfig}
                                        server={server}
                                        apiKey={ptApiKey}
                                    />
                                )
                            }
                            configTab={gameConfig?.tab}
                            configAttention={
                                gameConfig?.useAttention && (
                                    <GameConfigAttentionDot
                                        useAttention={gameConfig.useAttention}
                                        server={server}
                                        apiKey={ptApiKey}
                                    />
                                )
                            }
                        />
                    </div>

                    {/* Desktop Sidebar - Charts + Stats */}
                    {!isMobile && (
                        <aside className="md:col-span-4 flex flex-col gap-3">
                            {DesktopSidebar}
                        </aside>
                    )}
                </div>
            </div>

            <DebugPanel data={{ server, ptApiKey, features }} />
        </TooltipProvider>
    );
}

const LazyFileManager = dynamic(() => import('../FileManager/FileManager'), {
    loading: () => (
        <div
            role="status"
            aria-busy="true"
            className="p-4 w-full border rounded-md shadow-sm bg-background/50 animate-pulse"
        >
            <div className="text-sm text-muted-foreground">Loading file manager…</div>
        </div>
    ),
    ssr: false,
});

export default GameDashboard;

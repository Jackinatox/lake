'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { WebSocketProvider } from '@/contexts/WebSocketContext';
import { invalidatePTEnv, refetchPTEnv } from '@/hooks/usePTEnv';
import { useConnectionState } from '@/hooks/useServerWebSocket';
import { useRouter } from '@/i18n/navigation';
import { GameServer } from '@/models/gameServerModel';
import { Check, Loader2, Monitor, Wifi } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import GameDashboard from './Console/gameDashboard';
import {
    clearPendingReinstall,
    getPendingReinstallStartedAt,
    hasPendingReinstall,
    on as onServerEvent,
} from './serverEvents';
import { GameServerType } from '@/app/client/generated/enums';
import { EggFeature } from '@/app/client/generated/browser';
import { GameConfig } from '@/models/config';
import ModpackFeedbackCard from './feedback/ModpackFeedbackCard';
import { DEFAULT_FILE_UPLOAD_MAX_SIZE_MB } from '@/app/GlobalConstants';

export interface ModpackFeedbackProps {
    modpackId: string;
    modpackVersion: string;
    locale: string;
}

export interface ServerLoaderProps {
    ptServerId: string;
    ptApiKey: string;
    baseUrl: string;
    initialServer: {
        egg_id: number;
        gameSlug: string;
        gameConfig: GameConfig;
        type: GameServerType;
        expires: Date;
        defaultStartCommand: string;
        startupCommand: string;
    };
    features: EggFeature[];
    maxUploadFileSizeMB?: number;
    modpackFeedback?: ModpackFeedbackProps;
}

const POLL_INTERVAL_MS = 2000;
const FETCH_TIMEOUT_MS = 10000;
// How long to keep polling for Pterodactyl to report is_installing=true after a queued
// reinstall/game change before treating it as already completed and refreshing once.
const PENDING_REINSTALL_START_GRACE_MS = 20000;

export default function ServerLoader({
    ptServerId,
    ptApiKey,
    baseUrl,
    initialServer,
    features,
    maxUploadFileSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
    modpackFeedback,
}: ServerLoaderProps) {
    const [server, setServer] = useState<GameServer | null>(null);
    const [isInstalling, setIsInstalling] = useState(false);
    const [isPendingReinstall, setIsPendingReinstall] = useState(() =>
        hasPendingReinstall(ptServerId),
    );
    const [isRestoring, setIsRestoring] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const t = useTranslations();
    const router = useRouter();
    // Always holds the newest SSR initialServer props so an in-flight pre-refresh fetch
    // cannot overwrite updated fields delivered by router.refresh().
    const initialServerRef = useRef(initialServer);
    const isMountedRef = useRef(true);
    // The in-flight request, shared by every caller so the poller and the event listeners
    // never stack parallel requests while the panel is slow or down.
    const inFlightRef = useRef<Promise<void> | null>(null);
    // Tracks whether Pterodactyl has actually been observed reporting is_installing=true for
    // the current server, distinguishing "waiting for queued install to start" from an
    // active install completing (true -> false).
    const observedInstallingRef = useRef(false);

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
        };
    }, []);

    const doFetchServerData = useCallback(async () => {
        try {
            const response = await fetch(`${baseUrl}/api/client/servers/${ptServerId}`, {
                method: 'GET',
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                headers: {
                    Authorization: `Bearer ${ptApiKey}`,
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                },
            });

            if (!response.ok) {
                if (!isMountedRef.current) return;
                if (response.status === 403 || response.status === 404) {
                    setError(t('gameserver.serverNotFoundAccess'));
                } else {
                    setError(t('gameserver.failedFetch'));
                }
                return;
            }

            const data = await response.json();
            if (!isMountedRef.current) return;

            const serverData = data.attributes;
            const latestInitialServer = initialServerRef.current;

            // Merge with latest SSR server data
            const updatedServer: GameServer = {
                ...serverData,
                egg_id: latestInitialServer.egg_id,
                gameSlug: latestInitialServer.gameSlug,
                gameConfig: latestInitialServer.gameConfig,
                type: latestInitialServer.type,
                expires: latestInitialServer.expires,
                defaultStartCommand: latestInitialServer.defaultStartCommand,
                startupCommand: latestInitialServer.startupCommand,
            };

            const nextIsInstalling = !!serverData.is_installing;
            setServer(updatedServer);
            setIsInstalling(nextIsInstalling);
            setIsRestoring(serverData.status === 'restoring_backup');
            setError(null);

            if (nextIsInstalling) {
                if (!observedInstallingRef.current) {
                    invalidatePTEnv(ptServerId);
                    observedInstallingRef.current = true;
                }
                clearPendingReinstall(ptServerId);
                setIsPendingReinstall(false);
            } else if (observedInstallingRef.current) {
                observedInstallingRef.current = false;
                clearPendingReinstall(ptServerId);
                setIsPendingReinstall(false);
                void refetchPTEnv(ptServerId, ptApiKey);
                router.refresh();
            } else {
                const pendingStartedAt = getPendingReinstallStartedAt(ptServerId);
                if (pendingStartedAt === null) {
                    setIsPendingReinstall(false);
                } else if (Date.now() - pendingStartedAt >= PENDING_REINSTALL_START_GRACE_MS) {
                    clearPendingReinstall(ptServerId);
                    setIsPendingReinstall(false);
                    void refetchPTEnv(ptServerId, ptApiKey);
                    router.refresh();
                }
            }
        } catch (err) {
            if (!isMountedRef.current) return;
            console.error('Error fetching server data:', err);
            setError(t('gameserver.errorLoading'));
        } finally {
            if (isMountedRef.current) {
                setLoading(false);
            }
        }
    }, [baseUrl, ptApiKey, ptServerId, router, t]);

    const fetchServerData = useCallback(() => {
        if (!inFlightRef.current) {
            inFlightRef.current = doFetchServerData().finally(() => {
                inFlightRef.current = null;
            });
        }
        return inFlightRef.current;
    }, [doFetchServerData]);

    useEffect(() => {
        fetchServerData();
    }, [fetchServerData]);

    // Sync refreshed SSR initialServer fields into ref and client state immediately when
    // router.refresh() delivers updated gameConfig / egg_id / startupCommand props.
    useEffect(() => {
        initialServerRef.current = initialServer;
        setServer((prev) =>
            prev
                ? {
                      ...prev,
                      egg_id: initialServer.egg_id,
                      gameSlug: initialServer.gameSlug,
                      gameConfig: initialServer.gameConfig,
                      type: initialServer.type,
                      expires: initialServer.expires,
                      defaultStartCommand: initialServer.defaultStartCommand,
                      startupCommand: initialServer.startupCommand,
                  }
                : prev,
        );
    }, [initialServer]);

    // Listen for manual restore/reinstall start/stop events from other components
    useEffect(() => {
        const offStart = onServerEvent('restore_started', (p) => {
            if (p?.serverId === ptServerId) {
                setIsRestoring(true);
                setLoading(false);
            }
        });

        const offStop = onServerEvent('restore_stopped', (p) => {
            if (p?.serverId === ptServerId) {
                // re-fetch immediately to pick up final state
                fetchServerData();
            }
        });

        const offReinstallStart = onServerEvent('reinstall_started', (p) => {
            if (p?.serverId === ptServerId) {
                // Keep polling until Pterodactyl reports is_installing=true (or the grace window
                // expires) so an early poll cannot treat a not-yet-started install as finished.
                invalidatePTEnv(ptServerId);
                observedInstallingRef.current = false;
                setIsPendingReinstall(true);
                setLoading(false);
            }
        });

        const offReinstallStop = onServerEvent('reinstall_stopped', (p) => {
            if (p?.serverId === ptServerId) {
                setIsPendingReinstall(false);
                // re-fetch immediately to pick up final state
                fetchServerData();
            }
        });

        return () => {
            offStart();
            offStop();
            offReinstallStart();
            offReinstallStop();
        };
    }, [fetchServerData, ptServerId]);

    // Refresh while installing, waiting for a queued reinstall to start, or restoring: the next
    // request is only scheduled once the previous one has finished (or failed), so a slow panel
    // never gets parallel requests.
    useEffect(() => {
        if (!isInstalling && !isPendingReinstall && !isRestoring) return;

        let stopped = false;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;

        const poll = async () => {
            await fetchServerData();
            if (!stopped) timeoutId = setTimeout(poll, POLL_INTERVAL_MS);
        };
        timeoutId = setTimeout(poll, POLL_INTERVAL_MS);

        return () => {
            stopped = true;
            clearTimeout(timeoutId);
        };
    }, [fetchServerData, isInstalling, isPendingReinstall, isRestoring]);

    if (error) {
        return (
            <div className="min-h-[60vh] pt-[20vh]">
                <Card className="w-full max-w-md mx-auto">
                    <CardHeader>
                        <CardTitle className="text-destructive">{t('gameserver.error')}</CardTitle>
                        <CardDescription>{error}</CardDescription>
                    </CardHeader>
                </Card>
            </div>
        );
    }

    if ((isInstalling || isPendingReinstall) && server) {
        return (
            <div className="min-h-[60vh] pt-[20vh]">
                <Card className="w-full max-w-md mx-auto">
                    <CardHeader>
                        <CardTitle className="flex items-center gap-2">
                            <Loader2 className="h-5 w-5 animate-spin" />
                            {t('gameserver.installation.title')}
                        </CardTitle>
                        <CardDescription>
                            {t.rich('gameserver.installation.description', {
                                serverName: server.name,
                                strong: (children) => <strong>{children}</strong>,
                            })}
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        <div className="space-y-2 text-sm text-muted-foreground">
                            <p>• {t('gameserver.installation.step1')}</p>
                            <p>• {t('gameserver.installation.step2')}</p>
                            <p>• {t('gameserver.installation.step3')}</p>
                        </div>
                    </CardContent>
                </Card>
            </div>
        );
    }

    if (isRestoring && server) {
        return (
            <div className="min-h-[60vh] pt-[20vh]">
                <Card className="w-full max-w-md mx-auto">
                    <CardHeader>
                        <CardTitle className="flex items-center gap-2">
                            <Loader2 className="h-5 w-5 animate-spin" />
                            {t('gameserver.restore.title')}
                        </CardTitle>
                        <CardDescription>
                            {t.rich('gameserver.restore.description', {
                                serverName: server.name,
                                strong: (children) => <strong>{children}</strong>,
                            })}
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        <div className="space-y-2 text-sm text-muted-foreground">
                            <p>• {t('gameserver.restore.step1')}</p>
                            <p>• {t('gameserver.restore.step2')}</p>
                            <p>• {t('gameserver.restore.step3')}</p>
                        </div>
                    </CardContent>
                </Card>
            </div>
        );
    }

    if (!server) {
        if (loading) {
            return <LoadingCard serverName={null} />;
        }
        return (
            <div className="min-h-[60vh] pt-[20vh]">
                <Card className="w-full max-w-md mx-auto">
                    <CardHeader>
                        <CardTitle className="text-destructive">
                            {t('gameserver.serverNotFound')}
                        </CardTitle>
                        <CardDescription>{t('gameserver.serverNotFoundDesc')}</CardDescription>
                    </CardHeader>
                </Card>
            </div>
        );
    }

    // Wrap in WebSocketProvider so both the gate and the dashboard share the connection
    return (
        <WebSocketProvider serverId={server.identifier} apiKey={ptApiKey} debug>
            <WebSocketGate
                server={server}
                ptApiKey={ptApiKey}
                features={features}
                loading={loading}
                maxUploadFileSizeMB={maxUploadFileSizeMB}
                modpackFeedback={modpackFeedback}
            />
        </WebSocketProvider>
    );
}

/**
 * Shows the loading screen until the WebSocket connection is established,
 * then renders the dashboard.
 */
function WebSocketGate({
    server,
    ptApiKey,
    features,
    loading: dataLoading,
    maxUploadFileSizeMB,
    modpackFeedback,
}: {
    server: GameServer;
    ptApiKey: string;
    features: EggFeature[];
    loading: boolean;
    maxUploadFileSizeMB: number;
    modpackFeedback?: ModpackFeedbackProps;
}) {
    const { isConnected, isLoading: wsLoading } = useConnectionState();
    const [hasConnected, setHasConnected] = useState(false);

    useEffect(() => {
        if (isConnected) setHasConnected(true);
    }, [isConnected]);

    // Only show the loading card for the initial connection, not reconnects
    if (!hasConnected && (dataLoading || (!isConnected && wsLoading))) {
        return <LoadingCard serverName={server.name} />;
    }

    return (
        <div className="max-w-screen-2xl mx-auto">
            <GameDashboard
                server={server}
                ptApiKey={ptApiKey}
                features={features}
                maxUploadFileSizeMB={maxUploadFileSizeMB}
            />
            {modpackFeedback && (
                <div className="mt-2.5">
                    <ModpackFeedbackCard
                        ptGameServerId={server.identifier}
                        modpackId={modpackFeedback.modpackId}
                        modpackVersion={modpackFeedback.modpackVersion}
                        locale={modpackFeedback.locale}
                    />
                </div>
            )}
        </div>
    );
}

/**
 * Enhanced loading card that shows server info and step progress.
 */
function LoadingCard({ serverName }: { serverName: string | null }) {
    const t = useTranslations();

    const dataReady = serverName !== null;

    return (
        <div className="min-h-[60vh] pt-[20vh]">
            <Card className="w-full max-w-md mx-auto">
                <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                        <Loader2 className="h-5 w-5 animate-spin" />
                        {serverName ? `Connecting to ${serverName}` : t('gameserver.loading')}
                    </CardTitle>
                </CardHeader>
                <CardContent>
                    <div className="space-y-3 text-sm">
                        <LoadingStep
                            icon={<Monitor className="h-4 w-4" />}
                            label={t('gameserver.loadingSteps.fetchingData')}
                            done={dataReady}
                        />
                        <LoadingStep
                            icon={<Wifi className="h-4 w-4" />}
                            label={t('gameserver.loadingSteps.connecting')}
                            done={false}
                            active={dataReady}
                        />
                    </div>
                </CardContent>
            </Card>
        </div>
    );
}

function LoadingStep({
    icon,
    label,
    done,
    active,
}: {
    icon: React.ReactNode;
    label: string;
    done: boolean;
    active?: boolean;
}) {
    return (
        <div
            className={`flex items-center gap-3 ${done ? 'text-foreground' : active ? 'text-muted-foreground' : 'text-muted-foreground/50'}`}
        >
            {done ? <Check className="h-4 w-4 text-emerald-500" /> : icon}
            <span>{label}</span>
            {!done && active && <Loader2 className="h-3 w-3 animate-spin ml-auto" />}
        </div>
    );
}

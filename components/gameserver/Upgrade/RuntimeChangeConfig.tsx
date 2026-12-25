'use client';

import {
    changeServerWithRuntimeAction,
    type RuntimeChangeError,
} from '@/app/actions/upgrade/runtimeChange';
import { Euro } from '@/components/Euro';
import ResourceTierSelector from '@/components/order/ResourceTierSelector';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Slider } from '@/components/ui/slider';
import { toast } from '@/hooks/use-toast';
import { useRouter } from '@/i18n/navigation';
import { formatVCores } from '@/lib/GlobalFunctions/formatVCores';
import { DAY_MS, hardwareBounds, quoteRuntimeChange, type ServerSpec } from '@/lib/upgrade/pricing';
import { tierBlockers, type ServerUsage, type TierBlocker } from '@/lib/upgrade/tierEligibility';
import type { PerformanceGroup, ResourceTierDisplay } from '@/models/prisma';
import { Info, RotateCcw } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useMemo, useRef, useState } from 'react';
import { ChangeRow, gib } from './UpgradeHardwareConfig';

interface RuntimeChangeConfigProps {
    serverId: string;
    location: PerformanceGroup;
    current: ServerSpec;
    currentTier: ResourceTierDisplay;
    tiers: ResourceTierDisplay[];
    usage: ServerUsage | null;
    remainingMs: number;
    /** Current expiry, ISO */
    expiresAt: string;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Free change without Stripe: downgrade, or rebalance CPU/RAM/tier (e.g. less RAM for more
 * CPU). The remaining value is kept and the expiry moves by whole days, always rounded down
 * (`quoteRuntimeChange`, the same function `changeServerWithRuntimeAction` uses). The user has
 * to accept the new expiry explicitly. See docs/server-upgrade.md.
 */
export function RuntimeChangeConfig({
    serverId,
    location,
    current,
    currentTier,
    tiers,
    usage,
    remainingMs,
    expiresAt,
}: RuntimeChangeConfigProps) {
    const t = useTranslations('upgrade');
    const tr = useTranslations('upgrade.runtimeChange');
    const tTier = useTranslations('order.resourceTier');
    const format = useFormatter();
    const router = useRouter();
    const bounds = hardwareBounds(location);

    const [cpuPercent, setCpuPercent] = useState(current.cpuPercent);
    const [ramMb, setRamMb] = useState(current.ramMb);
    const [tierId, setTierId] = useState<number>(currentTier.id);
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [accepted, setAccepted] = useState(false);
    const [loading, setLoading] = useState(false);
    const applying = useRef(false);

    const blockersByTier = useMemo(
        () =>
            new Map<number, TierBlocker[]>(
                tiers.map((tier) => [tier.id, tierBlockers(tier, currentTier, usage)]),
            ),
        [tiers, currentTier, usage],
    );
    const blockerText = (blockers: TierBlocker[]) =>
        blockers
            .map((b) => {
                switch (b.kind) {
                    case 'unavailable':
                        return tTier('unavailable');
                    case 'usageUnknown':
                        // Explained once in the box below the tiers
                        return null;
                    case 'disk':
                        return t('usage.blockDisk', { used: gib(b.usedMb) });
                    case 'backups':
                        return t('usage.blockBackups', { count: b.used });
                    case 'ports':
                        return t('usage.blockPorts', { count: b.used });
                }
            })
            .filter(Boolean)
            .join(' · ');
    const unavailableReasons = Object.fromEntries(
        tiers
            .filter((tier) => (blockersByTier.get(tier.id) ?? []).length > 0)
            .map((tier) => [tier.id, blockerText(blockersByTier.get(tier.id)!)]),
    );
    const someTierBlockedByUsage = [...blockersByTier.values()].some((list) =>
        list.some((b) => b.kind === 'disk' || b.kind === 'backups' || b.kind === 'ports'),
    );

    const selectedTier = tiers.find((tier) => tier.id === tierId) ?? currentTier;
    const selectedTierBlocked = unavailableReasons[selectedTier.id] !== undefined;

    // Priced against a fixed clock (remainingMs was taken once on the server) so the server
    // render and the client agree; the action recomputes it and never applies a worse result.
    const quote = useMemo(
        () =>
            quoteRuntimeChange({
                pf: location,
                current,
                target: {
                    cpuPercent,
                    ramMb,
                    tierId: selectedTier.id,
                    tierPriceCents: selectedTier.priceCents,
                },
                currentExpires: new Date(Math.max(0, remainingMs)),
                now: new Date(0),
            }),
        [location, current, cpuPercent, ramMb, selectedTier, remainingMs],
    );

    const oldExpiry = new Date(expiresAt);
    const newExpiry = new Date(oldExpiry.getTime() + quote.deltaDays * DAY_MS);
    const formatDate = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short' });
    const lostHours = Math.floor(quote.lostMs / HOUR_MS);
    const tierLabel = (tier: ResourceTierDisplay) =>
        tier.name?.trim() || `${tier.diskMB / 1024} GiB`;
    const deltaLabel =
        quote.deltaDays === 0
            ? tr('deltaNone')
            : tr(quote.deltaDays > 0 ? 'deltaPlus' : 'deltaMinus', {
                  days: Math.abs(quote.deltaDays),
              });
    const deltaClass =
        quote.deltaDays > 0
            ? 'text-emerald-700 dark:text-emerald-400'
            : quote.deltaDays < 0
              ? 'text-amber-700 dark:text-amber-400'
              : '';

    // Only CPU and RAM need a restart to apply (`powerAfterUpgrade`)
    const restartNeeded = cpuPercent !== current.cpuPercent || ramMb !== current.ramMb;
    const canApply = !loading && !selectedTierBlocked && quote.status === 'OK';

    const errorMessage = (error: RuntimeChangeError) => {
        switch (error) {
            case 'PREVIOUS_UPGRADE_PENDING':
                return tr('error.pending');
            case 'PREVIOUS_UPGRADE_FAILED':
                return tr('error.previousFailed');
            case 'TOO_LITTLE_TIME':
                return tr('status.tooLittleTime');
            case 'QUOTE_CHANGED':
                return tr('error.quoteChanged');
            case 'TIER_BLOCKED':
                return tr('error.tierBlocked');
            case 'REFUND_PENDING':
                return tr('error.refundPending');
            case 'APPLY_FAILED':
                return tr('error.applyFailed');
            default:
                return tr('error.notAllowed');
        }
    };

    const closeConfirm = () => {
        setConfirmOpen(false);
        setAccepted(false);
    };

    const handleApply = async () => {
        // A double click fires again before `loading` disables the button: the second request
        // would be refused and show an error although the change worked.
        if (applying.current) return;
        applying.current = true;
        setLoading(true);
        try {
            const result = await changeServerWithRuntimeAction({
                ptServerId: serverId,
                cpuPercent,
                ramMb,
                resourceTierId: selectedTier.id,
                acceptedDeltaDays: quote.deltaDays,
                basedOn: {
                    expiresAt: oldExpiry,
                    cpuPercent: current.cpuPercent,
                    ramMb: current.ramMb,
                    resourceTierId: currentTier.id,
                },
            });
            if (!result.success) {
                toast({
                    title: tr('error.title'),
                    description: errorMessage(result.error),
                    variant: 'destructive',
                });
                // A changed quote means the page shows stale numbers: load fresh ones.
                if (result.error === 'QUOTE_CHANGED') router.refresh();
                return;
            }
            toast({
                title: tr('success.title'),
                description: tr(
                    result.restartsIfRunning
                        ? 'success.descriptionRestarted'
                        : 'success.description',
                    { date: formatDate(new Date(result.newExpiresAt)) },
                ),
            });
            router.push(`/gameserver/${serverId}`);
            router.refresh();
        } catch (error) {
            console.error('Runtime change failed:', error);
            toast({
                title: tr('error.title'),
                description: tr('error.notAllowed'),
                variant: 'destructive',
            });
        } finally {
            applying.current = false;
            setLoading(false);
            closeConfirm();
        }
    };

    const statusMessage = (() => {
        switch (quote.status) {
            case 'NO_CHANGE':
                return tr('status.noChange');
            case 'EXPIRED':
                return tr('status.expired');
            case 'TOO_LITTLE_TIME':
                return tr('status.tooLittleTime');
            default:
                return null;
        }
    })();

    const applyButton = (className: string) => (
        <Button
            className={className}
            size="lg"
            disabled={!canApply}
            onClick={() => setConfirmOpen(true)}
        >
            {tr('button')}
        </Button>
    );

    return (
        <div className="flex flex-col min-h-[calc(100dvh-4rem)]">
            <div className="flex flex-col lg:grid lg:grid-cols-3 gap-4 lg:gap-6">
                <div className="lg:col-span-2 order-2 lg:order-1">
                    <Card className="shadow-lg">
                        <CardHeader className="pb-3 md:pb-4">
                            <CardTitle className="text-lg sm:text-xl">
                                {t('config.title')}
                            </CardTitle>
                            <p className="text-sm text-muted-foreground">{tr('intro')}</p>
                        </CardHeader>
                        <CardContent className="space-y-6 md:pt-0">
                            {/* CPU */}
                            <div className="space-y-3">
                                <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1">
                                    <div className="flex items-baseline gap-2">
                                        <span className="text-base sm:text-lg font-semibold">
                                            {formatVCores(cpuPercent / 100)}
                                        </span>
                                        <span className="text-xs text-muted-foreground">
                                            {t('config.currently', {
                                                value: formatVCores(current.cpuPercent / 100),
                                            })}
                                        </span>
                                    </div>
                                    <div className="text-xs sm:text-sm text-muted-foreground">
                                        <Euro
                                            cents={location.cpu.pricePerCore}
                                            unit={t('config.cpu.price-suffix')}
                                        />
                                    </div>
                                </div>
                                <Slider
                                    value={[cpuPercent / 100]}
                                    min={bounds.cpuMinPercent / 100}
                                    max={bounds.cpuMaxPercent / 100}
                                    step={1}
                                    onValueChange={(v) => setCpuPercent(Math.round(v[0] * 100))}
                                />
                                <div className="flex justify-between text-xs text-muted-foreground">
                                    <span>{bounds.cpuMinPercent / 100}</span>
                                    <span>{bounds.cpuMaxPercent / 100}</span>
                                </div>
                            </div>

                            {/* RAM */}
                            <div className="space-y-3">
                                <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1">
                                    <div className="flex items-baseline gap-2">
                                        <span className="text-base sm:text-lg font-semibold">
                                            {ramMb / 1024} {t('config.ram.label-suffix')}
                                        </span>
                                        <span className="text-xs text-muted-foreground">
                                            {t('config.currently', {
                                                value: `${current.ramMb / 1024} GiB`,
                                            })}
                                        </span>
                                    </div>
                                    <div className="text-xs sm:text-sm text-muted-foreground">
                                        <Euro
                                            cents={location.ram.pricePerGb}
                                            unit={t('config.ram.price-suffix')}
                                        />
                                    </div>
                                </div>
                                <Slider
                                    value={[ramMb / 1024]}
                                    min={bounds.ramMinMb / 1024}
                                    max={bounds.ramMaxMb / 1024}
                                    step={0.5}
                                    onValueChange={(v) => setRamMb(Math.round(v[0] * 1024))}
                                />
                                <div className="flex justify-between text-xs text-muted-foreground">
                                    <span>{bounds.ramMinMb / 1024} GiB</span>
                                    <span>{bounds.ramMaxMb / 1024} GiB</span>
                                </div>
                            </div>

                            {/* Resource tier */}
                            <div className="space-y-3">
                                <h3 className="text-sm font-medium">{t('config.resource-tier')}</h3>
                                <ResourceTierSelector
                                    tiers={tiers}
                                    selectedId={selectedTier.id}
                                    onSelect={setTierId}
                                    persistedTierId={currentTier.id}
                                    unavailableReasons={unavailableReasons}
                                />
                                {usage && (
                                    <p className="text-xs text-muted-foreground">
                                        {t('usage.current', {
                                            disk: gib(usage.diskUsageMb),
                                            backups: usage.backupCount,
                                            ports: usage.allocationCount,
                                        })}
                                    </p>
                                )}
                                {(someTierBlockedByUsage || !usage) && (
                                    <div className="flex gap-2 rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
                                        <Info className="h-4 w-4 shrink-0" />
                                        <p className="leading-4">
                                            {usage
                                                ? t('usage.smallerTierHint')
                                                : t('usage.unknownHint')}
                                        </p>
                                    </div>
                                )}
                            </div>
                        </CardContent>
                    </Card>
                </div>

                <div className="order-1 lg:order-2">
                    <div className="lg:sticky lg:top-[86px]">
                        <Card className="shadow-lg border-2 border-primary/20">
                            <CardHeader className="pb-3 md:pb-4">
                                <CardTitle className="text-lg sm:text-xl">{tr('title')}</CardTitle>
                            </CardHeader>
                            <CardContent className="space-y-4 text-sm md:pt-0">
                                <dl className="space-y-1">
                                    <ChangeRow
                                        label="vCPU"
                                        from={formatVCores(current.cpuPercent / 100)}
                                        to={formatVCores(cpuPercent / 100)}
                                    />
                                    <ChangeRow
                                        label="RAM"
                                        from={`${current.ramMb / 1024} GiB`}
                                        to={`${ramMb / 1024} GiB`}
                                    />
                                    <ChangeRow
                                        label={t('config.resource-tier')}
                                        from={tierLabel(currentTier)}
                                        to={tierLabel(selectedTier)}
                                    />
                                </dl>

                                {quote.status === 'OK' && (
                                    <div className="space-y-1 border-t pt-3">
                                        <div className="flex justify-between gap-3">
                                            <span className="text-muted-foreground">
                                                {tr('dailyPrice')}
                                            </span>
                                            <span className="text-right tabular-nums">
                                                <Euro cents={quote.currentDailyCents} /> →{' '}
                                                <Euro cents={quote.targetDailyCents} />
                                            </span>
                                        </div>
                                        <div className="flex justify-between gap-3">
                                            <span className="text-muted-foreground">
                                                {tr('runsUntil')}
                                            </span>
                                            <span className="text-right">
                                                {quote.deltaDays !== 0 ? (
                                                    <>
                                                        <span className="block text-muted-foreground line-through">
                                                            {formatDate(oldExpiry)}
                                                        </span>
                                                        <span className="font-medium">
                                                            {formatDate(newExpiry)}
                                                        </span>
                                                    </>
                                                ) : (
                                                    formatDate(oldExpiry)
                                                )}
                                                <span className="block text-xs text-muted-foreground">
                                                    {tr('roundedNote', { hours: lostHours })}
                                                </span>
                                            </span>
                                        </div>
                                        <div className="flex justify-between gap-3">
                                            <span className="text-muted-foreground">
                                                {tr('delta')}
                                            </span>
                                            <span
                                                className={`font-medium tabular-nums ${deltaClass}`}
                                            >
                                                {deltaLabel}
                                            </span>
                                        </div>
                                    </div>
                                )}

                                {statusMessage && (
                                    <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
                                        {statusMessage}
                                    </p>
                                )}

                                {restartNeeded && (
                                    <div className="flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
                                        <RotateCcw className="h-4 w-4 shrink-0" />
                                        <p className="leading-4 font-medium">
                                            {tr('restartWarning')}
                                        </p>
                                    </div>
                                )}
                            </CardContent>
                            <CardFooter className="border-t pt-4 bg-muted/20 flex flex-col gap-3 font-semibold">
                                <div className="flex justify-between items-center w-full text-lg">
                                    <span className="text-primary">{t('footer.total')}</span>
                                    <span className="text-2xl font-bold text-primary tabular-nums">
                                        <Euro cents={0} />
                                    </span>
                                </div>
                                <p className="w-full text-right text-xs font-normal text-muted-foreground -mt-2">
                                    {tr('totalNote')}
                                </p>
                                {applyButton('hidden lg:flex w-full font-bold')}
                            </CardFooter>
                        </Card>
                    </div>
                </div>
            </div>

            {/* Mobile bar */}
            <div className="lg:hidden sticky bottom-0 z-20 mt-4 -mx-2 md:-mx-8 px-6 md:px-12 py-4 bg-background/95 backdrop-blur-sm border-t">
                <div className="flex items-center gap-4 max-w-7xl mx-auto">
                    <div className="shrink-0 min-w-25">
                        <div className="text-xs text-muted-foreground">{tr('delta')}</div>
                        <div className={`text-xl font-bold tabular-nums ${deltaClass}`}>
                            {deltaLabel}
                        </div>
                    </div>
                    {applyButton('flex-1 font-bold')}
                </div>
            </div>

            <AlertDialog
                open={confirmOpen}
                onOpenChange={(open) => {
                    if (!loading && !open) closeConfirm();
                }}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{tr('confirm.title')}</AlertDialogTitle>
                        <AlertDialogDescription asChild>
                            <div className="space-y-2">
                                <p>
                                    {tr('confirm.spec', {
                                        cpu: formatVCores(cpuPercent / 100),
                                        ram: `${ramMb / 1024} GiB`,
                                        tier: tierLabel(selectedTier),
                                    })}
                                </p>
                                <p>
                                    {tr('confirm.expiry', {
                                        old: formatDate(oldExpiry),
                                        date: formatDate(newExpiry),
                                    })}{' '}
                                    <span className={`font-medium ${deltaClass}`}>
                                        ({deltaLabel})
                                    </span>
                                </p>
                                {restartNeeded && (
                                    <p className="font-medium text-amber-700 dark:text-amber-400">
                                        {tr('confirm.restart')}
                                    </p>
                                )}
                                <p>{tr('confirm.withdrawal')}</p>
                            </div>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="flex items-start gap-3 rounded-md border p-3">
                        <Checkbox
                            id="accept-runtime-change"
                            checked={accepted}
                            onCheckedChange={(v) => setAccepted(v === true)}
                            disabled={loading}
                        />
                        <Label
                            htmlFor="accept-runtime-change"
                            className="text-sm font-normal leading-snug"
                        >
                            {tr('confirm.accept', { date: formatDate(newExpiry) })}
                        </Label>
                    </div>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={loading}>
                            {tr('confirm.cancel')}
                        </AlertDialogCancel>
                        <AlertDialogAction
                            disabled={loading || !accepted}
                            onClick={(e) => {
                                // Keep the dialog open while the change runs
                                e.preventDefault();
                                void handleApply();
                            }}
                        >
                            {loading ? tr('confirm.running') : tr('confirm.action')}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}

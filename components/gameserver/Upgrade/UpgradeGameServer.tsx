'use client';

import { checkoutAction, CheckoutParams, CheckoutRefusal } from '@/app/actions/checkout/checkout';
import CustomServerPaymentElements from '@/components/payments/PaymentElements';
import { Button } from '@/components/ui/button';
import { toast } from '@/hooks/use-toast';
import { getValidationMessage } from '@/lib/validation/common';
import { checkoutUpgradeParamsSchema } from '@/lib/validation/order';
import type { ServerSpec } from '@/lib/upgrade/pricing';
import type { ServerUsage } from '@/lib/upgrade/tierEligibility';
import { PerformanceGroup, ResourceTierDisplay } from '@/models/prisma';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ArrowDownCircle, ArrowLeft, ArrowUpCircle, Lock, ShieldCheck } from 'lucide-react';
import React from 'react';
import { RuntimeChangeConfig } from './RuntimeChangeConfig';
import { UpgradeHardwareConfig, type UpgradeSelection } from './UpgradeHardwareConfig';
import { useLakeLocale } from '@/hooks/useLakeLocale';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';

interface UpgradeGameServerProps {
    serverId: string;
    location: PerformanceGroup;
    current: ServerSpec;
    currentTier: ResourceTierDisplay | null;
    tiers: ResourceTierDisplay[];
    usage: ServerUsage | null;
    remainingMs: number;
    /** Current expiry, ISO */
    expiresAt: string;
}

/** Keys in `upgradeCheckout` */
const CHECKOUT_ERROR_KEYS = {
    PREVIOUS_UPGRADE_PENDING: 'previousUpgradePending',
    PREVIOUS_UPGRADE_FAILED: 'previousUpgradeFailed',
    REFUND_PENDING: 'refundPending',
    SERVER_CHANGED: 'serverChanged',
} as const satisfies Record<CheckoutRefusal['error'], string>;

const EXTEND_PARAM_VALUES = [7, 30, 90, 180] as const;

function UpgradeGameServer({
    serverId,
    location,
    current,
    currentTier,
    tiers,
    usage,
    remainingMs,
    expiresAt,
}: UpgradeGameServerProps) {
    const searchParams = useSearchParams();
    const extendParam = Number(searchParams.get('extend'));
    const initialDays = EXTEND_PARAM_VALUES.find((d) => d === extendParam) ?? 0;
    // The free mode converts the time left, so it needs some, and the current tier's price.
    const canChangeWithRuntime = remainingMs > 0 && currentTier !== null;
    const [mode, setMode] = React.useState<'upgrade' | 'downgrade'>(
        canChangeWithRuntime && searchParams.get('mode') === 'downgrade' ? 'downgrade' : 'upgrade',
    );
    const [step, setStep] = React.useState<'configure' | 'pay'>('configure');
    // Both steps live on one URL, so the browser keeps the scroll position when switching: on
    // small screens "continue" sits at the bottom and the payment step would open scrolled down.
    const isFirstStep = React.useRef(true);
    React.useEffect(() => {
        if (isFirstStep.current) {
            isFirstStep.current = false;
            return;
        }
        window.scrollTo({ top: 0 });
    }, [step]);
    const [selectedConfig, setSelectedConfig] = React.useState<UpgradeSelection | null>(null);
    const [clientSecret, setClientSecret] = React.useState<string | null>(null);
    const [sessionId, setSessionId] = React.useState<string | null>(null);
    const [loading, setLoading] = React.useState(false);
    const router = useRouter();
    const locale = useLakeLocale();
    const t = useTranslations('upgradeCheckout');
    const tu = useTranslations('upgrade');

    const handleBackToConfigure = React.useCallback(() => {
        setSelectedConfig(null);
        setClientSecret(null);
        setSessionId(null);
        setStep('configure');
    }, []);

    const handleNext = async (selection: UpgradeSelection) => {
        const params: CheckoutParams = {
            type: 'UPGRADE',
            locale: locale,
            ptServerId: serverId,
            ...selection,
        };

        try {
            const parsedParams = checkoutUpgradeParamsSchema.safeParse(params);
            if (!parsedParams.success) {
                throw new Error(getValidationMessage(parsedParams.error));
            }

            setLoading(true);
            setSelectedConfig(selection);
            const result = await checkoutAction(parsedParams.data);
            if ('error' in result) {
                toast({
                    title: t('errorTitle'),
                    description: t(CHECKOUT_ERROR_KEYS[result.error]),
                    variant: 'destructive',
                });
                // The page shows an outdated configuration and price
                if (result.error === 'SERVER_CHANGED') router.refresh();
                return;
            }

            setClientSecret(result.client_secret);
            setSessionId(result.sessionId);
            setStep('pay');
        } catch (error) {
            console.error('Error during checkout:', error);
            toast({
                title: t('errorTitle'),
                description: t('errorDescription'),
                variant: 'destructive',
            });
        } finally {
            setLoading(false);
        }
    };

    if (step === 'pay' && clientSecret && sessionId) {
        return (
            <div className="-my-2 md:-my-4 w-full flex flex-col min-h-[calc(100dvh-4rem)]">
                {/* Sticky top bar — top-0 because Navbar unsticks on /upgrade/payedServer */}
                <div className="sticky top-0 z-20 -mx-2 md:-mx-8 bg-background/95 backdrop-blur-md supports-backdrop-filter:bg-background/80 border-b px-3 py-3 md:px-8">
                    <div className="w-full max-w-7xl mx-auto">
                        <div className="flex items-center gap-2 sm:gap-3">
                            <Button
                                variant="ghost"
                                size="icon"
                                className="shrink-0 -ml-2.5"
                                onClick={handleBackToConfigure}
                                aria-label={t('backToConfig')}
                            >
                                <ArrowLeft className="h-4 w-4" />
                            </Button>
                            <div className="flex-1 min-w-0">
                                <h1 className="text-base sm:text-lg font-bold leading-tight">
                                    Payment
                                </h1>
                                <p className="text-xs text-muted-foreground hidden sm:block">
                                    Final step — secure checkout
                                </p>
                            </div>
                            <Lock className="h-4 w-4 text-muted-foreground shrink-0" />
                        </div>

                        {/* Progress: step 2 of 2 */}
                        <div className="mt-2 flex gap-2">
                            <div className="h-1.5 flex-1 rounded bg-primary" />
                            <div className="h-1.5 flex-1 rounded bg-primary" />
                        </div>
                    </div>
                </div>

                {/* Content */}
                <div className="flex-1 w-full pt-2 md:pt-6 pb-8 max-w-2xl mx-auto px-1 md:px-4">
                    <CustomServerPaymentElements
                        clientSecret={clientSecret}
                        sessionId={sessionId}
                    />
                </div>

                {/* Sticky bottom bar */}
                <div className="sticky bottom-0 z-20 -mx-2 md:-mx-8 bg-background/95 backdrop-blur-md border-t px-3 py-3 md:px-8 md:py-4">
                    <div className="w-full max-w-7xl mx-auto flex items-center justify-between gap-4">
                        <Button variant="outline" onClick={handleBackToConfigure}>
                            <ArrowLeft className="h-4 w-4 mr-2" />
                            {t('backToConfig')}
                        </Button>
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                            <ShieldCheck className="h-4 w-4 shrink-0" />
                            <span className="hidden sm:inline">
                                256-bit SSL · Secured by Stripe
                            </span>
                            <span className="sm:hidden">Secured by Stripe</span>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="-my-2 md:-my-4 w-full flex flex-col min-h-[calc(100dvh-4rem)]">
            {step === 'configure' && (
                <>
                    {/* top-0 because Navbar unsticks on /upgrade/payedServer */}
                    <div className="sticky top-0 z-20 -mx-2 md:-mx-8 bg-background/95 backdrop-blur-md supports-backdrop-filter:bg-background/80 border-b px-3 py-2 md:px-8">
                        <div className="w-full max-w-7xl mx-auto">
                            <div className="flex items-center gap-2 sm:gap-3">
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    asChild
                                    className="shrink-0 -ml-2.5"
                                >
                                    <Link
                                        href={`/gameserver/${serverId}`}
                                        aria-label={tu('unavailable.back')}
                                    >
                                        <ArrowLeft className="h-4 w-4" />
                                    </Link>
                                </Button>
                                <div className="flex-1 min-w-0">
                                    <h1 className="text-base sm:text-lg font-bold leading-tight">
                                        {tu('info.title')}
                                    </h1>
                                    <p className="text-xs text-muted-foreground hidden sm:block">
                                        {tu('info.description')}
                                    </p>
                                </div>
                            </div>

                            <div className="mt-2 flex gap-2">
                                <div className="h-1.5 flex-1 rounded bg-primary" />
                                <div className="h-1.5 flex-1 rounded bg-muted" />
                            </div>
                        </div>
                    </div>

                    <div className="w-full pt-4 pb-4 lg:pb-8 max-w-7xl mx-auto flex-1">
                        {canChangeWithRuntime && (
                            <Tabs
                                value={mode}
                                onValueChange={(v) => setMode(v as 'upgrade' | 'downgrade')}
                                className="mb-4"
                            >
                                <TabsList className="grid w-full grid-cols-2 sm:w-auto sm:inline-grid">
                                    <TabsTrigger value="upgrade" className="gap-1.5">
                                        <ArrowUpCircle className="h-4 w-4" />
                                        {tu('mode.upgrade')}
                                    </TabsTrigger>
                                    <TabsTrigger value="downgrade" className="gap-1.5">
                                        <ArrowDownCircle className="h-4 w-4" />
                                        {tu('mode.downgrade')}
                                    </TabsTrigger>
                                </TabsList>
                            </Tabs>
                        )}
                        {mode === 'downgrade' && currentTier ? (
                            <RuntimeChangeConfig
                                serverId={serverId}
                                location={location}
                                current={current}
                                currentTier={currentTier}
                                tiers={tiers}
                                usage={usage}
                                remainingMs={remainingMs}
                                expiresAt={expiresAt}
                            />
                        ) : (
                            <UpgradeHardwareConfig
                                location={location}
                                current={current}
                                currentTier={currentTier}
                                tiers={tiers}
                                usage={usage}
                                remainingMs={remainingMs}
                                draftSelection={selectedConfig}
                                onNext={handleNext}
                                initialDays={initialDays}
                                loading={loading}
                                onSwitchToDowngrade={
                                    canChangeWithRuntime ? () => setMode('downgrade') : undefined
                                }
                            />
                        )}
                    </div>
                </>
            )}

            {loading && <div className="text-sm text-muted-foreground">{t('preparing')}</div>}
        </div>
    );
}

export default UpgradeGameServer;

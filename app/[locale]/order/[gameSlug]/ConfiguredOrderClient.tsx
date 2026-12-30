'use client';

import PerformanceConfigurator from '@/components/order/PerformanceConfigurator';
import { Button } from '@/components/ui/button';
import { ThemeImage } from '@/components/ui/theme-image';
import { HardwareRecommendationSlim, PerformanceGroup, ResourceTierDisplay } from '@/models/prisma';
import { ArrowLeft } from 'lucide-react';
import { useState, useCallback, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { Euro } from '@/components/Euro';

interface ConfiguredOrderClientProps {
    performanceGroups: PerformanceGroup[];
    resourceTiers: ResourceTierDisplay[];
    game: { id: number; name: string; slug: string };
    hasFreeServers: boolean;
    hardwareRecommendations: HardwareRecommendationSlim[];
    /** Server-rendered text below the configurator, see GameDetails */
    detailsSlot?: ReactNode;
}

interface PriceInfo {
    totalCents: number;
    disabled: boolean;
    onContinue: () => void;
}

export default function ConfiguredOrderClient({
    performanceGroups,
    resourceTiers,
    game,
    hardwareRecommendations,
    detailsSlot,
}: ConfiguredOrderClientProps) {
    const t = useTranslations('orderFlow');
    const imgPath = `/images/games/icons/${game.name.toLowerCase()}.webp`;

    const [priceInfo, setPriceInfo] = useState<PriceInfo | null>(null);

    const handlePriceUpdate = useCallback((info: PriceInfo) => {
        setPriceInfo(info);
    }, []);

    return (
        <div className="-my-2 md:-my-4 flex flex-col min-h-[calc(100dvh-4rem)]">
            {/* Header */}
            <div className="sticky top-16 z-20 -mx-2 md:-mx-8 bg-background/95 backdrop-blur-md supports-backdrop-filter:bg-background/80 border-b px-3 py-2 md:px-8">
                <div className="w-full max-w-7xl mx-auto">
                    <div className="flex items-center gap-2 sm:gap-3">
                        <Button variant="ghost" size="icon" asChild className="shrink-0 -ml-2.5">
                            <Link href="/order" aria-label={t('back')}>
                                <ArrowLeft className="h-4 w-4" />
                            </Link>
                        </Button>
                        <div className="relative w-8 h-8 shrink-0">
                            <ThemeImage
                                src={imgPath}
                                alt={game.name}
                                fill
                                className="object-cover rounded-md"
                            />
                        </div>
                        <div className="flex-1 min-w-0">
                            <h1 className="text-base sm:text-lg font-bold leading-tight">
                                {t('configuredOrder.heading', { game: game.name })}
                            </h1>
                            <p className="text-xs text-muted-foreground hidden sm:block">
                                {t('configuredOrder.subtitle')}
                            </p>
                        </div>

                        {priceInfo && (
                            <div className="text-right shrink-0">
                                <div className="text-xl font-bold text-primary">
                                    <Euro cents={priceInfo.totalCents} />
                                </div>
                                <div className="text-xs text-muted-foreground">{t('total')}</div>
                            </div>
                        )}
                    </div>

                    {/* Progress: step 1 of 3 */}
                    <div className="mt-2 flex gap-2">
                        <div className="h-1.5 flex-1 rounded bg-primary" />
                        <div className="h-1.5 flex-1 rounded bg-muted" />
                        <div className="h-1.5 flex-1 rounded bg-muted" />
                    </div>
                </div>
            </div>

            {/* Configurator */}
            <div className="w-full pt-4 pb-4 lg:pb-8 max-w-7xl mx-auto flex-1">
                <PerformanceConfigurator
                    performanceOptions={performanceGroups}
                    resourceTiers={resourceTiers}
                    hardwareRecommendations={hardwareRecommendations}
                    continueHref={(params) => `/order/${game.slug}/setup?${params}&mode=configured`}
                    continueLabel={t('configuredOrder.continueLabel')}
                    onPriceUpdate={handlePriceUpdate}
                />
            </div>

            {detailsSlot}

            {/* Sticky bottom bar — mobile only */}
            {priceInfo && (
                <div className="lg:hidden sticky bottom-0 z-20 -mx-2 md:-mx-8 bg-background/95 backdrop-blur-md border-t px-3 py-3 md:px-8 flex items-center gap-3">
                    <div className="flex-1">
                        <div className="text-xs text-muted-foreground">{t('total')}</div>
                        <div className="text-2xl font-bold text-primary">
                            <Euro cents={priceInfo.totalCents} />
                        </div>
                    </div>
                    <Button
                        size="lg"
                        className="font-bold px-6"
                        disabled={priceInfo.disabled}
                        onClick={priceInfo.onContinue}
                    >
                        {t('continue')}
                    </Button>
                </div>
            )}
        </div>
    );
}

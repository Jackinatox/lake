'use client';

import GameCard from '@/components/order/game/gameCard';
import HardwareChipBar from '@/components/order/HardwareChipBar';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ArrowLeft } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { calculateNew } from '@/lib/GlobalFunctions/paymentLogic';
import { GameData, PerformanceGroup, ResourceTier } from '@/models/prisma';
import { Link } from '@/i18n/navigation';

type GameCard = Pick<GameData, 'id' | 'name' | 'slug'> & {
    imageSrc: string;
};

function parseFiniteNumber(value: string | null, fallback: number) {
    if (value == null || value.trim().length === 0) return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePositiveInt(value: string | null) {
    if (!value) return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) return null;
    return parsed;
}

interface Props {
    games: GameCard[];
    resourceTiers: ResourceTier[];
    performanceGroups: PerformanceGroup[];
}

export default function GamesAfterHardwareClient({
    games,
    resourceTiers,
    performanceGroups,
}: Props) {
    const searchParams = useSearchParams();
    const t = useTranslations('orderFlow');
    const cpu = parseFiniteNumber(searchParams.get('cpu'), 4);
    const ram = parseFiniteNumber(searchParams.get('ram'), 4);
    const days = Math.max(1, Math.round(parseFiniteNumber(searchParams.get('days'), 30)));
    const pf = parsePositiveInt(searchParams.get('pf'));
    const tierId = parsePositiveInt(searchParams.get('tier'));
    const cameFromPricing = searchParams.get('from') === 'pricing';

    const selectedTier = tierId ? (resourceTiers.find((t) => t.id === tierId) ?? null) : null;

    const selectedPfGroup = pf
        ? (performanceGroups.find((g) => g.id === pf) ?? null)
        : (performanceGroups[0] ?? null);

    const totalCents = (() => {
        if (!selectedPfGroup) return null;
        const price = calculateNew(
            selectedPfGroup,
            cpu * 100,
            ram * 1024,
            days,
            selectedTier?.priceCents ?? 0,
        );
        return price.totalCents;
    })();

    // Carry hardware params forward to the setup page
    const hwParams = new URLSearchParams();
    if (selectedPfGroup) hwParams.set('pf', String(selectedPfGroup.id));
    hwParams.set('cpu', String(cpu));
    hwParams.set('ram', String(ram));
    hwParams.set('days', String(days));
    if (selectedTier) hwParams.set('tier', String(selectedTier.id));
    const hwParamsStr = hwParams.toString();

    return (
        <div className="-my-2 md:-my-4">
            {/* Header */}
            <div className="sticky top-16 z-20 -mx-2 md:-mx-8 bg-background/95 backdrop-blur-md supports-backdrop-filter:bg-background/80 border-b px-3 py-2 md:px-8">
                <div className="w-full max-w-7xl mx-auto">
                    <div className="flex items-center gap-2 sm:gap-3">
                        <Button variant="ghost" size="icon" asChild className="shrink-0 -ml-2.5">
                            <Link
                                href={
                                    cameFromPricing ? '/pricing' : `/order/configure?${hwParamsStr}`
                                }
                                aria-label={t('back')}
                            >
                                <ArrowLeft className="h-4 w-4" />
                            </Link>
                        </Button>
                        <div className="flex-1 min-w-0">
                            <h1 className="text-base sm:text-lg font-bold leading-tight">
                                {t('chooseGame.title')}
                            </h1>
                            <p className="text-xs text-muted-foreground hidden sm:block">
                                {t('chooseGame.subtitle')}
                            </p>
                        </div>
                    </div>

                    {/* Progress: step 2 of 3 */}
                    <div className="mt-2 flex gap-2">
                        <div className="h-1.5 flex-1 rounded bg-primary/60" />
                        <div className="h-1.5 flex-1 rounded bg-primary" />
                        <div className="h-1.5 flex-1 rounded bg-muted" />
                    </div>
                </div>
            </div>

            {/* Hardware summary */}
            <div className="w-full max-w-6xl mx-auto pt-4 px-2 md:px-6">
                <Card className="mb-6">
                    <HardwareChipBar
                        cpu={cpu}
                        ram={ram}
                        days={days}
                        diskGB={selectedTier ? selectedTier.diskMB / 1024 : 0}
                        backups={selectedTier?.backups ?? 0}
                        ports={selectedTier?.ports ?? 0}
                        totalCents={totalCents ?? 0}
                        className="p-3"
                    />
                </Card>
            </div>

            {/* Game grid */}
            <div className="w-full max-w-6xl mx-auto pb-8 px-2 md:px-6">
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 md:gap-4">
                    {games.map((game) => (
                        <GameCard
                            key={game.id}
                            card={{
                                link: `/order/${game.slug}/setup?${hwParamsStr}&mode=configured`,
                                name: game.name,
                            }}
                            imageSrc={game.imageSrc}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
}

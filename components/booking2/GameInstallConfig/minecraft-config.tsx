import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { Game, GameConfig } from '@/models/config';
import { MinecraftConfig } from '@/models/gameSpecificConfig/MinecraftConfig';
import { GameFlavor, GameVersion, MinecraftGameData } from '@/types/gameData';
import { SelectGroup } from '@radix-ui/react-select';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { ConfigContainer } from '../shared/config-container';
import { ConfigSettingItem } from '../shared/config-setting-item';
import { ModpackPicker, ModpackSelection } from './modpack-picker';

export interface GameConfigProps {
    game: Game;
    onSubmit: (config: GameConfig) => void;
    initialConfig?: GameConfig | null;
    eggId?: number; // Optional eggId for flavor changes
    modpacksEnabled?: boolean; // Kill switch (KeyValue: minecraft_modpacks_enabled)
}

const KNOWN_FLAVOR_KEYS = new Set([
    'vanilla',
    'paper',
    'purpur',
    'spigot',
    'bukkit',
    'fabric',
    'forge',
    'neoforge',
    'quilt',
    'sponge',
    'bungeecord',
    'velocity',
    'waterfall',
    'folia',
]);

const FLAVOR_KEY_ALIASES: Record<string, string> = {
    craftbukkit: 'bukkit',
    papermc: 'paper',
    spongevanilla: 'sponge',
    spongeforge: 'sponge',
};

function getFlavorDescriptionKey(flavorName: string): string | null {
    const normalized = flavorName
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, '');
    const key = FLAVOR_KEY_ALIASES[normalized] ?? normalized;
    return KNOWN_FLAVOR_KEYS.has(key) ? key : null;
}

export const MinecraftConfigComponent = forwardRef(function MinecraftConfig(
    { game, onSubmit, initialConfig, eggId, modpacksEnabled = false }: GameConfigProps,
    ref,
) {
    const t = useTranslations('buyGameServer.gameConfig');
    const [selectedEggId, setSelectedFlavorId] = useState<number | null>(null);
    const [selectedVersion, setSelectedVersion] = useState<GameVersion | null>(null);
    const [gameVersions, setGameVersions] = useState<GameVersion[]>([]);
    const [versionOpen, setVersionOpen] = useState(false);

    const flavors = useMemo(() => (game.data.flavors as GameFlavor[]) ?? [], [game]);

    const minecraftData = game.data as MinecraftGameData;
    const modrinthEggId = minecraftData.modpackPlatforms?.modrinth?.egg_id;
    const modrinthDockerImages = minecraftData.modpackPlatforms?.modrinth?.dockerImages ?? [];
    const modpacksAvailable =
        modpacksEnabled && typeof modrinthEggId === 'number' && modrinthEggId > 0;

    const [installType, setInstallType] = useState<'flavor' | 'modpack'>('flavor');
    const [modpackSelection, setModpackSelection] = useState<ModpackSelection | null>(null);

    useEffect(() => {
        const preselectedMinecraftFlavor = flavors.find((f) => f.egg_id === eggId);
        const defaultEggId =
            preselectedMinecraftFlavor?.egg_id ||
            flavors.find((f) => f.name === 'Paper')?.egg_id ||
            flavors[0]?.egg_id ||
            null;
        setSelectedFlavorId(defaultEggId);

        // Set default version to the first version of the selected flavor
        if (defaultEggId !== null) {
            const flavor = flavors.find((f) => f.egg_id === defaultEggId);
            if (flavor && flavor.versions.length > 0) {
                setSelectedVersion(flavor.versions[0]);
                setGameVersions(flavor.versions);
            }
        }
    }, [flavors, eggId]);

    useEffect(() => {
        if (selectedEggId !== null) {
            const flavor = flavors.find((f) => f.egg_id === selectedEggId);
            if (flavor) {
                setConfig((prevConfig) => ({ ...prevConfig, flavor: flavor.name }));
                setGameVersions(flavor.versions);
                const versionStillExists = flavor.versions.some(
                    (v) => v.version === selectedVersion?.version,
                );

                if (!versionStillExists) {
                    setSelectedVersion(flavor.versions.length > 0 ? flavor.versions[0] : null);
                }
            }
        }
    }, [selectedEggId, flavors, selectedVersion?.version]);

    const [config, setConfig] = useState<MinecraftConfig>({
        serverName: 'My Minecraft Server',
        maxPlayers: 20,
        viewDistance: 10,
        difficulty: 'normal',
        enablePvp: true,
        enableNether: true,
        enableCommandBlocks: true,
        spawnProtection: 16,
        allowFlight: false,
        flavor: 'Vanilla',
    });

    const initialModpack =
        initialConfig?.gameSlug === 'minecraft' ? (initialConfig.modpack ?? null) : null;

    // Restore from initialConfig when returning from checkout
    useEffect(() => {
        if (!initialConfig) return;
        const saved = initialConfig.gameSpecificConfig as MinecraftConfig;
        if (saved) {
            setConfig(saved);
        }
        if (initialModpack) {
            if (modpacksAvailable) {
                setInstallType('modpack');
                setModpackSelection({
                    ...initialModpack,
                    gameVersion: initialConfig.version,
                    dockerImage: initialConfig.dockerImage,
                });
            }
            return;
        }
        if (initialConfig.eggId) {
            setSelectedFlavorId(initialConfig.eggId);
        }
        // Version will be restored once the flavor's versions are loaded
    }, [initialConfig, initialModpack, modpacksAvailable]);

    // Restore version when gameVersions are loaded and initialConfig is present
    useEffect(() => {
        if (initialModpack) return;
        if (!initialConfig?.version || gameVersions.length === 0) return;
        const matchingVersion = gameVersions.find((v) => v.version === initialConfig.version);
        if (matchingVersion) {
            setSelectedVersion(matchingVersion);
        }
    }, [gameVersions, initialConfig, initialModpack]);

    useImperativeHandle(ref, () => ({
        submit: () => {
            if (installType === 'modpack') {
                if (!modpackSelection || !modrinthEggId) {
                    console.error('Missing required selection');
                    return;
                }

                const completeConfig: GameConfig = {
                    gameSlug: 'minecraft',
                    eggId: modrinthEggId,
                    version: modpackSelection.gameVersion,
                    dockerImage: modpackSelection.dockerImage,
                    modpack: {
                        platform: modpackSelection.platform,
                        projectId: modpackSelection.projectId,
                        versionId: modpackSelection.versionId,
                        name: modpackSelection.name,
                    },
                    gameSpecificConfig: { ...config, flavor: 'Modpack' },
                };

                onSubmit(completeConfig);
                return;
            }

            if (selectedEggId === null || !selectedVersion) {
                console.error('Missing required selection');
                return;
            }

            // Create a complete game configuration object
            const completeConfig: GameConfig = {
                gameSlug: game.slug as 'minecraft',
                eggId: selectedEggId,
                version: selectedVersion.version,
                dockerImage: selectedVersion.docker_image,
                gameSpecificConfig: {
                    ...config,
                },
            };

            // Pass the complete configuration to the parent component
            onSubmit(completeConfig);
        },
    }));

    const getFlavorDescription = (flavorName: string): string | null => {
        const key = getFlavorDescriptionKey(flavorName);
        if (!key) return null;
        const messageKey = `minecraft.flavors.${key}`;
        return t.has(messageKey) ? t(messageKey) : null;
    };

    const selectedFlavor = useMemo(
        () => flavors.find((flavor) => flavor.egg_id === selectedEggId) ?? null,
        [flavors, selectedEggId],
    );
    const selectedFlavorDescription = selectedFlavor
        ? getFlavorDescription(selectedFlavor.name)
        : null;

    const flavorSettings = (
        <>
            {/* Game Flavor Selection */}
            <ConfigSettingItem
                id="flavor"
                label={t('minecraft.flavor.label')}
                description={t('minecraft.flavor.description')}
                footer={
                    selectedFlavor && selectedFlavorDescription ? (
                        <p id="flavor-description" className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">
                                {selectedFlavor.name}:
                            </span>{' '}
                            {selectedFlavorDescription}
                        </p>
                    ) : undefined
                }
            >
                <Select
                    value={selectedFlavor ? selectedFlavor.egg_id.toString() : ''}
                    onValueChange={(value) => setSelectedFlavorId(Number(value))}
                    disabled={flavors.length === 0}
                >
                    <SelectTrigger
                        id="flavor"
                        className="w-40 md:w-48"
                        aria-describedby={
                            selectedFlavor && selectedFlavorDescription
                                ? 'flavor-description'
                                : undefined
                        }
                    >
                        <SelectValue placeholder={t('minecraft.flavor.placeholder')}>
                            {selectedFlavor?.name}
                        </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="end" className="w-[min(calc(100vw-2rem),22rem)]">
                        {flavors.map((flavor) => {
                            const flavorDescription = getFlavorDescription(flavor.name);
                            return (
                                <SelectItem
                                    key={flavor.egg_id}
                                    value={flavor.egg_id.toString()}
                                    textValue={flavor.name}
                                    className="cursor-pointer py-2"
                                >
                                    <div className="flex flex-col gap-0.5 text-left">
                                        <span className="font-medium leading-tight">
                                            {flavor.name}
                                            {flavor.egg_id === eggId && (
                                                <span className="ml-1 font-normal text-muted-foreground">
                                                    {t('minecraft.flavor.current')}
                                                </span>
                                            )}
                                        </span>
                                        {flavorDescription && (
                                            <span className="whitespace-normal text-xs font-normal leading-snug text-muted-foreground">
                                                {flavorDescription}
                                            </span>
                                        )}
                                    </div>
                                </SelectItem>
                            );
                        })}
                    </SelectContent>
                </Select>
            </ConfigSettingItem>

            {/* Game Version Selection */}
            <ConfigSettingItem
                id="version"
                label={t('minecraft.version.label')}
                description={t('minecraft.version.description')}
            >
                <Select
                    disabled={gameVersions.length === 0}
                    value={selectedVersion?.version}
                    onValueChange={(value) =>
                        setSelectedVersion(gameVersions.find((v) => v.version === value) || null)
                    }
                >
                    <SelectTrigger id="version" className="w-40 md:w-48">
                        <SelectValue placeholder={t('minecraft.version.placeholder')} />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectGroup>
                            {gameVersions.slice().map((version) => (
                                <SelectItem
                                    key={version.version}
                                    value={version.version}
                                    onSelect={() => {
                                        setSelectedVersion(version);
                                        setVersionOpen(false);
                                    }}
                                    className="cursor-pointer"
                                >
                                    <span className="truncate">{version.version}</span>
                                </SelectItem>
                            ))}
                        </SelectGroup>
                    </SelectContent>
                </Select>
            </ConfigSettingItem>
        </>
    );

    return (
        <ConfigContainer>
            {modpacksAvailable ? (
                <Tabs
                    value={installType}
                    onValueChange={(value) => setInstallType(value as 'flavor' | 'modpack')}
                >
                    <TabsList className="grid w-full grid-cols-2">
                        <TabsTrigger value="flavor">{t('minecraft.serverSoftwareTab')}</TabsTrigger>
                        <TabsTrigger value="modpack">{t('minecraft.modpackTab')}</TabsTrigger>
                    </TabsList>
                    <TabsContent value="flavor" className="mt-4 space-y-4 md:space-y-6">
                        {flavorSettings}
                    </TabsContent>
                    <TabsContent value="modpack" className="mt-4 space-y-4">
                        <Alert className="border-yellow-500/50 bg-yellow-50 text-yellow-900 dark:bg-yellow-950 dark:text-yellow-100">
                            <AlertTriangle className="h-4 w-4 text-yellow-600! dark:text-yellow-400!" />
                            <AlertTitle>{t('minecraft.modpackBeta.title')}</AlertTitle>
                            <AlertDescription>
                                {t('minecraft.modpackBeta.description')}
                            </AlertDescription>
                        </Alert>
                        <ModpackPicker
                            platform="modrinth"
                            dockerImages={modrinthDockerImages}
                            flavors={flavors}
                            value={modpackSelection}
                            onChange={setModpackSelection}
                        />
                    </TabsContent>
                </Tabs>
            ) : (
                flavorSettings
            )}
        </ConfigContainer>
    );
});

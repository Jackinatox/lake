'use server';

import { auth } from '@/auth';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import type { GameConfig } from '@/models/config';
import { changeGameRequestSchema } from '@/lib/validation/gameserver';
import { refuseIfSuspended, SERVER_SUSPENDED_MESSAGE } from '@/lib/gameserver/requireUnsuspended';
import { defaultServerName } from '@/lib/gameserver/defaultServerName';
import { headers } from 'next/headers';

interface SubmitGameChangeInput {
    ptServerId: string;
    gameSlug: string;
    gameConfig: GameConfig;
    deleteFiles?: boolean;
}

export async function changeGame({
    ptServerId,
    gameSlug,
    gameConfig,
    deleteFiles = true,
}: SubmitGameChangeInput) {
    const parsed = changeGameRequestSchema.parse({
        ptServerId,
        gameConfig,
        gameEggId: gameConfig.eggId,
        deleteFiles,
        gameSlug,
    });
    const workerUrl = process.env.WORKER_IP;
    const session = await auth.api.getSession({
        headers: await headers(),
    });

    if (!session || !session.user || !session.user.ptKey) {
        throw new Error('Not authenticated');
    }

    const server = await prisma.gameServer.findFirst({
        where: { ptServerId: parsed.ptServerId, userId: session.user.id },
        include: { gameData: { select: { name: true } } },
    });
    const selectedGame = await prisma.gameData.findUnique({
        where: { slug: parsed.gameSlug },
        select: { slug: true, name: true },
    });

    if (!server) {
        throw new Error('Server not found or wrong user');
    }
    if (!selectedGame) {
        throw new Error('Game not found');
    }
    if (selectedGame.slug !== parsed.gameConfig.gameSlug) {
        throw new Error('Game configuration does not match the selected game');
    }
    // The worker reinstalls the server, which would wipe exactly the files a quarantine is
    // meant to preserve — and it never touches the client API, so PT would not stop it.
    if (await refuseIfSuspended(server.id, 'changeGame', session.user.id)) {
        throw new Error(SERVER_SUSPENDED_MESSAGE);
    }

    logger.info(
        `Changing Game for ${parsed.ptServerId} for user ${session.user.id} to game ${parsed.gameSlug}`,
        'GAME_SERVER',
        {
            gameServerId: server.id,
            userId: session.user.id,
            details: {
                gameSlug: parsed.gameSlug,
                deleteFiles: parsed.deleteFiles,
                gameConfig: parsed.gameConfig,
            },
        }
    );
    const response = await fetch(`${workerUrl}/v1/queue/changeGame`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            gameSlug: parsed.gameSlug,
            ptServerId: parsed.ptServerId,
            userId: session.user.id,
            deleteFiles: parsed.deleteFiles,
            gameConfig: parsed.gameConfig,
        }),
    });

    if (!response.ok) {
        const errorData = await response.json();
        logger.error('Error response from worker:', 'GAME_SERVER', {
            gameServerId: server.id,
            userId: session.user.id,
            details: {
                gameSlug: parsed.gameSlug,
                deleteFiles: parsed.deleteFiles,
                gameConfig: parsed.gameConfig,
                responseStatus: response.status,
                responseBody: errorData,
            },
        });
        throw new Error(`Failed to change game: ${response.status} ${JSON.stringify(errorData)}`);
    }

    // Reinstall the server is done on the worker

    // A server still carrying its provisioning name ("Minecraft Gameserver") follows the new
    // game; a name the user picked themselves is left alone.
    if (server.name === defaultServerName(server.gameData.name)) {
        await renameToDefault({
            gameServerId: server.id,
            ptServerId: parsed.ptServerId,
            ptKey: session.user.ptKey,
            userId: session.user.id,
            newName: defaultServerName(selectedGame.name),
        });
    }

    // OK
    return {
        success: true,
    };
}

/**
 * Renames the server in Pterodactyl and the DB. Best effort: the game change is already
 * queued, so a failed rename is logged and otherwise ignored.
 */
async function renameToDefault({
    gameServerId,
    ptServerId,
    ptKey,
    userId,
    newName,
}: {
    gameServerId: string;
    ptServerId: string;
    ptKey: string;
    userId: string;
    newName: string;
}) {
    try {
        const response = await fetch(
            `${process.env.NEXT_PUBLIC_PTERODACTYL_URL}/api/client/servers/${ptServerId}/settings/rename`,
            {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${ptKey}`,
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ name: newName }),
            }
        );
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            throw new Error(`Pterodactyl rename failed: ${response.status} ${body}`);
        }
        await prisma.gameServer.update({ where: { id: gameServerId }, data: { name: newName } });
    } catch (error) {
        logger.warn(
            `Could not rename ${ptServerId} to "${newName}" after game change`,
            'GAME_SERVER',
            { gameServerId, userId, details: { newName, error } },
        );
    }
}

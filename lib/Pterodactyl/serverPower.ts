import 'server-only';

import { describeResponse, logger } from '@/lib/logger';
import prisma from '@/lib/prisma';

type PowerSignal = 'start' | 'restart';
type ResourceState = 'running' | 'starting' | 'stopping' | 'offline';

const STOPPING_POLL_MS = 2_000;
const STOPPING_POLL_ATTEMPTS = 8;

function clientHeaders(ptKey: string) {
    return {
        Authorization: `Bearer ${ptKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
    };
}

async function readState(ptServerId: string, ptKey: string): Promise<ResourceState> {
    const response = await fetch(
        `${process.env.NEXT_PUBLIC_PTERODACTYL_URL}/api/client/servers/${ptServerId}/resources`,
        { headers: clientHeaders(ptKey), cache: 'no-store', signal: AbortSignal.timeout(8_000) },
    );
    if (!response.ok) {
        throw new Error(
            `Reading server state failed: ${JSON.stringify(await describeResponse(response))}`,
        );
    }
    const body = await response.json();
    return body.attributes.current_state as ResourceState;
}

async function sendSignal(ptServerId: string, ptKey: string, signal: PowerSignal) {
    const response = await fetch(
        `${process.env.NEXT_PUBLIC_PTERODACTYL_URL}/api/client/servers/${ptServerId}/power`,
        {
            method: 'POST',
            headers: clientHeaders(ptKey),
            body: JSON.stringify({ signal }),
            signal: AbortSignal.timeout(8_000),
        },
    );
    if (!response.ok) {
        throw new Error(
            `Power '${signal}' failed: ${JSON.stringify(await describeResponse(response))}`,
        );
    }
}

/**
 * Starts or restarts a server after lake changed it on the owner's behalf (a paid renewal or
 * upgrade, an extended free server), so the user does not have to find the Start button — and
 * so it also happens when they closed the tab before the checkout redirect could add
 * `?start=true`. That param is still there as a fallback; it only starts an offline server.
 *
 * - `wasExpired`: the server was suspended, and suspending makes Wings stop the process (and
 *   unsuspending does not start it again), so it is offline and gets started.
 * - `restartForNewLimits`: a running server keeps its old CPU/RAM (and the Java heap derived
 *   from it) until it restarts. An offline one is left offline — the user stopped it.
 *
 * Runs with the owner's client key because the application API has no power endpoint. Never
 * throws: the order is already paid and applied, a failed start is only logged.
 */
export async function startOrRestartAfterChange(
    gameServerId: string,
    options: { wasExpired: boolean; restartForNewLimits: boolean },
): Promise<void> {
    if (!options.wasExpired && !options.restartForNewLimits) return;

    try {
        const server = await prisma.gameServer.findUniqueOrThrow({
            where: { id: gameServerId },
            select: { ptServerId: true, userId: true, user: { select: { ptKey: true } } },
        });
        const ptKey = server.user.ptKey;
        if (!server.ptServerId || !ptKey) {
            throw new Error('Server has no Pterodactyl id or its owner has no client key');
        }

        let state = await readState(server.ptServerId, ptKey);

        // Wings stops a suspended server asynchronously (up to a minute); a purchase right
        // after the expiry could otherwise see it still stopping.
        for (let attempt = 0; state === 'stopping' && attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, STOPPING_POLL_MS));
            state = await readState(server.ptServerId, ptKey);
        }

        let signal: PowerSignal | null = null;
        if (state === 'offline' && options.wasExpired) signal = 'start';
        else if ((state === 'running' || state === 'starting') && options.restartForNewLimits) {
            signal = 'restart';
        }

        if (signal) await sendSignal(server.ptServerId, ptKey, signal);

        logger.info(`Server power after change: ${signal ?? 'nothing to do'}`, 'GAME_SERVER', {
            gameServerId,
            userId: server.userId,
            details: { state, signal, ...options },
        });
    } catch (error) {
        await logger.warn('Could not start/restart the server after a change', 'GAME_SERVER', {
            gameServerId,
            details: { ...options, error: error instanceof Error ? error.message : String(error) },
        });
    }
}

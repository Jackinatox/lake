import 'server-only';

import { logger } from '@/lib/logger';

const PT_TIMEOUT_MS = 10_000;

/** Power states in which the server holds the old limits and has to be restarted. */
const RUNNING_STATES = new Set(['running', 'starting']);

/**
 * Restarts a server after its build changed, so the new CPU/RAM limits take effect. A server
 * that is offline stays offline (it picks up the limits on its next start). Never throws: the
 * change is already applied and paid for, a failed restart only means the user restarts it.
 *
 * @returns whether a restart was sent
 */
export async function restartIfRunning(params: {
    ptServerId: string;
    ptKey: string;
    userId: string;
    gameServerId: string;
}): Promise<boolean> {
    const { ptServerId, ptKey, userId, gameServerId } = params;
    const base = `${process.env.NEXT_PUBLIC_PTERODACTYL_URL}/api/client/servers/${ptServerId}`;
    const headers = {
        Authorization: `Bearer ${ptKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
    };

    try {
        const res = await fetch(`${base}/resources`, {
            headers,
            signal: AbortSignal.timeout(PT_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`resources: HTTP ${res.status}`);
        const state: string | undefined = (await res.json())?.attributes?.current_state;
        if (!state || !RUNNING_STATES.has(state)) return false;

        const power = await fetch(`${base}/power`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ signal: 'restart' }),
            signal: AbortSignal.timeout(PT_TIMEOUT_MS),
        });
        if (!power.ok) throw new Error(`power: HTTP ${power.status}`);
        return true;
    } catch (error) {
        logger.warn('Could not restart server after a resource change', 'GAME_SERVER', {
            userId,
            gameServerId,
            details: { ptServerId, error: error instanceof Error ? error.message : error },
        });
        return false;
    }
}

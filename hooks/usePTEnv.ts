import { useCallback, useEffect, useSyncExternalStore } from 'react';

type EnvSnapshot = {
    vars: Record<string, string> | null;
    loading: boolean;
    error: Error | null;
    invalidationVersion: number;
};

type EnvStore = {
    vars: Record<string, string> | null;
    loading: boolean;
    error: Error | null;
    subscribers: Set<() => void>;
    inFlight: Promise<void> | null;
    abortController: AbortController | null;
    requestVersion: number;
    invalidationVersion: number;
    snapshot: EnvSnapshot;
};

const EMPTY_SNAPSHOT: EnvSnapshot = {
    vars: null,
    loading: false,
    error: null,
    invalidationVersion: 0,
};

const getServerSnapshot = () => EMPTY_SNAPSHOT;

const stores: Record<string, EnvStore> = {};

function createSnapshot(store: EnvStore): EnvSnapshot {
    return {
        vars: store.vars,
        loading: store.loading,
        error: store.error,
        invalidationVersion: store.invalidationVersion,
    };
}

function getStore(server: string): EnvStore {
    if (!stores[server]) {
        const store: EnvStore = {
            vars: null,
            loading: false,
            error: null,
            subscribers: new Set(),
            inFlight: null,
            abortController: null,
            requestVersion: 0,
            invalidationVersion: 0,
            snapshot: EMPTY_SNAPSHOT,
        };
        store.snapshot = createSnapshot(store);
        stores[server] = store;
    }
    return stores[server];
}

function notify(server: string) {
    const store = getStore(server);
    store.snapshot = createSnapshot(store);
    store.subscribers.forEach((cb) => cb());
}

function resetInFlight(store: EnvStore) {
    store.requestVersion += 1;
    store.abortController?.abort();
    store.abortController = null;
    store.inFlight = null;
}

function fetchEnvVars(server: string, apiKey: string, force = false): Promise<void> {
    const store = getStore(server);

    if (!force && store.inFlight) {
        return store.inFlight;
    }

    const ptUrl = process.env.NEXT_PUBLIC_PTERODACTYL_URL;

    resetInFlight(store);
    const requestVersion = store.requestVersion;

    // Validation
    if (!server) {
        store.loading = false;
        store.error = new Error('Server ID is required');
        notify(server);
        return Promise.resolve();
    }

    if (!apiKey) {
        store.loading = false;
        store.error = new Error('API key is required');
        notify(server);
        return Promise.resolve();
    }

    if (!ptUrl) {
        store.loading = false;
        store.error = new Error('NEXT_PUBLIC_PT_URL environment variable is not set');
        notify(server);
        return Promise.resolve();
    }

    const abortController = new AbortController();
    store.abortController = abortController;
    store.loading = true;
    store.error = null;

    const promise = (async () => {
        try {
            const url = `${ptUrl}/api/client/servers/${server}/startup`;

            const res = await fetch(url, {
                method: 'GET',
                signal: abortController.signal,
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
            });

            if (store.requestVersion !== requestVersion) {
                return;
            }

            if (!res.ok) {
                const errorText = await res.text();
                throw new Error(
                    `Failed to fetch env vars: ${res.status} ${res.statusText} - ${errorText}`,
                );
            }

            const data = await res.json();

            if (store.requestVersion !== requestVersion) {
                return;
            }

            if (data && Array.isArray(data.data)) {
                const envVars = data.data.filter(
                    (v: { object?: string }) => v.object === 'egg_variable',
                );

                store.vars = Object.fromEntries(
                    envVars.map(
                        (v: { attributes: { env_variable: string; server_value: string } }) => [
                            v.attributes.env_variable,
                            v.attributes.server_value,
                        ],
                    ),
                );
            } else {
                store.vars = {};
            }

            store.error = null;
        } catch (err) {
            if (store.requestVersion !== requestVersion) {
                return;
            }
            if (
                (err instanceof DOMException || err instanceof Error) &&
                err.name === 'AbortError'
            ) {
                return;
            }
            const error = err as Error;
            store.error = error;
        } finally {
            if (store.requestVersion === requestVersion) {
                store.loading = false;
                store.inFlight = null;
                store.abortController = null;
                notify(server);
            }
        }
    })();

    store.inFlight = promise;
    notify(server);
    return promise;
}

/**
 * Clears cached Pterodactyl startup variables for a server, aborts any in-flight
 * request so stale responses cannot overwrite the cache, and notifies active
 * `usePTEnv` subscribers so they immediately fetch fresh values.
 */
export function invalidatePTEnv(server: string) {
    if (!server) return;
    const store = getStore(server);
    resetInFlight(store);
    store.invalidationVersion += 1;
    store.vars = null;
    store.error = null;
    store.loading = false;
    notify(server);
}

/**
 * Invalidates cached Pterodactyl startup variables for a server and immediately
 * fetches fresh values, superseding any in-flight request.
 */
export function refetchPTEnv(server: string, apiKey: string): Promise<void> {
    if (!server) {
        return Promise.resolve();
    }
    const store = getStore(server);
    store.vars = null;
    store.error = null;
    return fetchEnvVars(server, apiKey, true);
}

export function usePTEnv(key: string, server: string, apiKey: string) {
    const subscribe = useCallback(
        (onStoreChange: () => void) => {
            const currentStore = getStore(server);
            currentStore.subscribers.add(onStoreChange);
            return () => {
                currentStore.subscribers.delete(onStoreChange);
            };
        },
        [server],
    );

    const getSnapshot = useCallback(() => getStore(server).snapshot, [server]);
    const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

    useEffect(() => {
        const currentStore = getStore(server);
        if (currentStore.vars === null && !currentStore.inFlight) {
            void fetchEnvVars(server, apiKey);
        }
    }, [server, apiKey, snapshot.invalidationVersion]);

    const refetch = useCallback(() => refetchPTEnv(server, apiKey), [server, apiKey]);

    const setValue = useCallback(
        async (value: string) => {
            const ptUrl = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
            if (!ptUrl) {
                throw new Error('NEXT_PUBLIC_PT_URL environment variable is not set');
            }

            if (!server || !apiKey) {
                throw new Error('Server ID and API key are required for setValue');
            }

            const store = getStore(server);
            const invalidationVersion = store.invalidationVersion;
            const requestVersionBeforePut = store.requestVersion;
            const hadInFlightBeforePut = store.inFlight !== null;
            const url = `${ptUrl}/api/client/servers/${server}/startup/variable`;

            const res = await fetch(url, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify({ key, value }),
            });

            if (!res.ok) {
                const errorText = await res.text();
                throw new Error(`Update failed: ${res.status} ${res.statusText} - ${errorText}`);
            }

            const invalidatedDuringPut = store.invalidationVersion !== invalidationVersion;
            const fetchOverlappedPut =
                hadInFlightBeforePut ||
                store.inFlight !== null ||
                store.requestVersion !== requestVersionBeforePut;

            if (invalidatedDuringPut || fetchOverlappedPut) {
                // An invalidation or GET fetch overlapped with this PUT, so the cache may be
                // stale or receive pre-PUT data; trigger a fresh fetch to converge.
                void refetchPTEnv(server, apiKey);
            } else {
                store.vars = { ...(store.vars ?? {}), [key]: value };
                notify(server);
            }
        },
        [apiKey, key, server],
    );

    const currentValue = snapshot.vars?.[key] ?? null;
    const loading = snapshot.loading || (snapshot.vars === null && snapshot.error === null);

    return {
        value: currentValue,
        loading,
        error: snapshot.error,
        setValue,
        refetch,
    };
}

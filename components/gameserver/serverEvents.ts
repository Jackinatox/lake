// Small event hub for server state notifications (install/restore)
type Listener = (payload?: any) => void;

const listeners: Record<string, Listener[]> = {};

// Persists recent reinstall triggers across route transitions (e.g. ChangeGameConfigClient ->
// ServerLoader) where ServerLoader is unmounted at the moment notifyReinstallStarted is called.
const PENDING_REINSTALL_TTL_MS = 3 * 60 * 1000;
const pendingReinstalls = new Map<string, number>();

export function on(event: string, cb: Listener) {
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push(cb);
    return () => {
        listeners[event] = listeners[event].filter((l) => l !== cb);
    };
}

export function emit(event: string, payload?: any) {
    (listeners[event] || []).slice().forEach((cb) => cb(payload));
}

export function getPendingReinstallStartedAt(serverId: string): number | null {
    const startedAt = pendingReinstalls.get(serverId);
    if (startedAt === undefined) return null;
    if (Date.now() - startedAt > PENDING_REINSTALL_TTL_MS) {
        pendingReinstalls.delete(serverId);
        return null;
    }
    return startedAt;
}

export function hasPendingReinstall(serverId: string): boolean {
    return getPendingReinstallStartedAt(serverId) !== null;
}

export function clearPendingReinstall(serverId: string): void {
    pendingReinstalls.delete(serverId);
}

// Convenience helpers
export const notifyRestoreStarted = (serverId: string) => emit('restore_started', { serverId });
export const notifyRestoreStopped = (serverId: string) => emit('restore_stopped', { serverId });
export const notifyReinstallStarted = (serverId: string) => {
    pendingReinstalls.set(serverId, Date.now());
    emit('reinstall_started', { serverId });
};
export const notifyReinstallStopped = (serverId: string) => {
    pendingReinstalls.delete(serverId);
    emit('reinstall_stopped', { serverId });
};

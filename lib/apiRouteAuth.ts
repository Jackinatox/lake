import { auth } from '@/auth';
import { type ApiKeyPermission, permissionsToRecord } from '@/lib/apiKeyPermissions';
import { logger } from '@/lib/logger';
import prisma from '@/lib/prisma';
import { headers } from 'next/headers';

interface BanState {
    banned?: boolean | null;
    banExpires?: Date | string | null;
}

/**
 * Matches Better Auth's admin plugin ban semantics:
 * a user is banned when `banned === true` and `banExpires` is either unset or not yet in the past.
 */
export function isUserBanned(user: BanState, nowMs: number = Date.now()): boolean {
    if (!user.banned) return false;
    if (!user.banExpires) return true;
    const expiresAt = new Date(user.banExpires).getTime();
    if (Number.isNaN(expiresAt)) return true;
    return expiresAt >= nowMs;
}

function getRequestLogContext(req: Request) {
    try {
        return logger.extractRequestContext(req);
    } catch {
        return logger.extractHeadersContext(req.headers);
    }
}

/**
 * Guard an admin API route with either a valid API key owned by an active admin user,
 * or an active admin session.
 *
 * API key authorization always verifies that the key's owning user (`key.referenceId`)
 * still exists, is not banned, and still holds `role === 'admin'`. This ensures that
 * demoted or banned admins cannot continue accessing admin routes via previously created keys.
 *
 * Returns `null` if authorized, or a `Response` to send back if not.
 *
 * @example
 * export async function GET(req: Request) {
 *     const denied = await requireApiKeyOrAdmin(req, ApiKeyPermission.READ_PROMETHEUS_METRICS);
 *     if (denied) return denied;
 *     // … authorized
 * }
 */
export async function requireApiKeyOrAdmin(
    req: Request,
    permission: ApiKeyPermission,
): Promise<Response | null> {
    const bearer = req.headers
        .get('authorization')
        ?.replace(/^Bearer\s+/i, '')
        .trim();
    if (bearer) {
        const reqCtx = getRequestLogContext(req);
        const verification = await auth.api.verifyApiKey({
            body: {
                key: bearer,
                permissions: permissionsToRecord([permission]),
            },
        });

        if (!verification.valid) {
            await logger.warn(
                'Rejected API key request: key verification failed',
                'AUTHENTICATION',
                {
                    ...reqCtx,
                    details: {
                        permission,
                        reason: 'invalid_key',
                        errorCode: verification.error?.code ?? null,
                    },
                },
            );
            return new Response('Forbidden\n', { status: 403 });
        }

        const verifiedKey = verification.key;
        const ownerId = verifiedKey?.referenceId;
        if (!verifiedKey || !ownerId) {
            await logger.warn(
                'Rejected API key request: missing owning user reference',
                'AUTHENTICATION',
                {
                    ...reqCtx,
                    details: {
                        permission,
                        keyId: verifiedKey?.id ?? null,
                        keyName: verifiedKey?.name ?? null,
                        reason: 'missing_owner_reference',
                    },
                },
            );
            return new Response('Unauthorized\n', { status: 401 });
        }

        const owner = await prisma.user.findUnique({
            where: { id: ownerId },
            select: {
                id: true,
                role: true,
                banned: true,
                banExpires: true,
            },
        });

        if (!owner) {
            // Do not set top-level `userId`: `Log.userId` has a foreign key to `User.id`.
            await logger.warn('Rejected API key request: owning user not found', 'AUTHENTICATION', {
                ...reqCtx,
                details: {
                    permission,
                    keyId: verifiedKey.id,
                    keyName: verifiedKey.name,
                    referenceId: ownerId,
                    reason: 'owner_not_found',
                },
            });
            return new Response('Unauthorized\n', { status: 401 });
        }

        if (isUserBanned(owner)) {
            await logger.warn('Rejected API key request: owning user is banned', 'AUTHENTICATION', {
                ...reqCtx,
                userId: owner.id,
                details: {
                    permission,
                    keyId: verifiedKey.id,
                    keyName: verifiedKey.name,
                    banExpires: owner.banExpires,
                    reason: 'owner_banned',
                },
            });
            return new Response('Forbidden\n', { status: 403 });
        }

        if (owner.role !== 'admin') {
            await logger.warn(
                'Rejected API key request: owning user is not an admin',
                'AUTHENTICATION',
                {
                    ...reqCtx,
                    userId: owner.id,
                    details: {
                        permission,
                        keyId: verifiedKey.id,
                        keyName: verifiedKey.name,
                        role: owner.role,
                        reason: 'owner_not_admin',
                    },
                },
            );
            return new Response('Forbidden\n', { status: 403 });
        }

        return null;
    }

    const session = await auth.api.getSession({ headers: await headers() });
    if (session?.user.role === 'admin' && !isUserBanned(session.user)) return null;

    return new Response('Unauthorized\n', { status: 401 });
}

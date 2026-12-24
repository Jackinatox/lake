import { APIError } from 'better-auth/api';
import { OAUTH_ERROR_CODES } from './oauthErrors';

export const OAUTH_ACCOUNT_LINKING_CONFIG = {
    enabled: true,
} as const;

export interface OAuthPolicyDeps {
    isTwoFactorEnabled: (userId: string) => Promise<boolean>;
    onReject?: (details: {
        reason: string;
        providerId?: string;
        action?: string;
        userId?: string;
        email?: string;
    }) => void | Promise<void>;
}

/**
 * Validates incoming OAuth identities via Better Auth's `user.validateUserInfo` hook
 * across `create-user`, `link-account`, and returning `sign-in` flows.
 */
export async function validateOAuthUserInfo(
    data: {
        user: { id?: unknown; email?: unknown; emailVerified?: unknown };
        source: { method: string; action: string; oauth?: { providerId: string } };
    },
    deps: OAuthPolicyDeps,
): Promise<{ error: string; errorDescription: string } | undefined> {
    if (data.source.method !== 'oauth') {
        return undefined;
    }

    const providerId = data.source.oauth?.providerId;
    const email = typeof data.user.email === 'string' ? data.user.email : undefined;
    const userId = typeof data.user.id === 'string' ? data.user.id : undefined;

    if (data.user.emailVerified !== true) {
        await deps.onReject?.({
            reason: OAUTH_ERROR_CODES.EMAIL_NOT_VERIFIED,
            providerId,
            action: data.source.action,
            userId,
            email,
        });
        return {
            error: OAUTH_ERROR_CODES.EMAIL_NOT_VERIFIED,
            errorDescription:
                'Please verify your email address with your OAuth provider before signing in.',
        };
    }

    if (data.source.action === 'sign-in' || data.source.action === 'link-account') {
        if (!userId || (await deps.isTwoFactorEnabled(userId))) {
            await deps.onReject?.({
                reason: OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
                providerId,
                action: data.source.action,
                userId,
                email,
            });
            return {
                error: OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
                errorDescription:
                    'Two-factor authentication is enabled on this account. Please sign in with your email and password.',
            };
        }
    }

    return undefined;
}

/**
 * Defense-in-depth guard for `databaseHooks.account.create.before` so non-credential
 * provider accounts cannot be linked to a user who has 2FA enabled even on code paths
 * that skip `validateUserInfo` (such as `idToken`-based linking).
 */
export async function assertOAuthAccountCreateAllowed(
    account: { userId: string; providerId: string },
    deps: OAuthPolicyDeps,
): Promise<void> {
    if (account.providerId === 'credential') {
        return;
    }

    if (await deps.isTwoFactorEnabled(account.userId)) {
        await deps.onReject?.({
            reason: OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
            providerId: account.providerId,
            action: 'account-create',
            userId: account.userId,
        });
        throw new APIError('FORBIDDEN', {
            code: OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
            message:
                'Two-factor authentication is enabled on this account. OAuth account linking is not allowed.',
        });
    }
}

/**
 * Returns whether the endpoint context represents an OAuth sign-in or callback request.
 */
export function isOAuthSignInContext(
    context: { path?: string; request?: Request | null } | null | undefined,
): boolean {
    if (context?.path === '/callback/:id' || context?.path === '/sign-in/social') {
        return true;
    }

    const requestUrl = context?.request?.url;
    if (!requestUrl) {
        return false;
    }

    try {
        const pathname = new URL(requestUrl).pathname.replace(/\/+$/, '');
        return pathname.includes('/callback/') || pathname.endsWith('/sign-in/social');
    } catch {
        return false;
    }
}

/**
 * Defense-in-depth guard for `databaseHooks.session.create.before` ensuring an OAuth
 * callback or social sign-in can never mint a session for a 2FA-enabled account.
 */
export async function assertOAuthSessionCreateAllowed(
    session: { userId: string },
    context: { path?: string; request?: Request | null } | null | undefined,
    deps: OAuthPolicyDeps,
): Promise<void> {
    if (!isOAuthSignInContext(context)) {
        return;
    }

    if (await deps.isTwoFactorEnabled(session.userId)) {
        await deps.onReject?.({
            reason: OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
            action: 'session-create',
            userId: session.userId,
        });
        throw new APIError('FORBIDDEN', {
            code: OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
            message:
                'Two-factor authentication is enabled on this account. Please sign in with your email and password.',
        });
    }
}

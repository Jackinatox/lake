export const OAUTH_ERROR_CODES = {
    TWO_FACTOR_OAUTH_NOT_SUPPORTED: 'two_factor_oauth_not_supported',
    EMAIL_NOT_VERIFIED: 'email_not_verified',
    ACCOUNT_NOT_LINKED: 'account_not_linked',
    EMAIL_NOT_FOUND: 'email_not_found',
    ACCESS_DENIED: 'access_denied',
} as const;

export type LoginOAuthErrorKey =
    | 'twoFactorOAuthNotSupported'
    | 'oauthEmailNotVerified'
    | 'oauthAccountNotLinked'
    | 'oauthEmailNotFound'
    | 'oauthCancelled'
    | 'oauthFailed';

const OAUTH_ERROR_KEY_MAP: Record<string, LoginOAuthErrorKey> = {
    [OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED]: 'twoFactorOAuthNotSupported',
    [OAUTH_ERROR_CODES.EMAIL_NOT_VERIFIED]: 'oauthEmailNotVerified',
    [OAUTH_ERROR_CODES.ACCOUNT_NOT_LINKED]: 'oauthAccountNotLinked',
    [OAUTH_ERROR_CODES.EMAIL_NOT_FOUND]: 'oauthEmailNotFound',
    [OAUTH_ERROR_CODES.ACCESS_DENIED]: 'oauthCancelled',
};

/**
 * Maps a raw OAuth `error` query parameter onto a known translation key under
 * `RegisterLogin.login.errors`, falling back to `oauthFailed` so untrusted
 * query strings are never reflected verbatim into the UI.
 */
export function resolveLoginOAuthErrorKey(rawError?: string | null): LoginOAuthErrorKey | null {
    const normalized = rawError?.trim().toLowerCase();
    if (!normalized) {
        return null;
    }
    // `hasOwn`: `?error=constructor` would otherwise resolve to an inherited property.
    return Object.hasOwn(OAUTH_ERROR_KEY_MAP, normalized)
        ? OAUTH_ERROR_KEY_MAP[normalized]
        : 'oauthFailed';
}

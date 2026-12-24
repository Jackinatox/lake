import { afterEach, describe, expect, test } from 'bun:test';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { APIError } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins';
import { OAUTH_ERROR_CODES, resolveLoginOAuthErrorKey } from './oauthErrors';
import {
    OAUTH_ACCOUNT_LINKING_CONFIG,
    type OAuthPolicyDeps,
    assertOAuthAccountCreateAllowed,
    assertOAuthSessionCreateAllowed,
    isOAuthSignInContext,
    validateOAuthUserInfo,
} from './oauthPolicy';

describe('resolveLoginOAuthErrorKey', () => {
    test('returns null for empty, null, or undefined values', () => {
        expect(resolveLoginOAuthErrorKey(undefined)).toBeNull();
        expect(resolveLoginOAuthErrorKey(null)).toBeNull();
        expect(resolveLoginOAuthErrorKey('')).toBeNull();
        expect(resolveLoginOAuthErrorKey('   ')).toBeNull();
    });

    test('maps known OAuth error codes case-insensitively and trimmed', () => {
        expect(resolveLoginOAuthErrorKey('two_factor_oauth_not_supported')).toBe(
            'twoFactorOAuthNotSupported',
        );
        expect(resolveLoginOAuthErrorKey('  TWO_FACTOR_OAUTH_NOT_SUPPORTED  ')).toBe(
            'twoFactorOAuthNotSupported',
        );
        expect(resolveLoginOAuthErrorKey('email_not_verified')).toBe('oauthEmailNotVerified');
        expect(resolveLoginOAuthErrorKey('ACCOUNT_NOT_LINKED')).toBe('oauthAccountNotLinked');
        expect(resolveLoginOAuthErrorKey('email_not_found')).toBe('oauthEmailNotFound');
        expect(resolveLoginOAuthErrorKey('access_denied')).toBe('oauthCancelled');
    });

    test('falls back to oauthFailed for unknown error strings', () => {
        expect(resolveLoginOAuthErrorKey('something_else')).toBe('oauthFailed');
        expect(resolveLoginOAuthErrorKey('<script>alert(1)</script>')).toBe('oauthFailed');
        expect(resolveLoginOAuthErrorKey('constructor')).toBe('oauthFailed');
        expect(resolveLoginOAuthErrorKey('__proto__')).toBe('oauthFailed');
    });
});

describe('validateOAuthUserInfo', () => {
    test('ignores non-OAuth methods even when emailVerified is false', async () => {
        const result = await validateOAuthUserInfo(
            {
                user: { id: 'u1', email: 'user@example.com', emailVerified: false },
                source: { method: 'admin', action: 'create-user' },
            },
            { isTwoFactorEnabled: async () => true },
        );
        expect(result).toBeUndefined();

        const emailPwdResult = await validateOAuthUserInfo(
            {
                user: { id: 'u1', email: 'user@example.com', emailVerified: false },
                source: { method: 'email-password', action: 'create-user' },
            },
            { isTwoFactorEnabled: async () => true },
        );
        expect(emailPwdResult).toBeUndefined();
    });

    test('rejects OAuth create-user, link-account, and sign-in when emailVerified is not true', async () => {
        for (const action of ['create-user', 'link-account', 'sign-in'] as const) {
            for (const emailVerified of [false, undefined, null]) {
                const rejections: Array<{ reason: string; action?: string }> = [];
                const result = await validateOAuthUserInfo(
                    {
                        user: { id: 'u1', email: 'victim@example.com', emailVerified },
                        source: {
                            method: 'oauth',
                            action,
                            oauth: { providerId: 'discord' },
                        },
                    },
                    {
                        isTwoFactorEnabled: async () => false,
                        onReject: (details) => {
                            rejections.push(details);
                        },
                    },
                );
                expect(result?.error).toBe(OAUTH_ERROR_CODES.EMAIL_NOT_VERIFIED);
                expect(rejections).toHaveLength(1);
                expect(rejections[0]).toMatchObject({
                    reason: OAUTH_ERROR_CODES.EMAIL_NOT_VERIFIED,
                    action,
                });
            }
        }
    });

    test('rejects OAuth sign-in and link-account when 2FA is enabled or user id is missing', async () => {
        for (const action of ['sign-in', 'link-account'] as const) {
            const result = await validateOAuthUserInfo(
                {
                    user: { id: 'u-2fa', email: 'admin@example.com', emailVerified: true },
                    source: { method: 'oauth', action, oauth: { providerId: 'google' } },
                },
                { isTwoFactorEnabled: async () => true },
            );
            expect(result?.error).toBe(OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED);

            const missingIdResult = await validateOAuthUserInfo(
                {
                    user: { email: 'admin@example.com', emailVerified: true },
                    source: { method: 'oauth', action, oauth: { providerId: 'google' } },
                },
                { isTwoFactorEnabled: async () => false },
            );
            expect(missingIdResult?.error).toBe(OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED);
        }
    });

    test('allows verified OAuth create-user, link-account, and sign-in without 2FA', async () => {
        for (const action of ['create-user', 'link-account', 'sign-in'] as const) {
            const result = await validateOAuthUserInfo(
                {
                    user: { id: 'u1', email: 'user@example.com', emailVerified: true },
                    source: { method: 'oauth', action, oauth: { providerId: 'discord' } },
                },
                { isTwoFactorEnabled: async () => false },
            );
            expect(result).toBeUndefined();
        }
    });
});

describe('assertOAuthAccountCreateAllowed', () => {
    test('allows credential accounts even when 2FA is enabled', async () => {
        await expect(
            assertOAuthAccountCreateAllowed(
                { userId: 'u-2fa', providerId: 'credential' },
                { isTwoFactorEnabled: async () => true },
            ),
        ).resolves.toBeUndefined();
    });

    test('throws FORBIDDEN APIError for OAuth providers when 2FA is enabled', async () => {
        for (const providerId of ['discord', 'google']) {
            let caught: unknown;
            try {
                await assertOAuthAccountCreateAllowed(
                    { userId: 'u-2fa', providerId },
                    { isTwoFactorEnabled: async () => true },
                );
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(APIError);
            expect((caught as APIError).status).toBe('FORBIDDEN');
            expect((caught as APIError).body?.code).toBe(
                OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
            );
        }
    });

    test('allows OAuth providers when 2FA is disabled', async () => {
        await expect(
            assertOAuthAccountCreateAllowed(
                { userId: 'u1', providerId: 'discord' },
                { isTwoFactorEnabled: async () => false },
            ),
        ).resolves.toBeUndefined();
    });
});

describe('isOAuthSignInContext and assertOAuthSessionCreateAllowed', () => {
    test('detects OAuth paths via context.path or context.request.url', () => {
        expect(isOAuthSignInContext({ path: '/callback/:id' })).toBe(true);
        expect(isOAuthSignInContext({ path: '/sign-in/social' })).toBe(true);
        expect(
            isOAuthSignInContext({
                request: new Request('http://localhost:3000/api/auth/callback/discord?code=1'),
            }),
        ).toBe(true);
        expect(
            isOAuthSignInContext({
                request: new Request('http://localhost:3000/api/auth/sign-in/social'),
            }),
        ).toBe(true);
        expect(isOAuthSignInContext({ path: '/sign-in/email' })).toBe(false);
        expect(isOAuthSignInContext({ path: '/two-factor/verify-totp' })).toBe(false);
        expect(isOAuthSignInContext(null)).toBe(false);
    });

    test('allows non-OAuth session creation when 2FA is enabled', async () => {
        await expect(
            assertOAuthSessionCreateAllowed(
                { userId: 'u-2fa' },
                { path: '/sign-in/email' },
                { isTwoFactorEnabled: async () => true },
            ),
        ).resolves.toBeUndefined();
        await expect(
            assertOAuthSessionCreateAllowed(
                { userId: 'u-2fa' },
                { path: '/two-factor/verify-totp' },
                { isTwoFactorEnabled: async () => true },
            ),
        ).resolves.toBeUndefined();
    });

    test('throws FORBIDDEN APIError for OAuth session creation when 2FA is enabled', async () => {
        for (const context of [{ path: '/callback/:id' }, { path: '/sign-in/social' }]) {
            let caught: unknown;
            try {
                await assertOAuthSessionCreateAllowed({ userId: 'u-2fa' }, context, {
                    isTwoFactorEnabled: async () => true,
                });
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(APIError);
            expect((caught as APIError).status).toBe('FORBIDDEN');
            expect((caught as APIError).body?.code).toBe(
                OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
            );
        }
    });

    test('allows OAuth session creation when 2FA is disabled', async () => {
        await expect(
            assertOAuthSessionCreateAllowed(
                { userId: 'u1' },
                { path: '/callback/:id' },
                { isTwoFactorEnabled: async () => false },
            ),
        ).resolves.toBeUndefined();
    });
});

interface MockDiscordUser {
    id: string;
    email: string;
    emailVerified: boolean;
    name: string;
}

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
});

function createTestAuth(
    initialDb: {
        user?: Array<Record<string, unknown>>;
        account?: Array<Record<string, unknown>>;
        session?: Array<Record<string, unknown>>;
        verification?: Array<Record<string, unknown>>;
        twoFactor?: Array<Record<string, unknown>>;
    },
    discordProfile: MockDiscordUser,
) {
    const db = {
        user: [...(initialDb.user ?? [])],
        account: [...(initialDb.account ?? [])],
        session: [...(initialDb.session ?? [])],
        verification: [...(initialDb.verification ?? [])],
        twoFactor: [...(initialDb.twoFactor ?? [])],
    };

    const deps: OAuthPolicyDeps = {
        isTwoFactorEnabled: async (userId: string) => {
            const found = db.user.find((u) => u.id === userId);
            return Boolean(found?.twoFactorEnabled);
        },
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://discord.com/api/oauth2/token') {
            return new Response(
                JSON.stringify({
                    access_token: 'mock-discord-access-token',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'identify email',
                }),
                {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                },
            );
        }
        return originalFetch(input, init);
    }) as typeof fetch;

    const auth = betterAuth({
        baseURL: 'http://localhost:3000',
        secret: 'test-secret-with-at-least-32-characters-long',
        logger: {
            log: () => {},
        },
        database: memoryAdapter(db),
        account: {
            accountLinking: OAUTH_ACCOUNT_LINKING_CONFIG,
        },
        onAPIError: {
            errorURL: '/login',
        },
        emailAndPassword: {
            enabled: true,
            requireEmailVerification: true,
            disableSignUp: true,
        },
        user: {
            validateUserInfo: async (data) => validateOAuthUserInfo(data, deps),
        },
        socialProviders: {
            discord: {
                clientId: 'discord-client-id',
                clientSecret: 'discord-client-secret',
                getUserInfo: async () => ({
                    user: {
                        name: discordProfile.name,
                        email: discordProfile.email,
                        emailVerified: discordProfile.emailVerified,
                        image: 'https://cdn.discordapp.com/embed/avatars/0.png',
                    },
                    data: {
                        id: discordProfile.id,
                        username: discordProfile.name,
                        discriminator: '0',
                        global_name: discordProfile.name,
                        avatar: null,
                        mfa_enabled: false,
                        banner: null,
                        accent_color: null,
                        locale: 'en-US',
                        verified: discordProfile.emailVerified,
                        email: discordProfile.email,
                        flags: 0,
                        premium_type: 0,
                        public_flags: 0,
                        display_name: discordProfile.name,
                        avatar_decoration: null,
                        banner_color: null,
                        image_url: 'https://cdn.discordapp.com/embed/avatars/0.png',
                        bot: false,
                        system: false,
                    },
                }),
            },
        },
        plugins: [
            twoFactor({
                issuer: 'Scyed',
            }),
        ],
        databaseHooks: {
            account: {
                create: {
                    before: async (account) => {
                        await assertOAuthAccountCreateAllowed(account, deps);
                    },
                },
            },
            session: {
                create: {
                    before: async (session, context) => {
                        await assertOAuthSessionCreateAllowed(session, context, deps);
                    },
                },
            },
        },
    });

    return { auth, db };
}

function buildCookieHeader(setCookies: string[]): string {
    return setCookies
        .map((entry) => entry.split(';')[0])
        .filter(Boolean)
        .join('; ');
}

async function runDiscordOAuthFlow(auth: ReturnType<typeof createTestAuth>['auth']) {
    const startRes = await auth.handler(
        new Request('http://localhost:3000/api/auth/sign-in/social', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: 'http://localhost:3000',
            },
            body: JSON.stringify({
                provider: 'discord',
                callbackURL: '/gameserver',
                errorCallbackURL: '/login',
            }),
        }),
    );
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as { url: string; redirect: boolean };
    const authUrl = new URL(startBody.url);
    const state = authUrl.searchParams.get('state');
    expect(state).toBeTruthy();

    const cookieHeader = buildCookieHeader(startRes.headers.getSetCookie());
    expect(cookieHeader).not.toBe('');

    const callbackRes = await auth.handler(
        new Request(
            `http://localhost:3000/api/auth/callback/discord?code=test-auth-code&state=${encodeURIComponent(state!)}`,
            {
                method: 'GET',
                headers: {
                    cookie: cookieHeader,
                },
            },
        ),
    );
    return callbackRes;
}

describe('Better Auth OAuth linking & 2FA integration', () => {
    test('Case 1: rejects unverified Discord implicit link onto existing verified user', async () => {
        const now = new Date();
        const { auth, db } = createTestAuth(
            {
                user: [
                    {
                        id: 'user-victim',
                        name: 'Victim',
                        email: 'victim@example.com',
                        emailVerified: true,
                        twoFactorEnabled: false,
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
                account: [
                    {
                        id: 'acc-victim-cred',
                        accountId: 'user-victim',
                        providerId: 'credential',
                        userId: 'user-victim',
                        password: 'hashed-password',
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
            },
            {
                id: 'discord-attacker-1',
                email: 'victim@example.com',
                emailVerified: false,
                name: 'Attacker',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        expect(res.status).toBe(302);
        const location = res.headers.get('location') ?? '';
        expect(location).toStartWith('/login');
        expect(new URL(location, 'http://localhost:3000').searchParams.get('error')).toBe(
            'account_not_linked',
        );
        expect(res.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
            false,
        );
        expect(db.account).toHaveLength(1);
        expect(db.session).toHaveLength(0);
    });

    test('Case 2: rejects unverified Discord new signup without issuing a session', async () => {
        const { auth, db } = createTestAuth(
            {},
            {
                id: 'discord-unverified-new',
                email: 'new@example.com',
                emailVerified: false,
                name: 'NewUnverified',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        expect(res.status).toBe(302);
        const location = res.headers.get('location') ?? '';
        expect(location).toStartWith('/login');
        expect(new URL(location, 'http://localhost:3000').searchParams.get('error')).toBe(
            OAUTH_ERROR_CODES.EMAIL_NOT_VERIFIED,
        );
        expect(res.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
            false,
        );
        expect(db.user).toHaveLength(0);
        expect(db.account).toHaveLength(0);
        expect(db.session).toHaveLength(0);
    });

    test('Case 3: rejects verified Discord implicit link onto 2FA-enabled account', async () => {
        const now = new Date();
        const { auth, db } = createTestAuth(
            {
                user: [
                    {
                        id: 'user-admin',
                        name: 'Admin',
                        email: 'admin@example.com',
                        emailVerified: true,
                        twoFactorEnabled: true,
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
                account: [
                    {
                        id: 'acc-admin-cred',
                        accountId: 'user-admin',
                        providerId: 'credential',
                        userId: 'user-admin',
                        password: 'hashed-password',
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
            },
            {
                id: 'discord-admin-1',
                email: 'admin@example.com',
                emailVerified: true,
                name: 'AdminDiscord',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        expect(res.status).toBe(302);
        const location = res.headers.get('location') ?? '';
        expect(location).toStartWith('/login');
        expect(new URL(location, 'http://localhost:3000').searchParams.get('error')).toBe(
            OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
        );
        expect(res.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
            false,
        );
        expect(db.account).toHaveLength(1);
        expect(db.session).toHaveLength(0);
    });

    test('Case 4: rejects already-linked Discord login for 2FA-enabled account', async () => {
        const now = new Date();
        const { auth, db } = createTestAuth(
            {
                user: [
                    {
                        id: 'user-admin-2',
                        name: 'Admin2',
                        email: 'admin2@example.com',
                        emailVerified: true,
                        twoFactorEnabled: true,
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
                account: [
                    {
                        id: 'acc-admin2-discord',
                        accountId: 'discord-admin-2',
                        providerId: 'discord',
                        userId: 'user-admin-2',
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
            },
            {
                id: 'discord-admin-2',
                email: 'admin2@example.com',
                emailVerified: true,
                name: 'Admin2',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        expect(res.status).toBe(302);
        const location = res.headers.get('location') ?? '';
        expect(location).toStartWith('/login');
        expect(new URL(location, 'http://localhost:3000').searchParams.get('error')).toBe(
            OAUTH_ERROR_CODES.TWO_FACTOR_OAUTH_NOT_SUPPORTED,
        );
        expect(res.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
            false,
        );
        expect(db.session).toHaveLength(0);
    });

    test('Case 5: allows legitimate verified Discord implicit link without 2FA', async () => {
        const now = new Date();
        const { auth, db } = createTestAuth(
            {
                user: [
                    {
                        id: 'user-legit',
                        name: 'LegitUser',
                        email: 'user@example.com',
                        emailVerified: true,
                        twoFactorEnabled: false,
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
                account: [
                    {
                        id: 'acc-legit-google',
                        accountId: 'google-legit-1',
                        providerId: 'google',
                        userId: 'user-legit',
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
            },
            {
                id: 'discord-legit-1',
                email: 'user@example.com',
                emailVerified: true,
                name: 'LegitUser',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/gameserver');
        expect(res.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
            true,
        );
        expect(db.account).toHaveLength(2);
        expect(db.account.some((acc) => acc.providerId === 'discord')).toBe(true);
        expect(db.session).toHaveLength(1);
    });

    test('Case 6: allows legitimate verified Discord new signup', async () => {
        const { auth, db } = createTestAuth(
            {},
            {
                id: 'discord-fresh-1',
                email: 'fresh@example.com',
                emailVerified: true,
                name: 'FreshUser',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/gameserver');
        expect(res.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
            true,
        );
        expect(db.user).toHaveLength(1);
        expect(db.account).toHaveLength(1);
        expect(db.session).toHaveLength(1);
    });

    test('Case 7: signs in linked users whose local email is unverified', async () => {
        for (const localEmail of ['linked@example.com', 'other@example.com']) {
            const now = new Date();
            const { auth, db } = createTestAuth(
                {
                    user: [
                        {
                            id: 'user-linked',
                            name: 'Linked',
                            email: localEmail,
                            emailVerified: false,
                            twoFactorEnabled: false,
                            createdAt: now,
                            updatedAt: now,
                        },
                    ],
                    account: [
                        {
                            id: 'acc-linked-discord',
                            accountId: 'discord-linked-1',
                            providerId: 'discord',
                            userId: 'user-linked',
                            createdAt: now,
                            updatedAt: now,
                        },
                    ],
                },
                {
                    id: 'discord-linked-1',
                    email: 'linked@example.com',
                    emailVerified: true,
                    name: 'Linked',
                },
            );

            const res = await runDiscordOAuthFlow(auth);
            expect(res.headers.get('location')).toBe('/gameserver');
            expect(db.session).toHaveLength(1);
        }
    });

    test('Case 8: does not link a verified Discord onto an unverified local account', async () => {
        const now = new Date();
        const { auth, db } = createTestAuth(
            {
                user: [
                    {
                        id: 'user-prehijack',
                        name: 'PreHijack',
                        email: 'user@example.com',
                        emailVerified: false,
                        twoFactorEnabled: false,
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
            },
            {
                id: 'discord-owner-1',
                email: 'user@example.com',
                emailVerified: true,
                name: 'Owner',
            },
        );

        const res = await runDiscordOAuthFlow(auth);
        const location = res.headers.get('location') ?? '';
        expect(new URL(location, 'http://localhost:3000').searchParams.get('error')).toBe(
            'account_not_linked',
        );
        expect(db.account).toHaveLength(0);
        expect(db.session).toHaveLength(0);
    });
});

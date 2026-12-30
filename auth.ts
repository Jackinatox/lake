import { apiKey } from '@better-auth/api-key';
import { randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { admin, captcha, lastLoginMethod, twoFactor, username } from 'better-auth/plugins';
import generateUniqueUserName from './lib/auth/generateUniqueUserName';
import {
    OAUTH_ACCOUNT_LINKING_CONFIG,
    type OAuthPolicyDeps,
    assertOAuthAccountCreateAllowed,
    assertOAuthSessionCreateAllowed,
    validateOAuthUserInfo,
} from './lib/auth/oauthPolicy';
import {
    sendConfirmEmail,
    sendPasswordResetSuccessEmail,
    sendResetPasswordEmail,
} from './lib/email/sendEmailEmailsFromLake';
import { isDevServer, isLoopbackUrl } from './lib/devMode';
import { logger } from './lib/logger';
import { captureServerEvent } from './lib/posthog';
import prisma from './lib/prisma';
import { createPtClient } from './lib/Pterodactyl/ptAdminClient';
import createUserApiKey from './lib/Pterodactyl/userApiKey';
import { AUTH_USERNAME_MAX_LENGTH, AUTH_USERNAME_MIN_LENGTH } from './lib/validation/auth';
import { sendInfoNotification } from './lib/Notifications/telegram';

function extractIp(request?: Request | null): string | undefined {
    if (!request) return undefined;
    return (
        request.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
        request.headers.get('x-real-ip') ||
        undefined
    );
}

function extractUserAgent(request?: Request | null): string | undefined {
    return request?.headers.get('user-agent') || undefined;
}

function generateRandomPassword(length: number = 32): string {
    return randomBytes(length).toString('base64url').slice(0, length);
}

async function isUserTwoFactorEnabled(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { twoFactorEnabled: true },
    });
    return Boolean(user?.twoFactorEnabled);
}

function buildOAuthPolicyDeps(
    context?: { path?: string; request?: Request | null } | null,
): OAuthPolicyDeps {
    const req = context?.request as Request | undefined;
    return {
        isTwoFactorEnabled: isUserTwoFactorEnabled,
        onReject: async (details) => {
            await logger.warn(`OAuth request rejected (${details.reason})`, 'AUTHENTICATION', {
                userId: details.userId,
                ipAddress: extractIp(req),
                userAgent: extractUserAgent(req),
                path: context?.path,
                details,
            });
        },
    };
}

export const auth = betterAuth({
    logger: {
        // Better Auth's log callback must be synchronous, so we fire-and-forget
        // the async logger calls. The logger's internal try/catch ensures it
        // never rejects, so unhandled rejection warnings cannot occur.
        // Without `void` (or some rejection handler), an unhandled rejection
        // would cause Node.js ≥15 to terminate the process.
        log: (level, message, ...args) => {
            const ctx = args.length > 0 ? { details: { args } } : undefined;
            switch (level) {
                case 'error':
                    void logger.error(message, 'AUTHENTICATION', ctx);
                    break;
                case 'warn':
                    void logger.warn(message, 'AUTHENTICATION', ctx);
                    break;
                case 'info':
                    void logger.info(message, 'AUTHENTICATION', ctx);
                    break;
                case 'debug':
                    void logger.trace(message, 'AUTHENTICATION', ctx);
                    break;
                default:
                    void logger.info(message, 'AUTHENTICATION', ctx);
            }
        },
    },
    database: prismaAdapter(prisma, {
        provider: 'postgresql',
    }),
    account: {
        accountLinking: OAUTH_ACCOUNT_LINKING_CONFIG,
    },
    onAPIError: {
        errorURL: '/login',
    },
    advanced: {
        // Browsers share cookies across ports on localhost.
        ...(isDevServer &&
            process.env.LAKE_DEV_PORT && {
                cookiePrefix: `lake-${process.env.LAKE_DEV_PORT}`,
            }),
        database: { joins: true },
    },
    // BETTER_AUTH_URL (always trusted) is the public host. Under `next dev` also trust the page's
    // own origin when it is localhost, so the app works from a local/agent browser too.
    ...(isDevServer && {
        trustedOrigins: (request?: Request) => {
            const origin = request?.headers.get('origin');
            return isLoopbackUrl(origin) ? [origin] : [];
        },
    }),
    user: {
        additionalFields: {
            ptUserId: {
                type: 'number',
                optional: true,
                required: false,
                input: false,
            },
            ptKey: {
                type: 'string',
                optional: true,
                required: false,
                input: false,
            },
            stripeUserId: {
                type: 'string',
                optional: true,
                required: false,
                input: false,
            },
            ptUsername: {
                type: 'string',
                optional: true,
                required: false,
                input: false,
            },
        },
        validateUserInfo: async (data, context) => {
            return validateOAuthUserInfo(data, buildOAuthPolicyDeps(context));
        },
    },
    // No `requireEmailVerification` here: `validateUserInfo` above already refuses unverified
    // provider emails. The option checks the *local* user instead and would lock out users with a
    // linked provider whose local email was never verified.
    socialProviders: {
        discord: {
            clientId: process.env.DISCORD_CLIENT_ID!,
            clientSecret: process.env.DISCORD_CLIENT_SECRET!,
        },
        google: {
            clientId: process.env.GOOGLE_CLIENT_ID!,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
            prompt: 'select_account',
        },
    },
    emailAndPassword: {
        enabled: true,
        maxPasswordLength: 128,
        requireEmailVerification: true,
        disableSignUp: true,
        sendResetPassword: async ({ user, url, token }, request) => {
            await sendResetPasswordEmail(user.email, url, token);
        },
        onPasswordReset: async ({ user }, request) => {
            // Check if this was a password reset (via token) or password change (with current password)
            // Password reset comes from /reset-password endpoint, password change from /change-password
            const isPasswordChange = request?.url?.includes('/change-password');

            if (isPasswordChange) {
                await logger.info(
                    `Password for user ${user.email} has been changed.`,
                    'AUTHENTICATION',
                    { userId: user.id },
                );
                await sendPasswordResetSuccessEmail(
                    user.email,
                    `${process.env.NEXT_PUBLIC_APP_URL}/profile`,
                    user.name || '',
                    'change',
                );
            } else {
                await logger.info(
                    `Password for user ${user.email} has been reset.`,
                    'AUTHENTICATION',
                    { userId: user.id },
                );
                await sendPasswordResetSuccessEmail(
                    user.email,
                    `${process.env.NEXT_PUBLIC_APP_URL}/login`,
                    user.name || '',
                    'reset',
                );
            }
        },
    },
    emailVerification: {
        sendVerificationEmail: async ({ user, url }, request) => {
            await logger.info(`Verification email sent to ${user.email}`, 'AUTHENTICATION', {
                userId: user.id,
                ipAddress: extractIp(request),
                userAgent: extractUserAgent(request),
                details: { email: user.email },
            });
            await sendConfirmEmail(user.email, url);
        },
        sendOnSignUp: true,
        autoSignInAfterVerification: true,
    },
    plugins: [
        username({
            minUsernameLength: AUTH_USERNAME_MIN_LENGTH,
            maxUsernameLength: AUTH_USERNAME_MAX_LENGTH,
        }),
        apiKey({
            enableSessionForAPIKeys: false,
            enableMetadata: true,
            defaultPrefix: 'scyd_',
            rateLimit: { enabled: true, maxRequests: 5, timeWindow: 1000 * 2 }, // 5 reqs per 2s
        }),
        twoFactor({
            issuer: 'Scyed',
        }),
        lastLoginMethod({
            storeInDatabase: true,
        }),
        admin(),
        // No captcha under `next dev`, so agents and local testing can log in (docs/dev-agent-login.md).
        ...(isDevServer
            ? []
            : [
                  captcha({
                      provider: 'cloudflare-turnstile',
                      secretKey: process.env.CF_TURNSTILE_SECRET_KEY!,
                  }),
              ]),
    ],
    databaseHooks: {
        user: {
            create: {
                before: async (user, context) => {
                    const req = context?.request as Request | undefined;
                    const ip = extractIp(req);
                    const ua = extractUserAgent(req);
                    const path = req ? new URL(req.url).pathname : undefined;

                    // Email/password signups: defer PT account creation until email is verified
                    const isEmailSignup = path?.includes('/sign-up/email');

                    await logger.info(`New user signup attempt: ${user.email}`, 'AUTHENTICATION', {
                        ipAddress: ip,
                        userAgent: ua,
                        path,
                        details: { email: user.email, name: user.name, isEmailSignup },
                    });

                    captureServerEvent(user.email, 'user_signup_attempt', {
                        email: user.email,
                        ip,
                        userAgent: ua,
                        signupPath: path,
                        isEmailSignup,
                    });

                    if (isEmailSignup) {
                        // PT account will be provisioned in session.create.after once email is verified
                        return { data: user };
                    }

                    try {
                        const ptAdmin = createPtClient();
                        const ptUsername = await generateUniqueUserName(user.email);

                        const newPTUser = await ptAdmin.createUser({
                            firstName: user.name,
                            lastName: 'Scyed',
                            username: ptUsername,
                            email: user.email,
                            password: generateRandomPassword(),
                            externalId: user.id,
                        });

                        const newKey = await createUserApiKey(newPTUser.id);

                        await logger.info(
                            `User account created successfully: ${user.email}`,
                            'AUTHENTICATION',
                            {
                                ipAddress: ip,
                                userAgent: ua,
                                details: {
                                    email: user.email,
                                    ptUsername,
                                    ptUserId: newPTUser.id,
                                },
                            },
                        );

                        captureServerEvent(user.email, 'user_signup_success', {
                            email: user.email,
                            ip,
                            userAgent: ua,
                            ptUsername,
                        });

                        return {
                            data: {
                                ...user,
                                ptUserId: newPTUser.id,
                                ptKey: newKey,
                                ptUsername: ptUsername,
                            },
                        };
                    } catch (error) {
                        await logger.error(
                            `Failed to create user: ${user.email}`,
                            'AUTHENTICATION',
                            {
                                ipAddress: ip,
                                userAgent: ua,
                                details: {
                                    email: user.email,
                                    error: error instanceof Error ? error.message : String(error),
                                },
                            },
                        );
                        captureServerEvent(user.email, 'user_signup_failed', {
                            email: user.email,
                            ip,
                            userAgent: ua,
                            error: error instanceof Error ? error.message : String(error),
                        });
                        throw new Error('Failed to create user');
                    }
                },
                after: async (user, context) => {
                    try {
                        const req = context?.request as Request | undefined;
                        const path = req ? new URL(req.url).pathname : undefined;

                        // Determine signup method from path or by fetching accounts
                        let method = 'unknown';
                        if (path?.includes('/sign-up/email')) {
                            method = 'email';
                        } else if (path?.includes('/sign-up/discord')) {
                            method = 'discord';
                        } else if (path?.includes('/sign-up/google')) {
                            method = 'google';
                        } else {
                            // Fetch from database to determine OAuth provider
                            const account = await prisma.account.findFirst({
                                where: { userId: user.id },
                                select: { providerId: true },
                            });
                            if (account) {
                                method = account.providerId;
                            }
                        }

                        await sendInfoNotification({
                            title: 'Neuer user registriert',
                            message: `Email: ${user.email} | Method: ${method}`,
                        }).catch((error) => {
                            logger.error('Failed to send Telegram notification:', 'TELEGRAM', {
                                userId: user.id,
                                details: { error },
                            });
                        });

                        await logger.info(
                            `User registered: ${user.email} via ${method}`,
                            'AUTHENTICATION',
                            {
                                userId: user.id,
                                details: { email: user.email, method },
                            },
                        );
                    } catch (error) {
                        await logger.error(
                            `Error in user creation after hook: ${user.email}`,
                            'AUTHENTICATION',
                            {
                                userId: user.id,
                                details: {
                                    email: user.email,
                                    error: error instanceof Error ? error.message : String(error),
                                },
                            },
                        );
                    }
                },
            },
        },
        account: {
            create: {
                before: async (account, context) => {
                    await assertOAuthAccountCreateAllowed(account, buildOAuthPolicyDeps(context));
                },
            },
        },
        session: {
            create: {
                before: async (session, context) => {
                    await assertOAuthSessionCreateAllowed(
                        session,
                        context,
                        buildOAuthPolicyDeps(context),
                    );
                },
                after: async (session, context) => {
                    const req = context?.request as Request | undefined;
                    const ip = extractIp(req);
                    const ua = extractUserAgent(req);
                    const path = req ? new URL(req.url).pathname : undefined;

                    await logger.info(
                        `Session created for user ${session.userId}`,
                        'AUTHENTICATION',
                        {
                            userId: session.userId,
                            ipAddress: ip,
                            userAgent: ua,
                            path,
                            details: { sessionId: session.id },
                        },
                    );

                    captureServerEvent(session.userId, 'user_sign_in', {
                        userId: session.userId,
                        ip,
                        userAgent: ua,
                        signInPath: path,
                    });

                    // Provision PT account for email-verified users who don't have one yet
                    const dbUser = await prisma.user.findUnique({
                        where: { id: session.userId },
                        select: { ptUserId: true, email: true, name: true },
                    });

                    if (dbUser && !dbUser.ptUserId) {
                        try {
                            const ptAdmin = createPtClient();
                            const ptUsername = await generateUniqueUserName(dbUser.email);

                            const newPTUser = await ptAdmin.createUser({
                                firstName: dbUser.name,
                                lastName: 'Scyed',
                                username: ptUsername,
                                email: dbUser.email,
                                password: generateRandomPassword(),
                                externalId: session.userId,
                            });

                            const newKey = await createUserApiKey(newPTUser.id, session.userId);

                            await prisma.user.update({
                                where: { id: session.userId },
                                data: {
                                    ptUserId: newPTUser.id,
                                    ptKey: newKey,
                                    ptUsername,
                                },
                            });

                            await logger.info(
                                `PT account provisioned after email verification: ${dbUser.email}`,
                                'AUTHENTICATION',
                                {
                                    userId: session.userId,
                                    ipAddress: ip,
                                    userAgent: ua,
                                    details: {
                                        email: dbUser.email,
                                        ptUsername,
                                        ptUserId: newPTUser.id,
                                    },
                                },
                            );

                            captureServerEvent(session.userId, 'user_signup_success', {
                                email: dbUser.email,
                                ip,
                                userAgent: ua,
                                ptUsername,
                            });
                        } catch (error) {
                            await logger.error(
                                `Failed to provision PT account after email verification: ${dbUser.email}`,
                                'AUTHENTICATION',
                                {
                                    userId: session.userId,
                                    ipAddress: ip,
                                    userAgent: ua,
                                    details: {
                                        email: dbUser.email,
                                        error:
                                            error instanceof Error ? error.message : String(error),
                                    },
                                },
                            );
                        }
                    }
                },
            },
        },
    },
});

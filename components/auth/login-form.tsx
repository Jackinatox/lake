'use client';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { authClient } from '@/lib/auth-client';
import { resolveLoginOAuthErrorKey } from '@/lib/auth/oauthErrors';
import { cn } from '@/lib/utils';
import {
    AUTH_EMAIL_MAX_LENGTH,
    AUTH_PASSWORD_MAX_LENGTH,
    loginFormSchema,
} from '@/lib/validation/auth';
import { getValidationMessage } from '@/lib/validation/common';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Turnstile, type TurnstileInstance } from '@marsidev/react-turnstile';
import { isDevServer } from '@/lib/devMode';
import { AlertCircle, Eye, EyeOff } from 'lucide-react';
import { Link } from '@/i18n/navigation';

interface LoginFormProps extends React.ComponentProps<'div'> {
    initialError?: string | null;
}

export function LoginForm({ className, initialError, ...props }: LoginFormProps) {
    const t = useTranslations('RegisterLogin.login');
    const initialOAuthErrorKey = resolveLoginOAuthErrorKey(initialError);
    // The 2FA error asks the user to log in with email and password, so show that form right away
    const [showEmailForm, setShowEmailForm] = useState(
        initialOAuthErrorKey === 'twoFactorOAuthNotSupported',
    );
    const identifierRef = useRef<HTMLInputElement>(null);
    const [identifier, setIdentifier] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [oauthError, setOauthError] = useState<string | null>(
        initialOAuthErrorKey ? t(`errors.${initialOAuthErrorKey}`) : null,
    );
    const [loading, setLoading] = useState(false);
    const [turnstileToken, setTurnstileToken] = useState('');
    const turnstileRef = useRef<TurnstileInstance | undefined>(undefined);

    // preventScroll: the form is still expanding at this point
    useEffect(() => {
        if (showEmailForm) identifierRef.current?.focus({ preventScroll: true });
    }, [showEmailForm]);

    useEffect(() => {
        const errorKey = resolveLoginOAuthErrorKey(initialError);
        setOauthError(errorKey ? t(`errors.${errorKey}`) : null);
    }, [initialError, t]);

    const resetTurnstile = useCallback(() => {
        turnstileRef.current?.reset();
        setTurnstileToken('');
    }, []);

    const handleSubmit = useCallback(
        async (e: React.FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            setError(null);
            setOauthError(null);
            setLoading(true);
            try {
                const parsed = loginFormSchema.parse({ identity: identifier, password });
                const isEmail = parsed.identity.includes('@');

                const signInOpts = {
                    password: parsed.password,
                    callbackURL: '/gameserver',
                    fetchOptions: {
                        headers: { 'X-captcha-response': turnstileToken },
                    },
                };

                const { error } = isEmail
                    ? await authClient.signIn.email({ email: parsed.identity, ...signInOpts })
                    : await authClient.signIn.username({
                          username: parsed.identity,
                          ...signInOpts,
                      });

                if (error) {
                    resetTurnstile();
                    setError(error.message || t('errors.loginFailed'));
                }
            } catch (err: unknown) {
                resetTurnstile();
                setError(getValidationMessage(err) || t('errors.unexpected'));
            } finally {
                setLoading(false);
            }
        },
        [identifier, password, t, turnstileToken, resetTurnstile],
    );

    const handleSocialSignIn = useCallback(
        async (provider: 'discord' | 'google') => {
            setOauthError(null);
            setError(null);
            const { error } = await authClient.signIn.social({
                provider,
                callbackURL: '/gameserver',
                errorCallbackURL: '/login',
            });
            if (error) {
                setOauthError(error.message || t('errors.oauthFailed'));
            }
        },
        [t],
    );

    return (
        <div className={cn('flex flex-col gap-5 w-full', className)} {...props}>
            <Card className="rounded-2xl shadow-lg">
                <CardHeader className="text-center pb-4 pt-6 md:pt-8 md:[@media(max-height:850px)]:pt-5">
                    <CardTitle className="text-2xl font-bold">{t('title')}</CardTitle>
                </CardHeader>
                <CardContent className="px-4 pb-6 sm:px-6 md:px-8 md:pt-0 md:pb-8 md:[@media(max-height:850px)]:pb-5">
                    <form onSubmit={handleSubmit}>
                        <div className="flex flex-col gap-5">
                            {oauthError && (
                                <Alert variant="destructive">
                                    <AlertCircle className="h-4 w-4" />
                                    <AlertDescription>{oauthError}</AlertDescription>
                                </Alert>
                            )}

                            {/* OAuth buttons */}
                            <div className="flex flex-col gap-3">
                                <Button
                                    variant="outline"
                                    className="w-full h-11 rounded-lg text-base font-semibold"
                                    type="button"
                                    onClick={() => handleSocialSignIn('discord')}
                                >
                                    <svg
                                        xmlns="http://www.w3.org/2000/svg"
                                        viewBox="0 0 24 24"
                                        className="mr-1 size-5 shrink-0"
                                        style={{ fill: '#5865F2' }}
                                        fillRule="evenodd"
                                    >
                                        <path d="M18.942 5.556a16.299 16.299 0 0 0-4.126-1.297c-.178.321-.385.754-.529 1.097a15.175 15.175 0 0 0-4.573 0 11.583 11.583 0 0 0-.535-1.097 16.274 16.274 0 0 0-4.129 1.3c-2.611 3.946-3.319 7.794-2.965 11.587a16.494 16.494 0 0 0 5.061 2.593 12.65 12.65 0 0 0 1.084-1.785 10.689 10.689 0 0 1-1.707-.831c.143-.106.283-.217.418-.331 3.291 1.539 6.866 1.539 10.118 0 .137.114.277.225.418.331-.541.326-1.114.606-1.71.832a12.52 12.52 0 0 0 1.084 1.785 16.46 16.46 0 0 0 5.064-2.595c.415-4.396-.709-8.209-2.973-11.589zM8.678 14.813c-.988 0-1.798-.922-1.798-2.045s.793-2.047 1.798-2.047 1.815.922 1.798 2.047c.001 1.123-.793 2.045-1.798 2.045zm6.644 0c-.988 0-1.798-.922-1.798-2.045s.793-2.047 1.798-2.047 1.815.922 1.798 2.047c0 1.123-.793 2.045-1.798 2.045z" />
                                    </svg>
                                    {t('oauthDiscord')}
                                </Button>
                                <Button
                                    variant="outline"
                                    className="w-full h-11 rounded-lg text-base font-semibold"
                                    type="button"
                                    onClick={() => handleSocialSignIn('google')}
                                >
                                    <svg
                                        xmlns="http://www.w3.org/2000/svg"
                                        viewBox="0 0 24 24"
                                        className="mr-1 size-5 shrink-0"
                                    >
                                        <path
                                            d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z"
                                            fill="currentColor"
                                        />
                                    </svg>
                                    {t('oauthGoogle')}
                                </Button>
                                <p className="mt-2 text-muted-foreground text-center text-xs text-balance">
                                    {t.rich('newAccountNotice', {
                                        terms: (chunks) => (
                                            <Link
                                                href="/legal/tos"
                                                className="text-primary underline underline-offset-4 hover:text-primary/80"
                                            >
                                                {chunks}
                                            </Link>
                                        ),
                                        privacy: (chunks) => (
                                            <Link
                                                href="/legal/privacy"
                                                className="text-primary underline underline-offset-4 hover:text-primary/80"
                                            >
                                                {chunks}
                                            </Link>
                                        ),
                                    })}
                                </p>
                            </div>

                            {!showEmailForm && (
                                <button
                                    type="button"
                                    onClick={() => setShowEmailForm(true)}
                                    className="mx-auto mt-3 cursor-pointer rounded-sm text-sm text-primary underline underline-offset-4 outline-none hover:text-primary/80 focus-visible:ring-3 focus-visible:ring-ring/50"
                                >
                                    {t('showEmailForm')}
                                </button>
                            )}

                            {/* Expands from zero height, so the centered card grows instead of jumping.
                                px-1/pb-1 keep the focus rings inside the clipped area. */}
                            {showEmailForm && (
                                <div className="grid grid-rows-[1fr] transition-[grid-template-rows,opacity] duration-300 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none">
                                    <div className="-mx-1 -mb-1 flex min-h-0 flex-col gap-5 overflow-clip px-1 pb-1">
                                        {/* Divider */}
                                        <div className="after:border-border relative my-3 text-center text-sm after:absolute after:inset-0 after:top-1/2 after:z-0 after:flex after:items-center after:border-t">
                                            <span className="bg-card text-muted-foreground relative z-10 px-2">
                                                {t('orContinueWith')}
                                            </span>
                                        </div>

                                        {/* Form fields */}
                                        <div className="flex flex-col gap-4">
                                            <div className="flex flex-col gap-2">
                                                <Label htmlFor="identifier">
                                                    {t('fields.emailOrUsername')}
                                                </Label>
                                                <Input
                                                    id="identifier"
                                                    ref={identifierRef}
                                                    type="text"
                                                    required
                                                    maxLength={AUTH_EMAIL_MAX_LENGTH}
                                                    value={identifier}
                                                    onChange={(e) => setIdentifier(e.target.value)}
                                                    autoComplete="username email"
                                                    autoCapitalize="none"
                                                    autoCorrect="off"
                                                    spellCheck={false}
                                                    className="h-11 rounded-lg border-muted-foreground/40"
                                                />
                                            </div>

                                            <div className="flex flex-col gap-2">
                                                <div className="flex items-center justify-between">
                                                    <Label htmlFor="password">
                                                        {t('fields.password')}
                                                    </Label>
                                                    <Link
                                                        href={
                                                            identifier.includes('@')
                                                                ? `/forgot-password?email=${encodeURIComponent(identifier.trim())}`
                                                                : '/forgot-password'
                                                        }
                                                        className="text-sm text-primary underline underline-offset-4 hover:text-primary/80"
                                                    >
                                                        {t('fields.forgot')}
                                                    </Link>
                                                </div>
                                                <div className="relative">
                                                    <Input
                                                        id="password"
                                                        type={showPassword ? 'text' : 'password'}
                                                        required
                                                        maxLength={AUTH_PASSWORD_MAX_LENGTH}
                                                        value={password}
                                                        onChange={(e) =>
                                                            setPassword(e.target.value)
                                                        }
                                                        autoComplete="current-password"
                                                        className="h-11 rounded-lg border-muted-foreground/40 pr-10"
                                                    />
                                                    <button
                                                        type="button"
                                                        onClick={() => setShowPassword((v) => !v)}
                                                        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                                                        tabIndex={-1}
                                                        aria-label={
                                                            showPassword
                                                                ? 'Hide password'
                                                                : 'Show password'
                                                        }
                                                    >
                                                        {showPassword ? (
                                                            <EyeOff className="h-4 w-4" />
                                                        ) : (
                                                            <Eye className="h-4 w-4" />
                                                        )}
                                                    </button>
                                                </div>
                                            </div>

                                            {!isDevServer && (
                                                <Turnstile
                                                    ref={turnstileRef}
                                                    siteKey={
                                                        process.env
                                                            .NEXT_PUBLIC_CF_TURNSTILE_SITE_KEY!
                                                    }
                                                    onSuccess={setTurnstileToken}
                                                    onError={() => setTurnstileToken('')}
                                                    onExpire={() => setTurnstileToken('')}
                                                />
                                            )}

                                            <Button
                                                type="submit"
                                                className="mt-2 w-full h-11 rounded-lg text-base font-semibold"
                                                disabled={
                                                    loading || (!isDevServer && !turnstileToken)
                                                }
                                            >
                                                {loading
                                                    ? t('button.loggingIn')
                                                    : t('button.login')}
                                            </Button>

                                            {error && (
                                                <p className="text-sm text-destructive text-center">
                                                    {error}
                                                </p>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    </form>
                </CardContent>
            </Card>
        </div>
    );
}

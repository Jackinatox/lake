'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth-client';
import { cn } from '@/lib/utils';
import {
    AUTH_PASSWORD_MAX_LENGTH,
    AUTH_PASSWORD_MIN_LENGTH,
    resetPasswordSchema,
} from '@/lib/validation/auth';
import { getValidationMessage } from '@/lib/validation/common';
import { CheckCircle2 } from 'lucide-react';
import { Link, useRouter } from '@/i18n/navigation';
import { useToast } from '@/hooks/use-toast';

interface ResetPasswordFormProps extends React.ComponentProps<'div'> {
    token?: string | null;
    initialError?: string | null;
}

export function ResetPasswordForm({
    className,
    token,
    initialError,
    ...props
}: ResetPasswordFormProps) {
    const t = useTranslations('RegisterLogin.resetPassword');
    const fieldsT = useTranslations('RegisterLogin.fields');
    const validationT = useTranslations('RegisterLogin.validation');
    const router = useRouter();
    const { toast } = useToast();

    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [isResetSuccess, setIsResetSuccess] = useState(false);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (!initialError) {
            return;
        }
        const normalized = initialError.toLowerCase();
        if (normalized === 'invalid_token') {
            setError(t('errors.tokenInvalid'));
        } else {
            setError(t('errors.generic'));
        }
    }, [initialError, t]);

    const passwordsMatch = useMemo(
        () => newPassword === confirmPassword,
        [newPassword, confirmPassword],
    );
    const passwordTooShort = useMemo(
        () => newPassword.length > 0 && newPassword.length < AUTH_PASSWORD_MIN_LENGTH,
        [newPassword],
    );

    const handleSubmit = useCallback(
        async (e: React.FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            if (loading || isResetSuccess) {
                return;
            }
            setError(null);

            try {
                const parsed = resetPasswordSchema.parse({
                    token,
                    newPassword,
                    confirmPassword,
                });
                setLoading(true);
                const { error } = await authClient.resetPassword({
                    newPassword: parsed.newPassword,
                    token: parsed.token,
                });

                if (error) {
                    setError(error.message || t('errors.resetFailed'));
                } else {
                    setIsResetSuccess(true);
                    toast({
                        title: t('success.title'),
                        description: t('success.reset'),
                    });
                    router.replace('/login');
                }
            } catch (err: unknown) {
                setError(getValidationMessage(err) || t('errors.resetFailed'));
            } finally {
                setLoading(false);
            }
        },
        [token, newPassword, confirmPassword, loading, isResetSuccess, t, toast, router],
    );

    if (isResetSuccess) {
        return (
            <div className={cn('flex flex-col gap-6 w-full', className)} {...props}>
                <Card>
                    <CardHeader className="text-center">
                        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400">
                            <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
                        </div>
                        <CardTitle className="text-xl">{t('success.title')}</CardTitle>
                        <CardDescription>{t('success.reset')}</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4 text-center">
                        <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
                            {t('success.redirecting')}
                        </p>
                        <Button asChild className="w-full">
                            <Link href="/login">{t('success.goToLogin')}</Link>
                        </Button>
                    </CardContent>
                </Card>
            </div>
        );
    }

    return (
        <div className={cn('flex flex-col gap-6 w-full', className)} {...props}>
            <Card>
                <CardHeader className="text-center">
                    <CardTitle className="text-xl">{t('title')}</CardTitle>
                    <CardDescription>{t('subtitle')}</CardDescription>
                </CardHeader>
                <CardContent>
                    <form onSubmit={handleSubmit}>
                        <div className="grid gap-6">
                            <div className="grid gap-3">
                                <Label htmlFor="newPassword">{fieldsT('newPassword')}</Label>
                                <Input
                                    id="newPassword"
                                    type="password"
                                    placeholder={fieldsT('newPasswordPlaceholder')}
                                    required
                                    maxLength={AUTH_PASSWORD_MAX_LENGTH}
                                    value={newPassword}
                                    onChange={(event) => setNewPassword(event.target.value)}
                                    autoComplete="new-password"
                                />
                            </div>
                            <div className="grid gap-3">
                                <Label htmlFor="confirmPassword">
                                    {fieldsT('confirmPassword')}
                                </Label>
                                <Input
                                    id="confirmPassword"
                                    type="password"
                                    placeholder={fieldsT('confirmPasswordPlaceholder')}
                                    required
                                    maxLength={AUTH_PASSWORD_MAX_LENGTH}
                                    value={confirmPassword}
                                    onChange={(event) => setConfirmPassword(event.target.value)}
                                    autoComplete="new-password"
                                />
                            </div>
                            {passwordTooShort && (
                                <div className="text-red-500 text-xs text-center">
                                    {validationT('passwordMin', {
                                        min: AUTH_PASSWORD_MIN_LENGTH,
                                    })}
                                </div>
                            )}
                            {!passwordTooShort && !passwordsMatch && confirmPassword.length > 0 && (
                                <div className="text-red-500 text-xs text-center">
                                    {validationT('passwordsDontMatch')}
                                </div>
                            )}
                            {error && (
                                <div className="text-red-500 text-sm text-center mt-2">{error}</div>
                            )}
                            <Button type="submit" className="w-full" disabled={loading}>
                                {loading ? t('button.resetting') : t('button.reset')}
                            </Button>
                            <div className="text-center text-sm">
                                <Link href="/login" className="underline underline-offset-4">
                                    {t('backToLogin')}
                                </Link>
                            </div>
                        </div>
                    </form>
                </CardContent>
            </Card>
        </div>
    );
}

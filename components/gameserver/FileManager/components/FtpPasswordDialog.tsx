'use client';

import { useCallback, useEffect, useState, useTransition } from 'react';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Copy, Loader2 } from 'lucide-react';

import { updateFtpPassword } from '@/app/actions/gameservers/updateFtpPassword';
import { useToast } from '@/hooks/use-toast';
import { FTP_PASSWORD_MAX_LENGTH, FTP_PASSWORD_MIN_LENGTH } from '@/app/GlobalConstants';
import { useTranslations } from 'next-intl';

interface FtpPasswordDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    serverIdentifier: string;
}

type PasswordUpdateResult = { generated: true; password: string } | { generated: false };

export function FtpPasswordDialog({
    open,
    onOpenChange,
    serverIdentifier,
}: FtpPasswordDialogProps) {
    const { toast } = useToast();
    const t = useTranslations('gameserver.fileManager.ftpPassword');

    const [passwordInput, setPasswordInput] = useState('');
    const [passwordConfirmInput, setPasswordConfirmInput] = useState('');
    const [passwordError, setPasswordError] = useState<string | null>(null);
    const [passwordResult, setPasswordResult] = useState<PasswordUpdateResult | null>(null);
    const [isUpdatingPassword, startPasswordUpdate] = useTransition();

    const resetState = useCallback(() => {
        setPasswordInput('');
        setPasswordConfirmInput('');
        setPasswordError(null);
        setPasswordResult(null);
    }, []);

    useEffect(() => {
        if (!open) {
            resetState();
        }
    }, [open, resetState]);

    const handlePasswordCopy = useCallback(async () => {
        if (!passwordResult?.generated) {
            return;
        }

        try {
            await navigator.clipboard.writeText(passwordResult.password);
            toast({
                title: t('toasts.passwordCopied'),
                description: t('toasts.passwordCopiedDescription'),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : t('toasts.copyFailed');
            toast({
                title: t('toasts.copyFailed'),
                description: message,
                variant: 'destructive',
            });
        }
    }, [passwordResult, t, toast]);

    const handlePasswordSubmit = useCallback(() => {
        if (isUpdatingPassword) {
            return;
        }

        setPasswordError(null);

        const trimmedPassword = passwordInput.trim();
        const trimmedConfirm = passwordConfirmInput.trim();
        const wasGenerated = trimmedPassword.length === 0;

        if (!wasGenerated) {
            if (trimmedPassword !== trimmedConfirm) {
                setPasswordError(t('errors.passwordMismatch'));
                return;
            }
            if (trimmedPassword.length < FTP_PASSWORD_MIN_LENGTH) {
                setPasswordError(t('errors.passwordTooShort', { min: FTP_PASSWORD_MIN_LENGTH }));
                return;
            }
            if (trimmedPassword.length > FTP_PASSWORD_MAX_LENGTH) {
                setPasswordError(t('errors.passwordTooLong', { max: FTP_PASSWORD_MAX_LENGTH }));
                return;
            }
        }

        startPasswordUpdate(() => {
            void (async () => {
                const result = await updateFtpPassword({
                    serverIdentifier,
                    password: wasGenerated ? undefined : trimmedPassword,
                });

                if (!result.success) {
                    const errorMessage = result.error ?? t('toasts.updateFailed');
                    setPasswordError(errorMessage);
                    toast({
                        title: t('toasts.updateFailed'),
                        description: errorMessage,
                        variant: 'destructive',
                    });
                    return;
                }

                setPasswordInput('');
                setPasswordConfirmInput('');

                if (result.generated) {
                    setPasswordResult({ generated: true, password: result.password });
                    toast({
                        title: t('toasts.passwordUpdated'),
                        description: t('toasts.passwordUpdatedGeneratedDescription'),
                    });
                } else {
                    setPasswordResult({ generated: false });
                    toast({
                        title: t('toasts.passwordUpdated'),
                        description: t('toasts.passwordUpdatedDescription'),
                    });
                }
            })();
        });
    }, [isUpdatingPassword, passwordInput, passwordConfirmInput, serverIdentifier, t, toast]);

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>
                        {passwordResult ? t('dialogTitleChanged') : t('dialogTitle')}
                    </DialogTitle>
                    <DialogDescription>
                        {passwordResult
                            ? passwordResult.generated
                                ? t('dialogDescriptionResult')
                                : t('dialogDescriptionChanged')
                            : t('dialogDescriptionSet')}
                    </DialogDescription>
                </DialogHeader>

                {passwordResult ? (
                    passwordResult.generated ? (
                        <div className="space-y-4">
                            <div className="rounded-md border bg-muted/40 p-4">
                                <div className="mb-2 flex items-center justify-between text-xs uppercase text-muted-foreground">
                                    <span>{t('newPasswordLabel')}</span>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="h-8 px-2"
                                        onClick={handlePasswordCopy}
                                    >
                                        <Copy className="mr-1 h-3.5 w-3.5" />
                                        {t('copyButton')}
                                    </Button>
                                </div>
                                <p
                                    className="wrap-break-word font-mono text-sm"
                                    data-testid="ftp-new-password"
                                >
                                    {passwordResult.password}
                                </p>
                            </div>
                            <p className="text-xs text-muted-foreground">{t('warningText')}</p>
                        </div>
                    ) : null
                ) : (
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <Label htmlFor="ftp-password">{t('newPasswordLabel')}</Label>
                            <Input
                                id="ftp-password"
                                type="password"
                                autoComplete="new-password"
                                value={passwordInput}
                                onChange={(event) => setPasswordInput(event.target.value)}
                                disabled={isUpdatingPassword}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="ftp-password-confirm">
                                {t('confirmPasswordLabel')}
                            </Label>
                            <Input
                                id="ftp-password-confirm"
                                type="password"
                                autoComplete="new-password"
                                value={passwordConfirmInput}
                                onChange={(event) => setPasswordConfirmInput(event.target.value)}
                                disabled={isUpdatingPassword || passwordInput.trim().length === 0}
                            />
                        </div>
                        {passwordError && (
                            <p className="text-sm text-destructive">{passwordError}</p>
                        )}
                    </div>
                )}

                <DialogFooter>
                    {passwordResult ? (
                        <Button type="button" onClick={() => onOpenChange(false)}>
                            {t('doneButton')}
                        </Button>
                    ) : (
                        <>
                            <Button
                                type="button"
                                variant="outline"
                                onClick={() => onOpenChange(false)}
                                disabled={isUpdatingPassword}
                            >
                                {t('cancelButton')}
                            </Button>
                            <Button
                                type="button"
                                onClick={handlePasswordSubmit}
                                disabled={isUpdatingPassword}
                            >
                                {isUpdatingPassword && (
                                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                )}

                                {passwordInput.trim()
                                    ? t('setPasswordButton')
                                    : t('generatePasswordButton')}
                            </Button>
                        </>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

'use client';

import { useState, useTransition } from 'react';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import {
    checkWithdrawalEligibility,
    requestUserWithdrawal,
    WithdrawalEligibilityResult,
} from '@/app/actions/refunds/requestRefund';
import { OrderType } from '@/app/client/generated/browser';
import { Loader2, FileX2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { WithdrawalSupportButton } from './WithdrawalSupportButton';
import { Euro } from '@/components/Euro';

interface RefundRequestButtonProps {
    orderId: string;
    orderAmount: number;
    orderType: OrderType;
    className?: string;
}

export function RefundRequestButton({
    orderId,
    orderAmount,
    orderType,
    className,
}: RefundRequestButtonProps) {
    const t = useTranslations('payments.withdrawal');
    // Same split as `requestUserWithdrawal`: these orders are reverted (SHORTEN) to the
    // previous order's build + expiry, every other order suspends the server.
    const revertsOrder = orderType === 'UPGRADE' || orderType === 'RENEW';
    const { toast } = useToast();
    const router = useRouter();
    const [isPending, startTransition] = useTransition();
    const [eligibility, setEligibility] = useState<WithdrawalEligibilityResult | null>(null);
    const [isChecking, setIsChecking] = useState(false);
    const [dialogOpen, setDialogOpen] = useState(false);

    const handleCheckEligibility = async () => {
        setIsChecking(true);
        try {
            const result = await checkWithdrawalEligibility(orderId);
            setEligibility(result);
            setDialogOpen(true);
        } catch {
            toast({
                title: t('errorTitle'),
                description: t('errorCheckingEligibility'),
                variant: 'destructive',
            });
        } finally {
            setIsChecking(false);
        }
    };

    const handleConfirmWithdrawal = () => {
        startTransition(async () => {
            try {
                const result = await requestUserWithdrawal(orderId);
                if (result.success) {
                    toast({
                        title: t('successTitle'),
                        description: t.rich('successDescription', {
                            amount: () => <Euro cents={result.amountCents} />,
                        }),
                    });
                    setDialogOpen(false);
                    router.refresh();
                } else {
                    toast({
                        title: t('errorTitle'),
                        description: result.message,
                        variant: 'destructive',
                    });
                }
            } catch {
                toast({
                    title: t('errorTitle'),
                    description: t('unexpectedError'),
                    variant: 'destructive',
                });
            }
        });
    };

    return (
        <AlertDialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <Button
                variant="outline"
                size="sm"
                className={className}
                onClick={handleCheckEligibility}
                disabled={isChecking}
                title={t('requestWithdrawal')}
            >
                {isChecking ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                    <FileX2 className="h-3.5 w-3.5 shrink-0" />
                )}
                {t('withdraw')}
            </Button>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{t('dialogTitle')}</AlertDialogTitle>
                    <AlertDialogDescription asChild>
                        <div className="space-y-3">
                            {eligibility?.block ? (
                                <div className="rounded-lg border border-orange-500/30 bg-orange-500/5 p-3 space-y-1.5">
                                    <p className="text-sm text-orange-600 dark:text-orange-400 font-medium">
                                        {t('supportRequired')}
                                    </p>
                                    <p className="text-sm text-foreground">
                                        {t(`supportReason.${eligibility.block}`)}
                                    </p>
                                    <p className="text-sm text-muted-foreground">
                                        {t(
                                            eligibility.eligible
                                                ? 'supportPrefilledEligible'
                                                : 'supportPrefilled',
                                        )}
                                    </p>
                                </div>
                            ) : eligibility?.eligible ? (
                                <>
                                    <p>{t(revertsOrder ? 'eligibleRevert' : 'eligible')}</p>
                                    <div className="rounded-lg bg-muted p-3 space-y-1 text-sm">
                                        <div className="flex justify-between">
                                            <span>{t('originalAmount')}:</span>
                                            <span className="font-medium">
                                                <Euro cents={orderAmount} />
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span>{t('usedDays')}:</span>
                                            <span>
                                                {eligibility.usedDays} / {eligibility.totalDays}{' '}
                                                {t('days')}
                                            </span>
                                        </div>
                                        <div className="flex justify-between font-medium text-green-600 dark:text-green-400">
                                            <span>{t('withdrawalAmount')}:</span>
                                            <span>
                                                <Euro cents={eligibility.refundableAmountCents} />
                                            </span>
                                        </div>
                                    </div>
                                    <p className="text-xs text-muted-foreground mt-1.5">
                                        {t(
                                            revertsOrder
                                                ? 'withdrawalNoteRevert'
                                                : 'withdrawalNote',
                                        )}
                                    </p>
                                </>
                            ) : (
                                <p className="text-destructive">
                                    {eligibility?.reason ?? t('notEligible')}
                                </p>
                            )}
                        </div>
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel disabled={isPending}>{t('cancel')}</AlertDialogCancel>
                    {/* The support link is the main way forward here, so it is the primary
                        footer action (inside the muted description it looked disabled). */}
                    {eligibility?.block && (
                        <WithdrawalSupportButton
                            block={eligibility.block}
                            orderReference={eligibility.orderReference}
                            ptServerId={eligibility.ptServerId}
                        />
                    )}
                    {eligibility?.eligible && !eligibility.block && (
                        <AlertDialogAction onClick={handleConfirmWithdrawal} disabled={isPending}>
                            {isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                            {t('confirm')}
                        </AlertDialogAction>
                    )}
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

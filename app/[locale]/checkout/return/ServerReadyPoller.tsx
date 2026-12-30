'use client';

import { AlertTriangle, CheckCircle2, CreditCard, Loader2, WifiOff } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import checkPaymentStatus from './checkPaymentStatus';
import { OrderStatus, OrderType } from '@/app/client/generated/enums';
import { Link, useRouter } from '@/i18n/navigation';

export default function ServerReadyPoller({ sessionId }: { sessionId: string }) {
    const [orderStatus, setOrderStatus] = useState<OrderStatus | null>(null);
    const [orderType, setOrderType] = useState<OrderType | null>(null);
    const [workerJobId, setWorkerJobId] = useState<string | null>(null);
    const [networkError, setNetworkError] = useState<string | null>(null);
    const [ptServerId, setPtServerId] = useState<string | null>(null);
    // An upgrade is applied by the webhook (with retries) after the order turns PAID; until then
    // the server still has its old build and an expired one is still suspended.
    const [applyPending, setApplyPending] = useState(false);
    // error reported by the backend (order.errorText)
    const [generalError, setGeneralError] = useState<string | null>(null);
    const [pollingSignal, setPollingSignal] = useState(0);
    const redirectStartedRef = useRef(false);

    const pollerT = useTranslations('checkout.return.poller');
    const router = useRouter();

    useEffect(() => {
        let stopped = false;
        let timeoutId: number | undefined;

        const poll = async () => {
            if (stopped) return;
            try {
                setNetworkError(null);
                setGeneralError(null);
                const { orderStatus, workerJobId, hasError, type, ptServerId, applyPending } =
                    await checkPaymentStatus(sessionId);
                if (stopped) return;

                setOrderStatus(orderStatus);
                setOrderType(type);
                setPtServerId(ptServerId);
                setApplyPending(applyPending);

                // backend side problem (order.errorText set)
                if (hasError) {
                    setGeneralError(pollerT('generalErrorText'));
                    return;
                }

                if (orderStatus === 'PAID' && workerJobId) {
                    setWorkerJobId(workerJobId);
                    return;
                }

                if (orderStatus === 'PAYMENT_FAILED' || orderStatus === 'EXPIRED') {
                    return;
                }

                timeoutId = window.setTimeout(poll, 2000);
            } catch (e) {
                if (stopped) return;
                setNetworkError(e instanceof Error ? e.message : pollerT('unknownError'));
            }
        };

        poll();

        return () => {
            stopped = true;
            if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        };
    }, [sessionId, pollerT, pollingSignal]);

    useEffect(() => {
        if (orderStatus !== 'PAID' || applyPending) return;
        if (redirectStartedRef.current) return;
        // Paid but not applied: show the error, the dashboard would look like it worked. New
        // servers go on to the progress page, which reports its own errors.
        if (generalError !== null && (orderType === 'UPGRADE' || orderType === 'RENEW')) return;

        let url: string;
        if (ptServerId) {
            // After an upgrade/extension `?start=true` makes the dashboard start the server once
            // the websocket connects (e.g. an expired one that was just unsuspended); a running
            // server is left alone (useServerWebSocket).
            const autoStart = orderType === 'UPGRADE' || orderType === 'RENEW';
            url = `/gameserver/${ptServerId}${autoStart ? '?start=true' : ''}`;
        } else if (orderType === 'UPGRADE' || orderType === 'RENEW') {
            url = `/gameserver`;
        } else if (workerJobId) {
            url = `/products/wait/${workerJobId}`;
        } else {
            // workerJobId not available yet — wait for next poll
            return;
        }

        redirectStartedRef.current = true;
        router.push(url);
    }, [workerJobId, orderStatus, orderType, ptServerId, applyPending, generalError, router]);

    const isError = orderStatus === 'PAYMENT_FAILED' || orderStatus === 'EXPIRED';
    const isGeneral = generalError !== null;

    const handleRetry = () => {
        setNetworkError(null);
        setOrderStatus(null);
        setPollingSignal((prev) => prev + 1);
    };

    return (
        <div className="flex min-h-screen items-center justify-center p-4">
            <Card className="w-full max-w-md">
                {!networkError && !isError && !isGeneral ? (
                    <>
                        <CardHeader className="text-center">
                            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
                                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                            </div>
                            <CardTitle>{pollerT('waitingForPayment')}</CardTitle>
                            <CardDescription>{pollerT('paymentProcessing')}</CardDescription>
                        </CardHeader>
                    </>
                ) : (
                    <>
                        <CardHeader className="text-center">
                            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-destructive/10">
                                {networkError ? (
                                    <WifiOff className="h-8 w-8 text-destructive" />
                                ) : (
                                    <AlertTriangle className="h-8 w-8 text-destructive" />
                                )}
                            </div>
                            <CardTitle className="text-destructive">
                                {networkError
                                    ? pollerT('networkHeadline')
                                    : isGeneral
                                      ? (pollerT('generalHeadline') as string)
                                      : pollerT('paymentFailedTitle')}
                            </CardTitle>
                            <CardDescription>
                                {networkError
                                    ? pollerT('networkSubheadline')
                                    : isGeneral
                                      ? (pollerT('generalSubheadline') as string)
                                      : pollerT('paymentFailedSubtitle')}
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {(networkError || isGeneral) && (
                                <Alert variant="destructive">
                                    <AlertDescription className="wrap-break-word text-sm">
                                        {networkError || generalError}
                                    </AlertDescription>
                                </Alert>
                            )}

                            <div className="flex flex-col gap-2 sm:flex-row">
                                {networkError ? (
                                    <>
                                        <Button onClick={handleRetry} className="flex-1">
                                            {pollerT('retry')}
                                        </Button>
                                        <Button asChild variant="outline" className="flex-1">
                                            <Link href="/support/tickets">{pollerT('contactSupport')}</Link>
                                        </Button>
                                    </>
                                ) : isGeneral ? (
                                    <Button asChild className="flex-1">
                                        <Link href="/support/tickets">{pollerT('contactSupport')}</Link>
                                    </Button>
                                ) : (
                                    <>
                                        <Button asChild className="flex-1">
                                            <Link href="/support/tickets">{pollerT('contactSupport')}</Link>
                                        </Button>
                                        <Button asChild variant="outline" className="flex-1">
                                            <Link href="/">{pollerT('returnHome')}</Link>
                                        </Button>
                                    </>
                                )}
                            </div>
                        </CardContent>
                    </>
                )}
            </Card>
        </div>
    );
}

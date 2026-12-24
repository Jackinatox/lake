import { withdrawalBlock } from '@/lib/refund/withdrawalSupport';
import { auth } from '@/auth';
import NotLoggedIn from '@/components/auth/NoAuthMessage';
import { headers } from 'next/headers';
import prisma from '@/lib/prisma';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FileX2, History } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { Euro } from '@/components/Euro';
import { Separator } from '@/components/ui/separator';
import { WithdrawableOrderItem } from './WithdrawableOrderItem';
import { RefundHistoryItem } from './RefundHistoryItem';
import {
    isOrderEndingRefund,
    openPaidOrderWhere,
    activePaidOrderWhere,
} from '@/lib/refund/activeOrders';
import { WITHDRAWAL_WINDOW_DAYS } from '@/lib/refund/refundLogic';
import { Link } from '@/i18n/navigation';

export async function WithdrawalContent() {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) {
        return <NotLoggedIn />;
    }
    const userId = session.user.id;

    const t = await getTranslations('withdrawalPage');

    // Fetch orders that could potentially be withdrawn (paid within 14 days, not free)
    const withdrawalWindowDate = new Date();
    withdrawalWindowDate.setDate(withdrawalWindowDate.getDate() - WITHDRAWAL_WINDOW_DAYS);

    const eligibleOrders = await prisma.gameServerOrder.findMany({
        where: {
            ...openPaidOrderWhere(),
            userId,
            type: { notIn: ['FREE_SERVER', 'DOWNGRADE'] },
            createdAt: { gte: withdrawalWindowDate },
        },
        include: {
            gameServer: {
                select: { ptServerId: true, name: true, status: true, type: true },
            },
            creationGameData: { select: { name: true } },
            refunds: {
                select: {
                    id: true,
                    amount: true,
                    status: true,
                    type: true,
                    isAutomatic: true,
                    reason: true,
                    receiptNumber: true,
                    createdAt: true,
                    serverAction: true,
                },
            },
        },
        orderBy: { createdAt: 'desc' },
    });

    // Filter out orders where the user already used their withdrawal right or a refund ended the order
    const withdrawableOrders = eligibleOrders.filter((order) => {
        const hasUsedWithdrawal = order.refunds.some(
            (r) =>
                isOrderEndingRefund(r) ||
                (r.isAutomatic && (r.status === 'SUCCEEDED' || r.status === 'PENDING')),
        );
        return !hasUsedWithdrawal && order.refundStatus !== 'FULL';
    });

    // Orders followed by a later one on the same server go through support: say so right in the
    // list instead of only after the click on "Withdraw".
    const serverIds = withdrawableOrders.flatMap((order) => order.gameServerId ?? []);
    const serverOrders = await prisma.gameServerOrder.findMany({
        where: { ...activePaidOrderWhere(), gameServerId: { in: serverIds } },
        select: { id: true, type: true, createdAt: true, gameServerId: true },
    });

    // Fetch all refunds for this user (completed, pending, failed)
    const allRefunds = await prisma.refund.findMany({
        where: {
            order: { userId },
        },
        include: {
            order: {
                select: {
                    id: true,
                    type: true,
                    price: true,
                    invoicePdfUrl: true,
                    creationGameData: { select: { name: true } },
                    gameServer: { select: { name: true, ptServerId: true } },
                },
            },
        },
        orderBy: { createdAt: 'desc' },
    });

    const totalRefunded = allRefunds
        .filter((r) => r.status === 'SUCCEEDED')
        .reduce((sum, r) => sum + r.amount, 0);

    return (
        <div>
            <div className="md:space-y-4 space-y-2">
                {/* Withdrawable Orders */}
                <Card>
                    <CardHeader>
                        <CardTitle className="flex items-center gap-2">
                            <FileX2 className="h-5 w-5" />
                            {t('eligibleOrders.title')}
                        </CardTitle>
                        <p className="text-sm text-muted-foreground">
                            {t('eligibleOrders.description', { days: WITHDRAWAL_WINDOW_DAYS })}
                        </p>
                    </CardHeader>
                    <CardContent className="space-y-3 p-2 md:p-3">
                        {withdrawableOrders.length === 0 ? (
                            <div className="text-sm text-muted-foreground py-4 text-center">
                                {t('eligibleOrders.noOrders')}
                            </div>
                        ) : (
                            withdrawableOrders.map((order) => (
                                <WithdrawableOrderItem
                                    key={order.id}
                                    orderId={order.id}
                                    orderType={order.type}
                                    price={order.price}
                                    createdAt={order.createdAt}
                                    expiresAt={order.expiresAt}
                                    gameName={order.creationGameData.name}
                                    serverName={order.gameServer?.name ?? undefined}
                                    existingRefunds={order.refunds}
                                    block={
                                        order.gameServerId
                                            ? withdrawalBlock(
                                                  order,
                                                  serverOrders.filter(
                                                      (o) => o.gameServerId === order.gameServerId,
                                                  ),
                                              )
                                            : null
                                    }
                                    orderReference={order.stripeInvoiceNumber ?? order.id}
                                    ptServerId={order.gameServer?.ptServerId ?? null}
                                />
                            ))
                        )}
                    </CardContent>
                </Card>

                {/* Refund History */}
                <Card>
                    <CardHeader>
                        <CardTitle className="flex items-center gap-2">
                            <History className="h-5 w-5" />
                            {t('history.title')}
                        </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-3 p-2 md:p-3">
                        {totalRefunded > 0 && (
                            <>
                                <div className="flex items-center justify-between p-3 rounded-lg bg-muted/50">
                                    <span className="font-medium text-sm">
                                        {t('history.totalRefunded')}:
                                    </span>
                                    <span className="font-medium text-sm">
                                        <Euro cents={totalRefunded} />
                                    </span>
                                </div>
                                <Separator />
                            </>
                        )}

                        {allRefunds.length === 0 ? (
                            <div className="text-sm text-muted-foreground py-4 text-center">
                                {t('history.noRefunds')}
                            </div>
                        ) : (
                            allRefunds.map((refund) => (
                                <RefundHistoryItem
                                    key={refund.id}
                                    refundId={refund.id}
                                    amount={refund.amount}
                                    status={refund.status}
                                    type={refund.type}
                                    reason={refund.reason}
                                    receiptNumber={refund.receiptNumber}
                                    serverAction={refund.serverAction}
                                    createdAt={refund.createdAt}
                                    orderId={refund.order.id}
                                    orderType={refund.order.type}
                                    originalPrice={refund.order.price}
                                    gameName={refund.order.creationGameData.name}
                                    serverName={refund.order.gameServer?.name ?? undefined}
                                    chargeReceiptUrl={refund.order.invoicePdfUrl ?? undefined}
                                />
                            ))
                        )}
                    </CardContent>
                </Card>
            </div>
            {/* Legal info */}
            <div className="text-xs text-muted-foreground px-1 pt-2">
                <p>
                    {t('supportNote')}{' '}
                    <Link href="/support/tickets" className="underline hover:text-foreground">
                        {t('supportLink')}
                    </Link>
                    .
                </p>
            </div>
        </div>
    );
}

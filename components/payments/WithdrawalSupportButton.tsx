'use client';

import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { withdrawalTicketHref, type WithdrawalBlock } from '@/lib/refund/withdrawalSupport';
import { MessageSquare } from 'lucide-react';
import { useTranslations } from 'next-intl';

/**
 * The way to withdraw an order that can't be withdrawn in self-service: opens the new-ticket form
 * with category, server, subject and message already filled in.
 */
export function WithdrawalSupportButton({
    block,
    orderReference,
    ptServerId,
    size,
}: {
    block: WithdrawalBlock;
    orderReference: string;
    ptServerId: string | null;
    size?: 'sm' | 'default';
}) {
    const t = useTranslations('payments.withdrawal');
    return (
        <Button asChild size={size}>
            <Link
                href={withdrawalTicketHref({
                    subject: t('ticketSubject', { order: orderReference }),
                    message: t(
                        block === 'FREE_CHANGE' ? 'ticketMessageFreeChange' : 'ticketMessage',
                        { order: orderReference },
                    ),
                    ptServerId,
                })}
            >
                <MessageSquare className="h-4 w-4" />
                {t('openSupportTicket')}
            </Link>
        </Button>
    );
}

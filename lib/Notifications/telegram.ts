import { formatEuro } from '@/lib/GlobalFunctions/formatEuro';
import { formatVCoresFromPercent } from '@/lib/GlobalFunctions/formatVCores';
import { formatMB } from '@/lib/GlobalFunctions/ptResourceLogic';
import { logger } from '../logger';

type NotificationType = 'Support' | 'FatalError' | 'Error' | 'Info' | 'Warning';

interface TelegramButton {
    text: string;
    url: string;
}

interface SendMessageOptions {
    reply_markup?: {
        inline_keyboard: Array<Array<TelegramButton>>;
    };
}

/**
 * Escapes HTML special characters for Telegram's HTML parse mode
 * Safe for user-generated content
 */
export function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Core Telegram message sender
 */
async function sendTelegramMessage(
    message: string,
    options?: SendMessageOptions,
): Promise<boolean> {
    const deploymentEnv = process.env.DEPLOYMENT_ENV || 'development';
    if (deploymentEnv === 'development') {
        return false;
    }
    const chat_id = process.env.TELEGRAM_CHAT_ID;
    const bot_token = process.env.TELEGRAM_BOT_TOKEN;

    if (!bot_token || !chat_id) {
        logger.warn('Telegram credentials missing - notification skipped', 'TELEGRAM');
        return false;
    }

    const url = `https://api.telegram.org/bot${bot_token}/sendMessage`;

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chat_id,
                text: message,
                parse_mode: 'HTML',
                ...options,
            }),
        });

        if (!res.ok) {
            const body = await res.text();
            logger.error(
                `Failed to send Telegram notification: ${res.status} - ${body}`,
                'TELEGRAM',
            );
            return false;
        }

        return true;
    } catch (error) {
        logger.error(
            `Telegram API error: ${error instanceof Error ? error.message : String(error)}`,
            'TELEGRAM',
        );
        return false;
    }
}

/**
 * Send support ticket notification
 */
export async function sendSupportTicketNotification(params: {
    category: string;
    userEmail: string;
    subject: string | null;
    message: string;
    ticketUrl?: string;
}): Promise<boolean> {
    const { category, userEmail, subject, message, ticketUrl } = params;

    const text =
        `<b>🎫 New Ticket Created</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<b>Type:</b> <code>${escapeHtml(category)}</code>\n` +
        `<b>User:</b> <code>${escapeHtml(userEmail)}</code>\n` +
        `<b>Subject:</b> ${escapeHtml(subject || 'No subject')}\n\n` +
        `<b>Message:</b>\n` +
        `<pre>${escapeHtml(message)}</pre>`;

    const options: SendMessageOptions | undefined = ticketUrl
        ? {
              reply_markup: {
                  inline_keyboard: [
                      [
                          {
                              text: '🔗 Open Ticket',
                              url: ticketUrl,
                          },
                      ],
                  ],
              },
          }
        : undefined;

    return sendTelegramMessage(text, options);
}

/**
 * Send notification about a customer reply on a ticket (new ticket system)
 */
export async function sendTicketReplyNotification(params: {
    ticketNumber: number;
    subject: string;
    userEmail: string;
    message: string;
    reopened: boolean;
    ticketUrl: string;
}): Promise<boolean> {
    const { ticketNumber, subject, userEmail, message, reopened, ticketUrl } = params;

    const text =
        `<b>💬 ${reopened ? 'Ticket Reopened' : 'New Ticket Reply'} #${ticketNumber}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<b>User:</b> <code>${escapeHtml(userEmail)}</code>\n` +
        `<b>Subject:</b> ${escapeHtml(subject)}\n\n` +
        `<b>Message:</b>\n` +
        `<pre>${escapeHtml(message.length > 1500 ? `${message.slice(0, 1500)}…` : message)}</pre>`;

    return sendTelegramMessage(text, {
        reply_markup: {
            inline_keyboard: [[{ text: '🔗 Open Ticket', url: ticketUrl }]],
        },
    });
}

export interface ServerUpgradeSpec {
    cpuPercent: number;
    ramMB: number;
    diskMB: number;
    backupCount: number;
    allocations: number;
    expiresAt: Date;
}

function formatShortDate(date: Date): string {
    return new Intl.DateTimeFormat('de-DE', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: 'Europe/Berlin',
    }).format(date);
}

/**
 * Send notification when a paid server is upgraded, downgraded, and/or extended
 */
export async function sendServerUpgradeNotification(params: {
    userEmail: string;
    gameName: string;
    locationName: string;
    serverLabel?: string | null;
    priceCents: number;
    previous: ServerUpgradeSpec;
    next: ServerUpgradeSpec;
    orderId: string;
    serverUrl?: string;
}): Promise<boolean> {
    const {
        userEmail,
        gameName,
        locationName,
        serverLabel,
        priceCents,
        previous,
        next,
        orderId,
        serverUrl,
    } = params;

    const changes: Array<[string, string]> = [];
    if (previous.cpuPercent !== next.cpuPercent) {
        changes.push([
            'CPU',
            `${formatVCoresFromPercent(previous.cpuPercent)} → ${formatVCoresFromPercent(next.cpuPercent)}`,
        ]);
    }
    if (previous.ramMB !== next.ramMB) {
        changes.push(['RAM', `${formatMB(previous.ramMB)} → ${formatMB(next.ramMB)}`]);
    }
    if (previous.diskMB !== next.diskMB) {
        changes.push(['Disk', `${formatMB(previous.diskMB)} → ${formatMB(next.diskMB)}`]);
    }
    if (previous.backupCount !== next.backupCount) {
        changes.push(['Backups', `${previous.backupCount} → ${next.backupCount}`]);
    }
    if (previous.allocations !== next.allocations) {
        changes.push(['Ports', `${previous.allocations} → ${next.allocations}`]);
    }

    const specChanged = changes.length > 0;
    const extended = next.expiresAt.getTime() > previous.expiresAt.getTime();

    const heading =
        specChanged && extended
            ? 'Server Upgraded & Extended'
            : specChanged
              ? 'Server Upgraded'
              : extended
                ? 'Server Extended'
                : 'Server Upgrade Payment';

    let text =
        `<b>💰 ${escapeHtml(heading)}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<b>Amount:</b> <code>${escapeHtml(formatEuro(priceCents, 'de-DE'))}</code>\n` +
        `<b>User:</b> <code>${escapeHtml(userEmail)}</code>\n` +
        `<b>Game:</b> <code>${escapeHtml(gameName)}</code> (${escapeHtml(locationName)})\n`;

    if (serverLabel) {
        text += `<b>Server:</b> <code>${escapeHtml(serverLabel)}</code>\n`;
    }

    for (const [label, diff] of changes) {
        text += `<b>${escapeHtml(label)}:</b> <code>${escapeHtml(diff)}</code>\n`;
    }

    const expiryText = extended
        ? `${formatShortDate(previous.expiresAt)} → ${formatShortDate(next.expiresAt)}`
        : formatShortDate(next.expiresAt);
    text += `<b>Expires:</b> <code>${escapeHtml(expiryText)}</code>\n`;
    text += `<b>Order:</b> <code>${escapeHtml(orderId)}</code>`;

    const options: SendMessageOptions | undefined = serverUrl
        ? {
              reply_markup: {
                  inline_keyboard: [
                      [
                          {
                              text: '🔗 Open Server',
                              url: serverUrl,
                          },
                      ],
                  ],
              },
          }
        : undefined;

    return sendTelegramMessage(text, options);
}

/**
 * Send fatal error notification
 */
export async function sendFatalErrorNotification(params: {
    errorMessage: string;
    context?: string;
    userId?: string;
    gameServerId?: string;
    additionalInfo?: Record<string, unknown>;
}): Promise<boolean> {
    const { errorMessage, context, userId, gameServerId, additionalInfo } = params;

    let text =
        `<b>🚨 FATAL ERROR</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<b>Message:</b> ${escapeHtml(errorMessage)}\n`;

    if (context) {
        text += `<b>Type:</b> <code>${escapeHtml(context)}</code>\n`;
    }

    if (userId) {
        text += `<b>User ID:</b> <code>${escapeHtml(userId)}</code>\n`;
    }

    if (gameServerId) {
        text += `<b>Server ID:</b> <code>${escapeHtml(gameServerId)}</code>\n`;
    }

    if (additionalInfo && Object.keys(additionalInfo).length > 0) {
        text += `\n<b>Additional Info:</b>\n`;
        for (const [key, value] of Object.entries(additionalInfo)) {
            if (value !== undefined && value !== null) {
                const valueStr =
                    typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);

                // Truncate long values
                const displayValue =
                    valueStr.length > 300 ? valueStr.substring(0, 300) + '...' : valueStr;

                text += `  • <b>${escapeHtml(key)}:</b> <code>${escapeHtml(displayValue)}</code>\n`;
            }
        }
    }

    return sendTelegramMessage(text);
}

/**
 * Send regular error notification
 */
export async function sendErrorNotification(params: {
    errorMessage: string;
    context?: string;
    userId?: string;
    gameServerId?: string;
    details?: Record<string, unknown>;
}): Promise<boolean> {
    const { errorMessage, context, userId, gameServerId, details } = params;

    let text =
        `<b>⚠️ Error Occurred</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<b>Message:</b> ${escapeHtml(errorMessage)}\n`;

    if (context) {
        text += `<b>Type:</b> <code>${escapeHtml(context)}</code>\n`;
    }

    if (userId) {
        text += `<b>User ID:</b> <code>${escapeHtml(userId)}</code>\n`;
    }

    if (gameServerId) {
        text += `<b>Server ID:</b> <code>${escapeHtml(gameServerId)}</code>\n`;
    }

    if (details && Object.keys(details).length > 0) {
        text += `\n<b>Details:</b>\n`;
        for (const [key, value] of Object.entries(details)) {
            if (value !== undefined && value !== null) {
                const valueStr =
                    typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);

                // Truncate long values
                const displayValue =
                    valueStr.length > 300 ? valueStr.substring(0, 300) + '...' : valueStr;

                text += `  • <b>${escapeHtml(key)}:</b> <code>${escapeHtml(displayValue)}</code>\n`;
            }
        }
    }

    return sendTelegramMessage(text);
}

/**
 * Send info notification
 */
export async function sendInfoNotification(params: {
    title: string;
    message: string;
    details?: Record<string, string | number>;
}): Promise<boolean> {
    const { title, message, details } = params;

    let text =
        `<b>ℹ️ ${escapeHtml(title)}</b>\n` + `━━━━━━━━━━━━━━━━━━━━\n` + `${escapeHtml(message)}\n`;

    if (details && Object.keys(details).length > 0) {
        text += `\n`;
        for (const [key, value] of Object.entries(details)) {
            text += `<b>${escapeHtml(key)}:</b> <code>${escapeHtml(String(value))}</code>\n`;
        }
    }

    return sendTelegramMessage(text);
}

/**
 * Send warning notification
 */
export async function sendWarningNotification(params: {
    title: string;
    message: string;
    context?: string;
}): Promise<boolean> {
    const { title, message, context } = params;

    let text =
        `<b>⚠️ Warning: ${escapeHtml(title)}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `${escapeHtml(message)}\n`;

    if (context) {
        text += `\n<b>Context:</b> <code>${escapeHtml(context)}</code>\n`;
    }

    return sendTelegramMessage(text);
}

/**
 * Legacy default export for backward compatibility
 * @deprecated Use specific notification functions instead
 */
export default async function sendTelegramNotification(
    type: NotificationType,
    message: string,
    options?: SendMessageOptions,
): Promise<boolean> {
    return sendTelegramMessage(message, options);
}

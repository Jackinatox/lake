// Fixed time zone so server and client render the same string (no hydration mismatch).
const full = new Intl.DateTimeFormat('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Europe/Berlin',
});
const short = new Intl.DateTimeFormat('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Berlin',
});

export function formatEmailDate(date: Date | string | null, compact = false) {
    if (!date) return '—';
    return (compact ? short : full).format(new Date(date));
}

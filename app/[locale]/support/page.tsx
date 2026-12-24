import { redirect } from 'next/navigation';

type SearchParams = Record<string, string | string[] | undefined>;

export default async function SupportRedirectPage({
    params,
    searchParams,
}: {
    params: Promise<{ locale: string }>;
    searchParams: Promise<SearchParams>;
}) {
    const [{ locale }, rawParams] = await Promise.all([params, searchParams]);

    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(rawParams)) {
        if (Array.isArray(value)) {
            for (const entry of value) {
                query.append(key, entry);
            }
        } else if (value !== undefined) {
            query.set(key, value);
        }
    }

    const qs = query.toString();
    redirect(`/${locale}/support/tickets${qs ? `?${qs}` : ''}`);
}

'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useTransition } from 'react';

export type EmailParamPatch = Record<string, string | number | undefined | null>;

/**
 * Every control of the email log writes to the URL, so a filtered view can be pasted into a
 * ticket. `pending` lets the list dim while the server component re-renders.
 */
export function useEmailParams() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [pending, startTransition] = useTransition();

    const setParams = (patch: EmailParamPatch, options?: { keepPage?: boolean }) => {
        const next = new URLSearchParams(searchParams.toString());
        for (const [key, value] of Object.entries(patch)) {
            if (value === undefined || value === null || value === '') next.delete(key);
            else next.set(key, String(value));
        }
        if (!options?.keepPage) next.delete('page');
        const query = next.toString();
        startTransition(() => router.push(query ? `?${query}` : '?', { scroll: false }));
    };

    return { setParams, pending };
}

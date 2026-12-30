import { auth } from '@/auth';
import { headers } from 'next/headers';
import NoAdmin from '@/components/admin/NoAdminMessage';
import AdminBreadcrumb from '@/components/admin/AdminBreadcrumb';
import { getAdminEmails, parseEmailFilters } from '@/lib/admin/emails';
import EmailLog from './EmailLog';

export default async function AdminEmailsPage({
    searchParams,
}: {
    searchParams: Promise<Record<string, string | undefined>>;
}) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (session?.user.role !== 'admin') {
        return <NoAdmin />;
    }

    const filters = parseEmailFilters(await searchParams);
    const { emails, filteredTotal, stats, filterUser } = await getAdminEmails(filters);

    return (
        <div className="container mx-auto p-0 md:p-6">
            <AdminBreadcrumb items={[{ label: 'Emails' }]} />
            <div className="mb-3 flex items-baseline gap-3">
                <h1 className="text-xl font-semibold">Emails</h1>
                <p className="text-xs text-muted-foreground">
                    Delivery status, retries and errors of every email lake and the worker sent
                </p>
            </div>
            <EmailLog
                emails={emails}
                filteredTotal={filteredTotal}
                stats={stats}
                filters={filters}
                filterUser={filterUser}
            />
        </div>
    );
}

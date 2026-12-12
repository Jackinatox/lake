import { auth } from '@/auth';
import NoAdmin from '@/components/admin/NoAdminMessage';
import AdminBreadcrumb from '@/components/admin/AdminBreadcrumb';
import { headers } from 'next/headers';
import { Database } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { getKeyValuesAction } from '@/app/actions/keyvalue/keyValueActions';
import { EntryDialog, KeyValueTable } from './KeyValueClient';

export default async function KeyValuePage() {
    const session = await auth.api.getSession({ headers: await headers() });

    if (session?.user.role !== 'admin') {
        return <NoAdmin />;
    }

    const entries = await getKeyValuesAction();
    const categories = [
        ...new Set(
            entries
                .map((entry) => entry.category?.trim())
                .filter((category): category is string => Boolean(category)),
        ),
    ].sort((a, b) => a.localeCompare(b));

    return (
        <div className="w-full mx-auto">
            <AdminBreadcrumb items={[{ label: 'Key-Value Store' }]} />

            <Card>
                <CardHeader className="flex flex-row items-center justify-between">
                    <CardTitle className="flex items-center gap-2">
                        <Database className="h-5 w-5" />
                        Key-Value Store
                    </CardTitle>
                    <EntryDialog categories={categories} />
                </CardHeader>
                <CardContent>
                    {entries.length === 0 ? (
                        <p className="py-8 text-center text-sm text-muted-foreground">
                            No entries yet.
                        </p>
                    ) : (
                        <KeyValueTable entries={entries} categories={categories} />
                    )}
                </CardContent>
            </Card>
        </div>
    );
}

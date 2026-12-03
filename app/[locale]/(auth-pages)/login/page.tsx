import { LoginForm } from '@/components/auth/login-form';

export default async function LoginPage({
    searchParams,
}: {
    searchParams: Promise<{ [key: string]: string | undefined }>;
}) {
    const params = await searchParams;
    const error =
        typeof params.error === 'string' && params.error.trim().length <= 200
            ? params.error.trim()
            : undefined;

    return (
        <div className="flex flex-col items-center justify-center sm:px-6 md:p-10">
            <div className="w-full sm:max-w-md">
                <LoginForm initialError={error} />
            </div>
        </div>
    );
}

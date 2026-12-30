import { LoginForm } from '@/components/auth/login-form';
import { HeroBackground } from '@/components/landing/HeroBackground';
import { ThemeImage } from '@/components/ui/theme-image';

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
        // Full width (cancels the root layout's padding, at the bottom also its 2.5rem gap before
        // the footer). 14rem = navbar (4rem) + the top of the footer (10rem), which stays visible
        // as a hint to scroll.
        <section className="relative -mx-2 -mt-2 -mb-12 flex min-h-[calc(100svh-14rem)] flex-col items-center overflow-hidden px-2 py-4 [@media(max-height:850px)]:py-3 md:-mx-8 md:-mt-4 md:-mb-14 md:px-8">
            <HeroBackground />
            {/* Free space is split 40/60, so the card sits slightly above the middle */}
            <div className="grow-2" />
            <div className="relative z-10 flex w-full flex-col items-center gap-6 sm:max-w-lg">
                {/* Only on tall windows: on short ones it would push the footer out of view */}
                <div className="hidden [@media(min-height:940px)]:block">
                    <ThemeImage
                        src="/images/logo/ScyedLogo.webp"
                        alt="Scyed"
                        width={1084}
                        height={482}
                        sizes="135px"
                        className="h-15 w-auto"
                    />
                </div>
                <LoginForm initialError={error} />
            </div>
            <div className="grow-3" />
        </section>
    );
}

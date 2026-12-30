import { ThemeImage } from '@/components/ui/theme-image';

/** The landing page hero image, fading into the page background. Needs a `relative` parent. */
export function HeroBackground() {
    return (
        <div className="absolute inset-0 z-0">
            <ThemeImage
                src="/images/bgs/background-hero.png"
                alt=""
                fill
                sizes="100vw"
                className="object-cover"
                lightClassName="opacity-40"
                darkClassName="opacity-30"
                priority
            />
            <div className="absolute inset-0 bg-linear-to-b from-transparent via-transparent to-background" />
        </div>
    );
}

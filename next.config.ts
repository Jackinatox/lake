// next.config.ts
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { version } from './package.json';
const { execSync } = require('child_process');

const withNextIntl = createNextIntlPlugin(/* …your localeConfigPath if needed… */);

const nextConfig: NextConfig = {
    reactStrictMode: false,
    output: 'standalone',
    env: {
        NEXT_PUBLIC_APP_VERSION: version,
        NEXT_PUBLIC_DEPLOYMENT_ENV: process.env.DEPLOYMENT_ENV,
        NEXT_PUBLIC_INSTANCE_ID: process.env.INSTANCE_ID,
        BUILD_DATE: new Date().toISOString(),
        GIT_COMMIT: sh('git rev-parse --short HEAD'),
        GIT_COMMIT_TIME: sh('git log -1 --format=%cI'),
    },
    // Accounts are created on /login (Discord/Google). Temporary, so browsers do not cache the
    // redirect in case /register comes back.
    async redirects() {
        return [
            { source: '/register', destination: '/login', permanent: false },
            { source: '/:locale(de|en)/register', destination: '/:locale/login', permanent: false },
        ];
    },
    images: {
        // URL-based remotePatterns for Next.js 15+
        // remotePatterns: [
        //   new URL(
        //
        //   ),
        // ],
    },
    allowedDevOrigins: [
        'localhost:3000',
        'localhost:3001',
        'scyed.com',
        'devlake.scyed.com',
        'devlakelars.scyed.com',
        // e.g. DEV_EXTRA_ORIGINS=10.1.17.5 to open the dev server from a phone on the LAN
        ...(process.env.DEV_EXTRA_ORIGINS?.split(',').filter(Boolean) ?? []),
    ],
};

function sh(cmd: string, fallback: string = 'unknown') {
    try {
        return execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'] })
            .toString()
            .trim();
    } catch {
        return fallback; // e.g. shallow clone in CI without git history
    }
}

export default withNextIntl(nextConfig);

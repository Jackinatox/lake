<img src="./public/images/light/logo/ScyedLogo.webp" alt="Scyed Logo" width="200" />

> [!CAUTION]  
> Only use Lake with the worker that has the same Major.Minor Version. The Patch usually doesnt matter

# Lake

### Scyed Gameserver Hosting Platform

A full-stack gameserver hosting platform with Stripe payments, Pterodactyl integration, and a free-tier system. Built with Next.js 16, TypeScript, and Prisma.

## Continuous integration

Pull requests and pushes to `dev` and `master` run on the self-hosted runner.
After installing with the frozen lockfile and generating Prisma, run `bun run lint`.
ESLint tracks existing errors by file and rule in `eslint-suppressions.json`.
After fixing existing errors, run `bunx eslint . --prune-suppressions` and commit the reduced baseline.

To reproduce the CI build without secrets, run
`NEXT_PUBLIC_APP_URL=http://localhost:3000 sh scripts/build-without-secrets.sh`
in a checkout without an env file. This checks compilation and page generation only.
Startup still verifies the database and runtime configuration.

## Building the Docker image

Export the following public settings in your shell before building. Next.js embeds them
in the browser bundle, so rebuild when they change. The Docker context excludes env files.

```sh
docker build \
    --build-arg NEXT_PUBLIC_APP_URL \
    --build-arg NEXT_PUBLIC_PTERODACTYL_URL \
    --build-arg NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY \
    --build-arg NEXT_PUBLIC_POSTHOG_KEY \
    --build-arg NEXT_PUBLIC_POSTHOG_HOST \
    --build-arg NEXT_PUBLIC_CF_TURNSTILE_SITE_KEY \
    --build-arg DEPLOYMENT_ENV \
    --build-arg INSTANCE_ID \
    -t lake .
```

Supply the full environment again at startup, for example with `docker run --env-file .env lake`.
Keep database credentials, authentication secrets and private API keys out of build arguments.

## Features

- **Multi-Game Support** - Minecraft, Palworld, and more with game-specific configurations
- **Free Tier** - 30 or 60-day renewable free servers with automatic cleanup
- **Payment Integration** - Stripe Embedded Checkout with webhook-driven provisioning
- **Server Management** - Real-time console, file manager with in-browser editing, resource monitoring
- **SFTP Access** - Full file access with password rotation via Pterodactyl API
- **Authentication** - Better Auth with Discord/Google OAuth and email/password. 2FA (Planned)
- **Internationalization** - almost Full German and English translations (next-intl)
- **Background Jobs** - Custom Bun worker for server provisioning, reminders, and cleanup

## Tech Stack

**Frontend**

- Next.js 16 (App Router) with TypeScript
- Tailwind CSS + shadcn/ui components
- next-intl for i18n (de/en)
- Real-time WebSocket console

**Backend**

- Server Actions for mutations
- Route handlers for Pterodactyl API proxying
- Better Auth (Prisma adapter)
- Prisma ORM + PostgreSQL
- Nextjs caching for KeyValue from Database
- Upcomming: Redis cache

**Integrations**

- Pterodactyl Panel API (requires custom modifications)
- Stripe payment processing + webhooks
- Discord/Google OAuth

## Assets

Each supported game ships a **small themed icon** at
`public/images/{light,dark}/games/icons/<slug>.webp` — render it with the auto-switching
`ThemeImage` component (`<ThemeImage src={`games/icons/${slug}.webp`} />`), which picks the
light or dark file for you. Wide banners live at `public/images/games/banners/<slug>.jpg`.
Details, and what to do when a game has no icon yet, in `docs/game-images.md`.

## Project Status

This is production code for Scyed.com. It likely won't work out of the box for others due to:

- Undocumented Pterodactyl Panel modifications
- Hardcoded assumptions about panel structure
- Custom API endpoints required on panel side

No setup documentation is planned. Use as reference only.

## Notes

License TBD.

Repo-level AI agent guidance lives in `AGENTS.md`. Reusable skills live under `.agents/skills/`.

No AI was harmend in the making of this project

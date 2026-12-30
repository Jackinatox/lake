# Lake – Agent Guide

Keep `AGENTS.md` and `CLAUDE.md` identical when updating this guide.

## Parallel development

In a linked Git worktree, run `bun dev` and use the printed **Lake worktree login** URL
on `localhost` for all requests. Each worktree picks its own port and session cookie.
Use `bun dev -p <port>` to pin it. Keep the printed `user=agent-<port>` for your test account,
or use `?user=admin-<port>&role=admin` for admin tests.
All worktrees intentionally share the development database, Pterodactyl panel and worker.
Use the existing infrastructure and limit test changes to your own accounts and servers.
Changes to global settings affect other agents. Avoid database resets and broad cleanup.
Do not edit the copied auth URLs or use the forwarded domain for local login.
See [dev agent login](docs/dev-agent-login.md) for setup and external integrations.

## Feature documentation

Read the relevant entries in `docs/` before exploring a feature. Update them when behavior
changes. For complex new features, add a focused guide with file paths and data flow and
link it in the index below.

## Architecture

- **Runtime** Next.js 16 App Router. Locale-prefixed pages live under `app/[locale]`; the root shell is `app/layout.tsx`. Locale handling uses `proxy.ts`, `i18n/routing.ts`, and `i18n/request.ts` for `de`/`en`.
- **Startup & Observability** `instrumentation.ts` runs `performVerification()` on Node startup and hard-fails if required env vars or seeded DB constants/resources are missing. Prefer `logger` for new server code; some startup/infra paths still use `console.*`.
- **Auth** `auth.ts` configures Better Auth with Prisma adapter, Discord + Google OAuth, email/password with required verification, 2FA, API keys, usernames, admin plugin, last-login tracking, and Turnstile captcha (off under `next dev`). **To log in for browser testing, open `/api/dev/login` (`?role=admin` for an admin) on the dev server — see `docs/dev-agent-login.md`.** Social signups provision a Pterodactyl user immediately; email/password signups defer PT provisioning until the first verified session. The auth route lives at `app/api/auth/[...all]/route.ts`; client helpers live in `lib/auth-client.ts`.
- **Database** Prisma schema lives in `prisma/schema.prisma`; the generated client is emitted to `app/client/generated` and wrapped by `lib/prisma.ts` with `PrismaPg`. In application code always import the shared client from `@/lib/prisma`.
- **Domain Models** Important tables include `GameServer`, `GameServerOrder`, `GameData`, `Location`, `CPU`, `RAM`, `Package`, `ResourceTier`, `HardwareRecommendation`, `Refund`, `SupportTicket`, `JobRun`, `Log`, `Email`, `KeyValue`, `BlogPost`, `ChangelogEntry`, and `Verification`. Key enums include `OrderType`, `ProvisioningStatus`, `RefundStatus`, `RefundType`, `RefundServerAction`, `TicketStatus`, `WorkerJobType`, `LogType`, `LogSource`, and `LogLevel`.
- **Pterodactyl Integration** Admin API helpers live under `lib/Pterodactyl/ptAdminClient.ts`; user API helpers in `lib/Pterodactyl/ptUserClient.ts`; websocket helpers in `lib/Pterodactyl/webSocket.ts`; lifecycle helpers live under `lib/Pterodactyl/**`. `NEXT_PUBLIC_PTERODACTYL_URL` and per-user `session.user.ptKey` are used widely in the dashboard, file manager, console, and server actions.

## Core Workflows

- **Order Surface** The canonical order routes are `app/[locale]/order/`, `order/[gameSlug]`, `order/[gameSlug]/setup`, `order/configure`, `order/configure/games`, `order/checkout`, `order/free`, `order/free/[gameSlug]`, and `checkout/return`. There is no `booking2` route, but `components/booking2/*` are still reused inside setup, free-server, and change-game flows.
- **Checkout Actions** Paid flows go through `app/actions/checkout/checkout.ts`. `checkoutAction()` currently creates `CONFIGURED` or `UPGRADE` orders and returns a Stripe Embedded Checkout client secret. `TO_PAYED` exists in the schema/UI but is still unimplemented. The schema still carries legacy `NEW`, `PACKAGE`, and `RENEW` types, and webhook provisioning still handles them if they already exist in the database.
- **Free Tier** `checkoutFreeGameServer()` creates a `FREE_SERVER` order with `status: 'PAID'` and queues provisioning immediately; it is not Stripe-webhook-driven. Free-tier limits/config come from `lib/free-tier/config.ts` plus `KeyValue` entries like `FREE_SERVERS_LOCATION_ID`, `FREE_TIER_MAX_SERVERS`, and related constants in `app/GlobalConstants.ts`. `app/actions/gameservers/extendFreeServer.ts` handles free-server extension logic.
- **Payments & Webhooks** `components/payments/PaymentElements.tsx` only renders Stripe Embedded Checkout once a client secret exists; auth/session gating happens in the calling pages and actions. Stripe webhook handling lives in `app/webhook/route.ts` and `handleCheckoutSessionCompleted.ts`; it updates Stripe IDs, marks orders `PAID`, queues worker provisioning for `NEW`/`CONFIGURED`/`PACKAGE`, runs upgrades for `UPGRADE`, and records failures through `ProvisioningStatus`.
- **Refunds & Withdrawals** Refund logic is split between `app/actions/refunds/requestRefund.ts`, `app/actions/refunds/adminRefund.ts`, `lib/refund/refundLogic.ts`, and `lib/refund/undoRefundedOrder.ts`. The code distinguishes self-service legal withdrawal (`WITHDRAWAL`, pro-rata cancellation) from admin goodwill refunds (`REFUND`) and uses `serverAction` (`SUSPEND`, `SHORTEN`, `NONE`) to decide Pterodactyl side effects. Webhook reconciliation lives in `app/webhook/handleRefundWebhooks.ts`.
- **Gameserver Dashboard** Server pages under `app/[locale]/gameserver/**` use a mix of server actions, direct Pterodactyl client calls with `session.user.ptKey`, and websocket-backed live state. The active console stack is `ServerLoader` + `contexts/WebSocketContext.tsx` + `hooks/useServerWebSocket.ts`; `hooks/useWebSocket.ts` is a lower-level legacy hook.
- **Support / Content / Admin** Support tickets are created via `app/api/tickets/route.ts`. Admin surfaces under `app/[locale]/admin/**` cover gameservers, users, sessions, logs, API keys, refunds, key values, job status, cache invalidation, tickets, status, wings, blog, and changelog. Public content pages live under `blog`, `changelog`, `support`, `profile`, and `withdrawal`.

## Conventions & Integration

- **Server Actions** Start files with `'use server'` and retrieve the session via `auth.api.getSession({ headers: await headers() })` when auth is required.
- **Env Access** Use `process.env`. Next.js embeds public values at build time. Pass public Docker build arguments as documented in the README and supply secrets only at runtime.
- **Validation** Reuse schemas from `lib/validation/**` and shared types from `models/prisma.ts`, `models/config.ts`, and `types/jobs.ts` instead of inventing ad hoc shapes.
- **Logging** Prefer `logger` from `@/lib/logger` for new server/application code with `LogType` and `LogLevel`. Do not add new `console.*` calls unless you are intentionally working in startup/build/infra code where plain stdout/stderr is the right tool.
- **KeyValue Store** Runtime-managed content and config live in `KeyValue`; use `lib/keyValue.ts` and cache tags such as `keyValue` rather than hardcoding values.
- **API Routes** There is no `app/api/servers/**` tree. Current routes include `app/api/auth/[...all]`, `orders/[orderId]`, `provisioning/[jobId]`, `jobs/*`, `status`, `uptime`, `tickets`, `promExport`, and `testing`. Status/metrics routes can be protected by API key permissions via `lib/apiRouteAuth.ts`.
- **Notifications & Analytics** User emails are assembled in `lib/email/sendEmailEmailsFromLake.ts`; admin notifications use `lib/Notifications/telegram.ts`; signup/auth analytics also flow through `lib/posthog.ts`.
- **UI Patterns** Preserve the existing shadcn/Tailwind language. The `Card` component already carries responsive padding; avoid wrapping it in redundant padding/margin. When not using `Card`, default to `p-2 md:p-6`. Order and dashboard screens lean on sticky headers, sticky mobile action bars, and compact mobile layouts.

## Tooling

- **Package Manager** Use Bun only: `bun install`, `bun dev`, `bun build`, `bun start`, `bunx ...`.
- **Database & Prisma** Start Postgres with `docker compose up db`. After schema changes run `bunx prisma migrate dev --name <desc>`, `bunx prisma generate`, and `bunx prisma db seed` as needed.
- **Worker Dependency** The app expects an external worker reachable via `WORKER_IP`. `package.json` still contains `bun run worker`, but the checked-out repo currently does not include a `worker/` directory, so treat that script as external/missing unless the user provides it.
- **Required Secrets** Core runtime needs `BETTER_AUTH_SECRET`, `MAP_SHARE_SECRET`, `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`, `DATABASE_URL`, Discord and Google OAuth creds, Stripe keys plus `webhookSecret`, `NEXT_PUBLIC_PTERODACTYL_URL`, `PTERODACTYL_API_KEY`, `WORKER_IP`, mail/Telegram/PostHog envs, and Turnstile keys (not required under `next dev`). `instrumentation.ts` and `lib/startup.ts` fail fast if required values or seeded KeyValue records are missing.
- **Formatting** Follow the existing alias imports from `tsconfig.json` (`@/`). The repo uses Prettier, ESLint, Next.js, and Tailwind 4-era packages; prefer targeted checks for touched files before broad repo-wide commands.

## Agent Workflow

- **Project Guidance** Treat this file as the canonical repo guidance for Codex-compatible agents. `.github/copilot-instructions.md` may lag behind the live code.
- **Skills** Reusable project skills live under `.agents/skills/`. Prefer those skills when a task matches them.
- **Safety** This repository may have unrelated local changes. Do not revert user edits unless the task explicitly requires it.
- **Validation** Prefer targeted checks for the files you changed before broader repo-wide commands.

## Docs index (`docs/`)

- `dev-agent-login.md` — **Agents testing in the browser: start here.** `GET /api/dev/login`
  (`?role=admin`, `?user=<slug>`, `?redirect=`) logs in as an auto-created test user, and the
  Turnstile captcha is off. Both work only under `next dev` (`lib/devMode.ts`). Read when you
  need to log in to test something, when touching captcha/auth dev behavior, or **before giving
  the user a dev-server URL** (for DevLake, use the VPN address `10.1.17.5`).
- `admin-log-viewer.md` — The unified `Log` table (lake `APP` + worker `WORKER` lines, its
  column contract with the worker) and the `/admin/logs` viewer on it: dense log rows, the
  filter set and its URL params, the links from a log row into the admin gameserver list,
  and the `serverId` filter on that list. Read when writing logs, touching the log viewer,
  `getLogs`, or the gameserver admin filters.
- `admin-emails.md` — The `/admin/emails` log of every `Email` row (status, category, retries,
  errors, mailer response, preview): URL params, the clickable status/category chart, how emails are
  matched to a user without a `userId` column. Read when touching it or the `Email` table.
- `admin-gameserver-panel.md` — The `/admin/gameservers` panel: the summary tiles, the
  "needs attention" chips, the distribution card, the dense server rows and every
  URL param. Read when touching the gameserver admin screen, its filters, or the
  links between it and the log viewer / Pterodactyl panel.
- `game-images.md` — Where per-game icons and banners live
  (`public/images/{light,dark}/games/icons/<slug>.webp`, `games/banners/<slug>.jpg`), how
  `ThemeImage` picks the themed one, and `hasGameIcon()` for games without art. Read when
  showing a game icon anywhere or adding a game.
- `admin-job-status.md` — The `/admin/jobStatus` dashboard: how the jobs the
  worker reports are joined with the `JobRun`/`Log` tables, the
  Prisma-derived types in `types/jobs.ts`, and the job-name ↔ `WorkerJobType`
  bridge in `lib/jobs/workerJobs.ts`. Read when adding a worker job or touching
  the job API routes.
- `modpack-feedback-and-beta.md` — Modpack beta feedback feature (Feedback
  table, dashboard survey card, server actions) and the KeyValue-based
  modpack kill switch. Read when touching feedback, the beta status, or the
  modpack tab's visibility.
- `free-server-kill-switch.md` — The `free_server_creation_enabled` KeyValue
  boolean: startup requirement, the banner on the free order pages, and the
  uncached check in `checkoutFreeGameServer`. Read when touching free server
  availability or the free order pages.
- `free-server-terms.md` — The terms of use for free game servers: the `legal_free_terms_*`
  KeyValue keys, the `/legal/free-terms` page and the notice at the create and extend buttons that
  the click accepts them together with the AGB. Read when touching free server creation or legal pages.
- `pride-logo.md` — The animated Pride logo (six color blocks in the baseline that grow around
  the cloud on hover/tap): the u-map canvas engine, the animation variants, the dev-only lab at
  `/dev/pride-logo`, and `DEV_EXTRA_ORIGINS` for testing on a phone.
- `content-placement.md` — Where user-facing information goes: rendered by lake from its
  own data, FAQ entries, or the Starlight docs (`Scyed/lake-docs`, scyed.com/docs). Read
  before writing FAQ texts, docs pages or page copy that states prices, limits or rules.
- `seo.md` — robots.txt, sitemap (with hreflang), canonical/hreflang via
  `createPublicMetadata`, noindex for private sections (why not robots.txt
  `Disallow`) and JSON-LD. Read when adding a public or private page, or
  touching the sitemap, robots, structured data or the proxy matcher.
- `server-suspension.md` — Admin suspension/quarantine of gameservers: the
  `GameServerSuspension` table (and why it is not a `GameServerStatus` value),
  the admin panel actions, the Pterodactyl suspend guard, the two emails, and
  the layout that blocks `/gameserver/[server_id]/*`. Read when touching
  suspensions, `GameServerStatus`, or `toggleSuspendGameServer`.
- `game-config-editors.md` — The per-game "Config" dashboard tab: the slug-keyed
  registry, the generic form editor and `.properties` format, the shared file cache
  (`useServerFile`), and the Minecraft whitelist + `server.properties` panels with their
  attention dot. Read when touching game config files or adding a game's config panels.
- `satisfactory-interactive-map.md` — "Open in interactive map" for Satisfactory servers: the
  verified save folder, the signed 24-hour token, the per-server share link for players
  (`MapShareLink`, `MAP_SHARE_SECRET`, rate limit), and the public CORS route that streams the
  newest save to satisfactory-calculator.com. Read when touching Satisfactory saves or that route.
- `maintenance-mode.md` — The `MAINTENANCE_MODE` env switch: site banner, the proxy
  redirect of `/gameserver/**` + `/order/**` to `/maintenance`. Read when the panels must
  go offline or when touching `proxy.ts`.
- `support-tickets.md` — The new conversation-based ticket system (`Ticket*`
  tables, `/support/tickets/*`, `/admin/support`) that coexists with the legacy
  `SupportTicket`: status flow, internal notes, emails/Telegram, the worker
  auto-close contract and the switch-over checklist. Read when touching
  tickets or support pages.
- `server-upgrade.md` — Up/downgrade + extension of paid servers: the pricing formula
  (`lib/upgrade/pricing.ts`, remaining-time adjustment + full-price extension, no refunds),
  the usage checks for smaller tiers, the checkout/webhook flow and the kill switch. Read when
  touching upgrade prices, `UPGRADE` orders or the upgrade page.
- `server-ports.md` — Ports a server owns: tier `ports` = Pterodactyl allocation limit,
  `GameServer.allocations`, the `max` rules in the worker and lake (refund revert, admin edit),
  and the backfill scripts. Read when touching allocations, ports, tiers' `ports`, or
  `feature_limits` in any `PATCH /build`.
- `worker-modpack-provisioning.md` — Data contract between `lake` and the
  external provisioning worker for Modrinth modpack installs
  (`gameConfig.modpack`, egg variables). Read when changing the minecraft
  `gameConfig` shape or provisioning.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

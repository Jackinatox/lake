# Lake

Next.js 15 (App Router) game-server hosting platform. Prisma 7 + PostgreSQL
(client generated into `app/client/generated`), Better Auth, next-intl
(`messages/en.json` / `messages/de.json`), shadcn/ui + Tailwind, Pterodactyl
panel API, external provisioning worker (separate repo).

## Documentation system — read this first

To keep context/token usage low, detailed feature knowledge lives in dedicated
markdown files under `docs/`, NOT in this file. How to use it:

1. **Before exploring the codebase** for a task, check the index below. If a
   doc covers your topic, read that file — it replaces a codebase exploration
   and names the exact files involved.
2. **Only read the docs relevant to your task.** Never read all of them
   preemptively; the whole point is saving tokens.
3. **Keep docs truthful.** If you change behavior that a doc describes
   (file paths, key names, data contracts, flows), update that doc in the same
   change. A stale doc is worse than none.
4. **Add new docs** for any feature complex enough that the next agent would
   otherwise need multi-file exploration to understand it. One topic per file,
   kebab-case filename, and add one index line below. Lead the doc with a
   2–3 sentence summary, then concrete file paths and data flow. Do not
   duplicate what a quick read of a single file would reveal.
5. This file stays lean: project one-liner + index only. Detailed content
   belongs in `docs/`.

## Docs index (`docs/`)

- `dev-agent-login.md` — **Agents testing in the browser: start here.** `GET /api/dev/login`
  (`?role=admin`, `?user=<slug>`, `?redirect=`) logs in as an auto-created test user, and the
  Turnstile captcha is off. Both work only under `next dev` (`lib/devMode.ts`). Read when you
  need to log in to test something, when touching captcha/auth dev behavior, or **before giving
  the user a dev-server URL** (they reach the VM only via VPN at `10.1.17.5`, never `localhost`).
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

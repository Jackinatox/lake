# Admin gameserver panel (`/admin/gameservers`)

Dense, URL-driven cockpit for every gameserver. Top to bottom: the filter bar
(one row of content-width controls, incl. a `created` timespan that defaults to "Any time"), six KPI tiles, a row of "needs attention" chips, a
stacked distribution bar, and a 32px-per-row list with expandable detail. The filters
come first because **everything below them describes the set they define**. It replaces the old 14-column
`GameserversTable` and shares its idiom with the log viewer (see
`admin-log-viewer.md`) — colour instead of badges, one line per record, every bit of
state in the query string. There is still no per-server page; the expanded row is it.

## Files

- `app/[locale]/admin/gameservers/page.tsx` — admin guard, param parsing, every query.
- `app/[locale]/admin/gameservers/ServerSummary.tsx` — KPI tiles + attention chips.
- `app/[locale]/admin/gameservers/ServerDistribution.tsx` — distribution card (5 dimensions).
- `app/[locale]/admin/gameservers/ServerFilters.tsx` — filter bar (themed game icons via
  `ThemeImage`, see `game-images.md`) + clear-all button.
- `app/[locale]/admin/gameservers/ServerList.tsx` — header, sorting, selection, paging.
- `app/[locale]/admin/gameservers/ServerRow.tsx` — one server line + expanded detail.
- `app/[locale]/admin/gameservers/useServerParams.ts` — the only writer of the query string.
- `app/[locale]/admin/gameservers/presentation.ts` — status/plan colours, expiry tone.
- `app/[locale]/admin/gameservers/types.ts` — `ServerStats`, `ServerSlice`, filter/sort state.
- `lib/gameserver/adminServers.ts` — default scope, attention + renewal definitions, formatting.
- `lib/Pterodactyl/panelUrls.ts` — deep links into the Pterodactyl panel.
- `lib/Pterodactyl/serverWings.ts` — `fetchServerWings`: wing per row, asked from the worker (2 s cap).
- `components/admin/AdminUserPicker.tsx` — shared server-side-searching user combobox.
- `models/prisma.ts` — `GameServerAdminRow` (the row payload).
- Unchanged and reused: `EditServerDialog`, `AdminServerActionsMenu`, `SuspensionDialogs`.

## One selection, three views

The summary tiles, the distribution bar and the list all read the **same** `where` — the
one the filter bar defines. Only the list is paginated; the aggregates always cover the
whole selection, so "50 of 412 servers" in the list and "412" in the tiles are the same set
seen at two resolutions, and a segment of the bar is always exactly a slice of the list.

That includes the default scope: deleted servers are left out of the chart exactly when
they are left out of the list, never on a rule of the chart's own.

The filter is built as _named pieces_ (`parts` in `page.tsx`) and `selection(...without)`
reassembles them. Only one caller passes `without`: the **attention chips** count without
their own filter applied. They are a toggle group, and counting them inside their own
selection would zero out every chip but the active one — and a chip showing 0 is disabled,
so there would be no way to switch from one to another.

Two scopes are on before any filter is touched: deleted servers are hidden
(`status != DELETED`, the `scope` piece) and so are suspended ones (the `suspension` piece,
default `active`). Suspension is deliberately **not** an attention chip — it is a scope with
its own three-way control, because an admin almost always wants the servers that are not
quarantined. The "Quarantined" KPI tile keeps counting them anyway: it is the one query that
drops the `suspension` piece (`selection('suspension')`), so it reads the real number in the
default view and tells you there is something to switch to. It is dropped
whenever the status checkboxes pick an explicit set (they then say exactly what to show), and when a
`serverId` or `search` pinpoints a row — finding a deleted server is usually the reason
such a link was followed.

## URL params

| Param                  | Meaning                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `search`               | name, lake id, `ptServerId`, numeric `ptAdminId`, owner email/username                                                                                       |
| `userId`               | owner; clearing it also clears `serverId`                                                                                                                    |
| `serverId`             | single server — no control of its own, a deep-link target only                                                                                               |
| `type`                 | `FREE` / `PACKAGE` / `CUSTOM`                                                                                                                                |
| `locationId`, `gameId` | numeric; a non-numeric value is ignored, not passed to Prisma                                                                                                |
| `status`               | comma-separated `GameServerStatus` list from the checkbox popover (groups "Active": CREATED, CREATION_FAILED, ACTIVE / "Not active": EXPIRED, DELETED — `STATUS_GROUPS`); absent = all but deleted; legacy `ANY` = every status |
| `attention`            | one `AttentionKey` (see below)                                                                                                                               |
| `renewal`              | one `RenewalKey` (see below)                                                                                                                                 |
| `created`              | timespan on `createdAt`: `ALL` / `1d` / `7d` / `30d` / `90d` / `365d`. Absent means `DEFAULT_CREATED_RANGE` (`ALL`), so it is the narrower ranges that need the param |
| `sort`, `dir`          | `created` (default, i.e. newest booking first) / `expires` / `name` / `ram` / `cpu`; `desc` default. The Paid column is not sortable (summed from orders)                                                |
| `page`, `limit`        | `limit` ∈ {25, 50, 100, 200}, default 50                                                                                                                     |
| `suspension`           | quarantine scope: `active` (default, hides quarantined) / `suspended` / `all`. Absent means `active`, so it is the other two that carry the param              |
| `suspended=true`       | legacy alias of `suspension=suspended`, kept for bookmarked links                                                                                            |

`useServerParams` is the single writer: `setParams` patches (and resets `page`),
`toggleParam` clears a param that already holds the clicked value, `only` replaces the
dimension filters — that is what the distribution bars use, so clicking a slice shows
_that_ slice instead of intersecting it with whatever was already filtered — and
`clearAll` backs the Clear button. The difference between the last two is what survives:
`only` carries `VIEW_PARAMS` (`limit`, `sort`, `dir` **plus `created` and `suspension`**),
because dropping those would snap the view back to its defaults — any time, no
suspended servers — and could hide the very servers whose slice was clicked; `clearAll`
keeps only the layout params, so both scopes are reset along with every other filter. All three push inside a transition, and the `pending` flag dims the
affected card while the server component re-renders.

## Attention chips

`ATTENTION_META` / `attentionWhere()` in `lib/gameserver/adminServers.ts`. The chip's
count and the filtered list use the _same_ `where` fragment, so a chip that says 3
always lists exactly those 3 servers.

| Key        | Detects                                                                          |
| ---------- | -------------------------------------------------------------------------------- |
| `failed`   | `CREATION_FAILED` — PT rejected the create call                                  |
| `upgradeFailed` | a paid `UPGRADE`/`DOWNGRADE` order that is `FAILED`, or still `PENDING` 10 min after payment (interrupted, `lib/upgrade/staleChange.ts`) — retry via the actions menu (docs/server-upgrade.md) |
| `stuck`    | still `CREATED` after `STUCK_INSTALL_MINUTES` (30) — install never reported back |
| `orphaned` | live server with no `ptServerId`/`ptAdminId` — lake cannot reach it              |
| `overdue`  | `ACTIVE` past its expiry — the worker has not caught up                          |
| `errors`   | ERROR/FATAL `Log` rows (lake or worker) in the last `ERROR_WINDOW_HOURS` (24)   |

## Distribution card

One **stacked bar**, not a row per slice: five dimensions (Location, Game, Status, Plan,
Renewals) across a single 12px bar, with a legend underneath that doubles as the direct
labels and as the filter — clicking a segment or a legend chip applies that slice,
clicking the active one clears. Hovering either dims the other segments.

Every bar is a `groupBy` over the current selection, so filtering a dimension collapses
its own bar to a single full-width segment — the dropdown (or Clear) is how you move to
another slice. Location and Game also carry `_sum` of `ramMB`/`cpuPercent`, so they can be
weighted **by servers or by RAM** — the RAM view is the capacity picture (which location
carries the sold GiB), the server view is the headcount. Renewals are five _exclusive_
buckets (`renewalWhere()`: overdue, ≤24h, 1–7d, 7–30d, 30d+) over live servers only;
deliberately not cumulative, because an "expiring this week" number that swallows the
overdue ones hides the only bucket an admin has to act on.

Colour rules worth keeping:

- Status, Plan and Renewals carry their own meaning-colours (`presentation.ts`,
  `RENEWAL_BAR`) — the same ones the rows use, so a red dot means the same thing everywhere.
- Location and Game have no natural colour, so they draw from `SERIES_COLORS`, a fixed
  eight-slot categorical palette defined as CSS variables (`--series-1…8` in
  `app/globals.css`, with their own steps under `.dark`) and applied **inline**, not as
  `bg-[#hex]` utilities — an arbitrary-value class only exists if Tailwind's scanner picked
  it up, which in dev can lag an edit and leave the bar unpainted until a rebuild. The slot
  (`ServerSlice.colorIndex`) is assigned in `page.tsx` from the **complete** list of
  locations/games — the one loaded for the dropdowns, which never narrows — not from the
  slices that survived the filter. That is what keeps a location's colour identical across
  filter changes and reloads; only adding or removing a location shifts the slots. Entities
  past the eighth share the neutral grey instead of getting an invented ninth hue, keeping
  their own slice and label.
- The palette is validated for colour-vision deficiency against both surfaces (worst
  adjacent ΔE 9.1 light / 8.4 dark, OKLab ×100). Three light steps sit under 3:1 contrast,
  which is allowed only because every slice is named in the legend — do not drop the legend.
- Segments are separated by a 2px gap that shows the surface, never by a border, and
  zero-weight slices are kept out of the bar (they would still eat a gap) but stay in the
  legend, where a "0" is worth reading.

## Row

One 32px line: status dot, name (+ free marker, suspension, missing-PT-link and error
badges), owner, game, location, wing, `3t · 3G · 16G` compute, `10b · 2p` backups/ports,
**Paid** — the total of the server's paid orders (`PAID`, `PARTIALLY_REFUNDED`, `REFUNDED`:
creation, extensions, upgrades) minus `SUCCEEDED` refunds, loaded for the page's ids in
`page.tsx` (`ServerPayments`); the tooltip gives the count and the refunded part. It is
deliberately not `GameServer.price`, which is only the first order's price for whatever
duration was booked. Then **Created** — the first booking (`createdAt`, absolute — it is
matched against invoices; the tooltip adds the time, the relative distance and the last
extension, `lastExtended` counting only when it is later than creation), relative expiry (red overdue / amber
< 24 h), the `ptServerId` (click to copy — it
is the id that goes into the panel or a ticket; `—` when the server was never
provisioned), a logs link, a PT-console link and the actions menu. The expanded panel groups into three columns — **identity** (server id, owner, both PT
ids, all copyable), **setup** (status, game, wing — linked to `panelAdminWingUrl`, plan, and one `Resources` line carrying CPU,
RAM, disk, backups, ports and the tier) and **dates** (created, last extended, expires) —
followed by `errorText`, the full suspension, `gameConfig` JSON and a link row.

## Wing (from the worker)

Lake has no connection to the Pterodactyl database; the worker has. So the wing column comes
from the worker: `fetchServerWings` posts the page's `ptAdminId`s to
`POST {WORKER_IP}/v1/servers/wings` (`{ ptAdminIds: number[] }`, max 500) and gets
`{ wings: { [ptAdminId]: { id, name } } }` back (ids unknown to the panel are absent). The
worker side is `src/modules/pterodactyl/Wings/` in `lake-worker`.

It is a live lookup, not a stored column, so the wing can be **shown but not filtered or
charted**. It is capped at `SERVER_WINGS_TIMEOUT_MS` (2 s, `AbortSignal.timeout`): when the
worker is slow, down or errors, the page still renders, the toolbar shows "Wing lookup
failed: …" in red, the column shows `error` and the expanded row the reason. Unprovisioned
servers (no `ptAdminId`) show `—`, even when the lookup fails. Every failure is also
logged as `WARN` / `SYSTEM` ("Wing lookup failed: …"). Filtering by wing would need a
`ptWingId` column kept in sync by the worker.

## Links out — and back in

- Row → `/admin/logs?userId=…&serverId=…&range=7d`, and the red error badge →
  the same with `level=ERROR&range=1d`. Together with the log viewer's links _into_
  this page, a server can be followed in both directions without a search.
- The row's terminal icon opens `panelServerUrl` — the **user-facing** console
  (`{panel}/server/{ptServerId}`), the fastest path to a server's live log. The admin-side
  links stay in the expanded panel: `panelAdminServerUrl`
  (`{panel}/admin/servers/view/{ptAdminId}`) and `panelAdminUserUrl`
  (`{panel}/admin/users/view/{ptUserId}`). All three return `null` when the id or
  `NEXT_PUBLIC_PTERODACTYL_URL` is missing, so an unprovisioned server simply shows no link.

## Query cost

One `Promise.all` does the page, its count, the selection aggregate, four `groupBy`s, the
renewal-value sum, 6 attention counts, 5 renewal counts and the filter options; a
second round groups error logs for the ids on the page, in parallel with the worker wing lookup (≤ 2 s). ~20 round trips per view —
fine for an admin screen, but worth folding into fewer statements if the server count (or the
`Log` table) grows a lot. The composite indexes suggested in
`admin-log-viewer.md` would also help the `errors` chip.

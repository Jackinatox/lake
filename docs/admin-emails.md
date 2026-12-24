# Admin email log

`/admin/emails` (tile **System → Emails** on `/admin`) lists every `Email` row. Each row shows
status, category (`type`), retries, error text, the mailer response, attachments, and a sandboxed
preview of the HTML. **Email History** in the `/admin/users` row menu opens the same page with
`?userId=<id>` set.

## URL params

All filters live in the URL, so you can paste a view into a ticket:

- `userId`: filters to one user.
- `status`: `SENT`, `FAILED`, or `PENDING`.
- `type`: any `EmailType`.
- `range`: `24h`, `7d`, `30d`, or `90d`. Leaving it out means all time.
- `search`: matches recipient, subject, or error text (case-insensitive).
- `retried=1`: only emails with `retries > 0`.
- `page`: 50 emails per page.

Unknown values are ignored. A `userId` that doesn't exist shows an empty list, not every email.

The chart card at the top has two parts. The status bar counts the selection **without** the
status filter, so the split stays visible. The category bars also ignore the category filter, so
every category stays comparable (top 8, the rest summarized as "+N more"). Clicking a segment, a
legend entry, or a category row sets that filter, and clicking it again clears it.

## Matching emails to users

`Email` has no `userId`. The `userId` filter (`userWhere()` in `lib/admin/emails.ts`) matches an
email when either:

- `recipient` equals the user's **current** address (case-insensitive), or
- `GameServerId` points to one of the user's servers.

The "User" shown on a row is the owner of the email's game server if it has one. Otherwise it's
the account whose address equals `recipient`. So account emails (verification, password reset,
2FA) sent to an earlier address don't match the user. If `Email` ever gets a `userId`, switch both
places to use it.

## Files

- `lib/admin/emails.ts` (server-only): URL parsing, the where clauses, the list `select` (no
  `html`, no attachment bytes), the stats, and the user lookup.
- `lib/admin/emailPresentation.ts`: types, the time ranges, the category groups and labels, and the
  status colors. The client components use it too.
- `app/[locale]/admin/emails/`:
    - `page.tsx`: the server page.
    - `EmailLog.tsx`: the layout: chart card, then one card with toolbar, table and page buttons.
    - `EmailChart.tsx`: the stacked status bar and the per-category bars, with hover tooltips.
    - `EmailFilters.tsx`: the toolbar. The user filter reuses `components/admin/AdminUserPicker`.
    - `EmailTable.tsx`: the dense table, one 32px row per email. A click expands `EmailDetails.tsx`.
    - `format.ts`: dates in the fixed `Europe/Berlin` time zone (avoids hydration mismatches).
    - `useEmailParams.ts`: writes the filters to the URL.
- `app/actions/emails/adminEmails.ts`: `getAdminEmailHtml`, which loads an email's body when its
  row is opened. The body renders in an `<iframe sandbox="">`, so stored HTML can't run scripts.

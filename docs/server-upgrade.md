# Server upgrade / downgrade / extension (paid servers)

`/gameserver/[id]/upgrade/payedServer` has two modes (tabs in `UpgradeGameServer.tsx`,
`?mode=downgrade` preselects the second):

- **Upgrade & extend**: a more expensive CPU/RAM/tier and/or an extension, paid in one Stripe
  checkout.
- **Downgrade & rebalance**: free, no Stripe, any CPU/RAM/tier mix (e.g. less RAM for more
  CPU). The value of the time left is kept: the expiry moves later (cheaper), earlier (pricier,
  paid with runtime) or not at all (same daily price), in whole days, always rounded down.
  Shown only while the server has time left and has a resource tier.

Nothing is ever refunded. Free servers use the separate `upgrade/freeServer` flow (not covered
here).

## Pricing — `lib/upgrade/pricing.ts`

`quoteServerChange()` is pure and used by both the configurator and `checkoutAction`:

- **adjustment** = (daily rate of new config − daily rate of current config) × time left until
  `GameServer.expires`; daily rate = (CPU + RAM + tier monthly price) / 30 at today's
  location prices. 0 for an expired server. Never negative: a cheaper config while time is left
  gets status `USE_DOWNGRADE` (the UI offers to switch modes). On an expired server a cheaper
  config is fine together with the extension, because there is no time left to credit.
- **extension** = `calculateNew()` of the *new* config for the extension days, i.e. full price
  incl. the duration modifiers in `paymentLogic.ts` (7 d surcharge, ≥90 d discount). The
  modifier applies only to the extension, never to the adjustment.
- **total** = adjustment + extension. Statuses: `NO_CHANGE`, `EXTENSION_REQUIRED` (expired server, no extension picked — the configurator hides "don't extend" for expired servers and preselects 30 d), `USE_DOWNGRADE`, `BELOW_MINIMUM` (< 1 €), `OK`.
  Only `OK` can be checked out.

New expiry = max(expires, now) + extension days (`extendedExpiry`); `LEGAL_GRACE_PERIOD_MS`
is added only when the server had already expired.

## Downgrade & rebalance — `quoteRuntimeChange()` in `lib/upgrade/pricing.ts`, `app/actions/upgrade/runtimeChange.ts`

- Any CPU/RAM within the location bounds and any available tier (smaller tiers still need the
  usage checks below). No extension. UI: `components/gameserver/Upgrade/RuntimeChangeConfig.tsx`.
- `deltaDays = floor(remaining × (currentRate / newRate − 1) / 1 day)` (signed, a tiny epsilon
  absorbs float noise so equal prices give exactly 0), `newExpiry = expires + deltaDays`.
  Flooring is always to the user's disadvantage: a gain loses the fraction, a loss costs up to
  one extra day. Paid upgrades charge the exact difference, so no sequence of changes gains
  time. The rounding loss is shown in hours.
- Status `TOO_LITTLE_TIME` if less than `MIN_RUNTIME_AFTER_CHANGE_MS` (1 day) would remain,
  `EXPIRED` without time left, `NO_CHANGE`.
- The user must tick an acceptance checkbox with the new expiry. The client sends the shift it
  showed (`acceptedDeltaDays`). The action refuses with `QUOTE_CHANGED` if the shift recomputed
  at that moment is worse, so a stale page never applies a bigger loss than the one accepted.
- `changeServerWithRuntimeAction` re-checks everything. Under the per-server Postgres advisory lock
  (see **Concurrency** below) it checks for blocks (`findServerChangeBlock`), compares the build
  with the one that was priced, re-reads the expiry and creates a **`DOWNGRADE` order**: `price: 0`, `status: PAID`, no Stripe fields. It then expires
  open upgrade checkouts and applies the order synchronously with `applyUpgradeOrderWithRetry`
  (same code as a paid upgrade). The result is `SUBMITTED`, or `FAILED` + a fatal log (the
  **Upgrade failed** chip, retryable there). The action returns a typed `{ error }`.
- After a successful apply, `powerAfterUpgrade` (same as for paid upgrades, step 3 below) runs in
  `after()`: a running server is restarted if CPU or RAM changed, an offline one stays offline.
  A failed restart is only a warning log. The page warns about the restart next to the button and in the confirmation dialog.
- No separate table on purpose: the order chain is what refunds revert along
  (`revertToPreviousOrder`) and what blocks withdrawing or re-applying older orders, so the
  change has to be in it. The order type is `DOWNGRADE` for every free change, including
  rebalances that cost runtime. A refund of a `DOWNGRADE` is a no-op, it never shows a
  withdrawal or receipt button, and the withdrawal page skips it. The payment history shows it
  as "Free change · runs until …" with 0 €.
  While a change is not on the server it shows "being applied" / "not applied" instead of the date
  (`getUnappliedChange` in `PaymentList.tsx`).
- The client also sends the server state it showed (`basedOn`: expiry, CPU, RAM, tier). If any of
  it changed, e.g. in a second tab, the action returns `QUOTE_CHANGED`: `acceptedDeltaDays` alone
  only fixes the end date as long as the start is the same.

## Concurrency — `lib/upgrade/serverChangeGuards.ts`

`lockServerChanges` (transaction-scoped advisory lock per server) is taken by everything that adds
to a server's order chain: the free change, the upgrade checkout (when it creates its order, and
again when it stores the Stripe session id), the webhook when it marks an upgrade as paid
(`recordCheckoutSession`) and the creation of a `Refund`. Each re-checks its
conditions inside, and no HTTP call happens while it is held. `findServerChangeBlock` refuses a
change while

- another change is not applied yet: `PREVIOUS_UPGRADE_PENDING`, or `PREVIOUS_UPGRADE_FAILED` when
  it needs an admin (`FAILED`, or still `PENDING` after 10 min, i.e. the process was killed;
  `lib/upgrade/staleChange.ts`, also used by the **Upgrade failed** chip and the manual retry);
- a withdrawal or server-ending refund is in flight, or was confirmed less than a minute ago (the
  webhook reverts the server right after that): `REFUND_PENDING`.

Open upgrade checkouts carry absolute values, so they are invalid once the server changes:

- `expireOpenUpgradeCheckouts` closes them on a newer checkout, a free change, a withdrawal and a
  server-ending admin refund (best effort, HTTP outside the lock).
- One paid at that very moment is caught by the webhook: the checkout stores the state it was
  priced on (`serverStateKey`) as `basedOn` in the Stripe session metadata, and
  `findSupersedingChange` compares it under the lock. On a mismatch, or while another change or
  refund is in progress, the order becomes `PAID` + `FAILED` with an `errorText` starting with
  "Superseded:" and a fatal log. It is never applied and the manual retry refuses it: an admin
  refunds it with server action NONE. Until then it blocks further changes of the server.
- The payment is claimed with a conditional update (only from `PENDING`, `EXPIRED`,
  `PAYMENT_FAILED`), so duplicate webhook deliveries neither provision twice nor turn a refunded
  order back into `PAID`.

The checkout returns `SERVER_CHANGED` if the server or its expiry changed since the quote. The
manual retry refuses an order whose own `expiresAt` has passed (it would reactivate the server):
a paid one has to be refunded with server action NONE, a free one no longer blocks anything.

## Withdrawal after a later change

Self-service withdrawal is refused when a later active order exists on the server, including a
free `DOWNGRADE` (it converted the order's value into runtime). The right of withdrawal still
exists, **support handles these cases by hand**. `withdrawalBlock` (`lib/refund/withdrawalSupport.ts`)
says whether only free changes (`FREE_CHANGE`) or paid orders (`PAID_ORDER`) came later. The
withdrawal page shows the notice and `WithdrawalSupportButton` directly on the order, the payment
history in the dialog after "Withdraw". The button opens the new-ticket form with category
BILLING, server, subject and message prefilled. The free change's confirmation dialog announces
this beforehand.

## Smaller tiers — `lib/upgrade/tierEligibility.ts`, `lib/upgrade/serverUsage.ts`

`fetchServerUsage()` reads disk usage, backup count and assigned ports from the Pterodactyl
client API with the owner's `ptKey`. `tierBlockers()` blocks a tier if any of those exceed it
(or it is disabled and not the current tier). If usage can't be read, only tiers not smaller
than the current one are allowed and the UI just says downgrading is not available (`upgrade.usage.unknownHint`). The UI explains that backups/files must be deleted and that
the disk usage can lag a few minutes. CPU/RAM bounds come from the location
(`hardwareBounds` / `isValidHardware`).

## Flow

1. `components/gameserver/Upgrade/UpgradeGameServerServer.tsx` → `loadUpgradeContext()`
   (`lib/upgrade/loadUpgradeContext.ts`: server, location, current tier, tier options) +
   usage → client `UpgradeGameServer` / `UpgradeHardwareConfig`. `?extend=7|30|90|180` preselects
   an extension (used by the "extend" links on the card and in settings).
2. `checkoutAction({ type: 'UPGRADE', ptServerId, cpuPercent, ramMb, resourceTierId,
   extendDays })` (`app/actions/checkout/checkout.ts`, `checkoutServerChange`) re-loads
   everything, re-checks bounds + tier usage + suspension, refuses while a paid `UPGRADE` or
   `DOWNGRADE` of that server is not applied yet (`provisioningStatus` ≠ `SUBMITTED` — the server row would
   still show the old spec/expiry; returned as `{ error: 'PREVIOUS_UPGRADE_PENDING' | 'PREVIOUS_UPGRADE_FAILED' }`
   because Next.js masks thrown messages), re-quotes, expires older open
   UPGRADE sessions of that server, creates a `GameServerOrder` (type `UPGRADE`, so refund revert in
   `lib/refund/undoRefundedOrder.ts` works) and a Stripe
   session that expires after 30 min (the price depends on the time left).
3. Webhook → `lib/Pterodactyl/upgradeServer/upgradeServer.ts` sets the PT build
   (memory/cpu/disk/backups/allocations), unsuspends, and writes the order's values +
   `expiresAt` to the `GameServer`. The build is set before unsuspending, so a failed PATCH
   never leaves an expired server running.
   `applyUpgradeOrderWithRetry` (`lib/upgrade/applyUpgradeOrder.ts`) runs it up to 3 times
   (5 s / 30 s apart; it is idempotent). Only then is `provisioningStatus` set: `SUBMITTED`
   (followed by a Telegram payment notification via `sendServerUpgradeNotification`), or
   `FAILED` + `errorText` + a `fatal` log. The checkout return page (`ServerReadyPoller`) waits
   while a paid `UPGRADE` is still `PENDING` and shows the error on `FAILED`. A failed order shows
   up as the **Upgrade failed** attention chip in `/admin/gameservers`. "Retry failed upgrade"
   in the row's actions menu (`retryFailedUpgradeOrder`) applies it again, but refuses if
   another paid order on the server came after it, because applying it would roll that order back.
   **Power after applying:** suspending makes Wings stop the process and unsuspending does
   *not* start it, so the webhook and the manual retry call `powerAfterUpgrade`
   (`lib/Pterodactyl/serverPower.ts`, owner's `ptKey`, never throws) after the order is
   `SUBMITTED`, because it can wait over a minute for a stopping server: an expired server is
   started, a running/starting one is restarted when CPU or RAM changed (so the new limits and
   the Java heap apply), an offline non-expired one is left alone. Skipped while an admin
   suspension blocks the unsuspend or when the order's own expiry has passed. If an expired
   server cannot be unsuspended, the attempt fails and is retried. `extendFreeServer` uses the same helper for an expired
   server. The `?start=true` redirect from the return page stays as a fallback (it only starts
   an offline server). `UpgradeHardwareConfig` warns about the restart (`upgrade.pricing.restartWarning`)
   when CPU/RAM change on a non-expired server.
4. Refund/withdrawal of an `UPGRADE` order: `revertToPreviousOrder` restores the previous
   order's build, expiry, `allocations` and `resourceTierId` (the quote resolves the current tier
   from that id first, so a stale id would credit a refunded tier). `requestUserWithdrawal`
   refuses an order that has a later paid order on the same server. The withdrawal dialog
   (`components/payments/RefundRequestButton.tsx`) mirrors the same `UPGRADE`/`RENEW` split
   and says "upgrade will be undone" instead of "server will be suspended".

**Performance group switch** (DB model `Location`; the UI always says "performance group") is not supported yet (needs a PT server transfer, built separately);
the spots to extend are marked in `checkoutServerChange` and `UpgradeHardwareConfig`.

Kill switch: `PAID_UPGRADE_DISABLED` in `lib/paidUpgrade.ts` shows `UpgradeUnavailable`
and makes `checkoutAction` reject `UPGRADE`.

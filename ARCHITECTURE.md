# Architecture

One Cloudflare Worker serves both the SPA and the API. The client mirrors the entire dataset
locally and computes everything, including reports, on-device. The Worker syncs, fetches FX
rates, stores files, backs up and sends due-payment reminders — it never computes a report.

```
        passkey session (worker/passkeys.ts)
        or, optionally, Cloudflare Access in front (worker/auth.ts)
                              │
                              ▼
┌──────────────────────────────────────────────────────────┐
│  Worker  (worker/index.ts)                               │
│    /api/*  → schema guard → sign-in → sync / fx / backup │
│    else    → ASSETS (the SPA + service worker)           │
│    cron 00:30 UTC → FX → reconcile → R2 snapshot         │
│                     → auth cleanup → update check        │
│    cron hourly :07 → reminders.ts (sends from 08:00 Kyiv)│
└───────────┬──────────────────────────┬────────┬──────────┘
            │                          │        │ Web Push (encrypted, VAPID-signed)
        D1 (SQLite)       R2 (backups, receipts)  ▼
                                         Apple / Google push service → phone
            ▲
            │  POST /api/sync   whole-row upserts, LWW on updated_at
            │  GET  /api/fx     rates by date
            ▼
┌──────────────────────────────────────────────────────────┐
│  Client                                                  │
│    IndexedDB mirror (Dexie) ── every read, every report  │
│    outbox ── drains in background, never blocks a save    │
│    src/lib/*.ts ── pure engines: reports, budgets, fx,    │
│                    prediction, keypad arithmetic          │
└──────────────────────────────────────────────────────────┘
```

## Layers

| Directory | Responsibility |
| --- | --- |
| `worker/` | Sign-in (passkeys, optional Access), sync, FX, receipts, backup, Web Push, update check. No business logic beyond persistence. |
| `shared/` | Imported by both sides: zod schema, money, currency, CSV import. |
| `src/db/` | Local mirror, outbox, sync client, read queries. The only place that writes; `transaction-row.ts` is the only place a transaction row is assembled. |
| `src/lib/` | Pure functions: report engine, budget engine, FX lookup, prediction, calculator. |
| `src/features/` | Screens. Read through `src/db/queries`, write through `src/db/mutations`. |
| `src/ui/` | Primitives. `Amount` is the only component that renders money. |
| `src/i18n/` | Three flat dictionaries. No hardcoded strings in components. |
| `public/` | Static assets, the hand-maintained `manifest.webmanifest`, and `push-sw.js` (the push handler the generated service worker imports). |

## Data flow for a saved transaction

1. `EntrySheet` computes the amount from the keypad expression (`src/lib/calc.ts`).
2. It looks up the FX rate for that date from the local mirror (`src/lib/fx.ts`).
3. `put()` writes the row to Dexie **and** the outbox in one transaction, then returns. The
   sheet closes immediately; nothing awaits the network.
4. The sync client drains the outbox, sends whole rows, and applies the server's response —
   including the caller's own rows with their server-assigned `rev`.
5. Every open screen updates through `useLiveQuery`, on both devices.

## Signing in

Passkey-first (ADR 0008). The Worker accepts either of two proofs, checked in this order:

1. **A passkey session.** WebAuthn through `@simplewebauthn`, in `worker/passkeys.ts`. The cookie is
   `__Host-sayings_session` (Secure, HttpOnly, SameSite=Lax); the database holds only its SHA-256.
   Sessions last 180 days. `POST /api/auth/logout` ends the presented one, `POST
   /api/auth/logout-all` every one the member has.
2. **A Cloudflare Access JWT**, if `TEAM_DOMAIN` and `POLICY_AUD` are set. Signature, issuer and
   audience are verified against the team's keys (`worker/auth.ts`); unset or `CHANGEME`, no JWT is
   accepted. An Access identity gets a member row on first sight.

A new installation has no members and offers only **claim**: the first passkey registered becomes
the owner, and an installation with members refuses claiming for good. "No members" means an empty
`members` table: a removed (soft-deleted) member still counts, so a household whose members have all
been removed cannot be claimed by a visitor. The same rule decides the owner on the Access path
(`ensureMember`). In both, the condition is part of the insert itself, so two people arriving at the
same moment cannot both become owners.

A member and their first passkey are written in one transaction (`enrol` in `worker/passkeys.ts`),
together with the gate that allows it: the empty table for a claim, or an unused, unexpired invite,
which the same transaction marks used. If any part fails, including a passkey id that is already
registered, nothing is written and the invite stays good. The owner mints one-time invite links
(`POST /api/invites`, 48 hours, stored hashed); whoever opens one registers their own passkey.

A response that fails WebAuthn verification — wrong challenge, wrong site, bad signature, or a
passkey nobody registered — is answered 403 with the same message. Challenges have a ten-minute life
and are read and deleted in one statement, so one answers once even when requests arrive together.

The order of registrations in `worker/index.ts` is what decides who a route answers: in Hono, a
handler registered above a middleware never passes through it. Above the sign-in wall, on purpose:
`/api/health`, `/api/reauth` and `/api/auth/*`. Everything else is below it.
`tests/worker/routes.test.ts` calls the Worker itself to pin that.

Two middlewares sit above everything: a per-route cap on request size (64 kB, 4 MB for sync, 5 MB
for a receipt), and the **schema guard** (`worker/schema-guard.ts`), which answers 503 with the
command to run while the database is behind the migration the code was built against. It caches a
passing result per isolate and re-checks a failing one on every request.

The client keeps the last `/api/me` answer in localStorage (`src/lib/me-cache.ts`) and boots from
it, so the app opens with no network; `/api/me` then confirms or corrects it. It is dropped on
sign-out and whenever the server says the browser is not signed in.

## Sync

One request, both directions: `POST /api/sync { since, changes }`.

**Revisions.** `household_seq.rev` is one counter for the household. Every accepted write takes the
next value in the same batch as the row, so a rev never exists without its row. A device's cursor
is the highest rev it has been given; a pull is "everything above my cursor".

**Push.** Whole rows, applied one at a time, last-write-wins on `updated_at`:

- The stored `updated_at` of every pushed row is read up front, ninety ids to a query, and accepted
  rows are written fifty to a transaction, each with a rev of its own in the order sent. A push of
  500 rows is about fifteen database calls. If a group breaks a constraint it is rolled back and
  written row by row, so only the offending row is refused.
- `household_id` and `updated_by` are set by the server; a member may write only their own member
  row, and not its role, email or deletion.
- A row that fails validation or a database constraint is **refused on its own** and listed in
  `rejected`; the rest of the push is applied. The client parks a refused entry in the outbox
  (`OutboxEntry.rejected`), stops sending it, and shows it — the pill, and Settings → If something's
  wrong, where it can be sent again.
- An older `updated_at` than the stored row loses, and the stored row comes back in `conflicts`. A
  client clock more than five minutes ahead is not believed. The write itself is conditional on
  `updated_at`, so two pushes of one row cannot store the older.
- Server jobs that rewrite a row — the nightly rate reconcile, a base change — move `updated_at` on
  by one millisecond, not to now (`SERVER_EDIT` in `worker/db.ts`): enough to beat a replay of the
  row they read, never enough to beat an edit a person made since.
- A transaction priced in a base the household has left is re-priced on arrival (`priceInBase` in
  `worker/sync.ts`), by the same rules as the base change.

**Pull.** The head rev is read once, then each of the seven tables is read up to it, capped at 2000
rows per table. A capped table lowers the cursor to where it stopped and sets `more`, and the client
loops. Bounding by the head is what stops a push that commits between two table reads from moving a
cursor past a row it never delivered.

**On the device** (`src/db/sync-client.ts`, decisions in `src/db/sync-plan.ts`). A response is
applied in one IndexedDB transaction with the cursor. Incoming rows are skipped where the device
has a newer unsent edit, which is still in the outbox and settles on the next round. "Re-sync from
scratch" waits for the request in the air before clearing the mirror. The base currency follows
the server: the rate pull reports the base its rates are in, and the app switches when it changes.

Exchange rates are not in this stream. `GET /api/fx?since=` returns rates by date plus `total`,
the number of rates stored. The device asks from a week behind the newest it holds, which picks up
the days the nightly run re-fetches. It replaces its whole copy in two cases: the base of the rates
has changed, or its row count differs from `total` — which is how rates stored later for earlier
dates (a backfill) reach a phone that pulling by date would never show them to.

The loop is tested in `tests/unit/sync-client.test.ts`: the real client and Dexie on an in-memory
IndexedDB, with only the network replaced.

## Exchange rates

`worker/fx/` fetches from the National Bank of Ukraine (`nbu.ts`) and the European Central Bank
(`ecb.ts`), choosing a source per base currency and cross-rating through a pivot where the source
does not quote the pair directly (`resolve.ts`). A source does not list its own pivot, so the
pivot counts as 1 on either side of a pair. The nightly run stores the day's rates, then
`reconcileEstimatedRates` re-prices rows saved without one. A rate a person typed (`fx_source =
'manual'`) is never touched. `POST /api/fx/backfill { from, to }` fills a range on demand.

Changing the base currency (`POST /api/household/base`, `worker/reprice.ts`) converts the rate
table, then every transaction and same-currency budget, in bounded steps the client repeats until
`remaining` is zero. It snapshots to R2 first, under its own key each time. `PUT
/api/household/currencies` sets the enabled list, and the base only while nothing is recorded.

## Files, backups and updates

- **Receipts** (`worker/receipts.ts`): `POST /api/receipts` stores the raw bytes in R2 under a
  server-made key and infers the type from the bytes, not from the request; `GET` serves it with
  `nosniff`.
- **Nightly snapshot** (`worker/backup.ts`): the whole installation as JSON (`schema: 2`) in R2,
  30 daily and 12 monthly kept. `npm run db:restore` turns one back into SQL
  (`scripts/restore-sql.mjs`): sessions cleared, every row re-stamped with a fresh rev.
- **Pre-deploy dump** (`scripts/db-backup.mjs`): a full `.sql` export before each migration, on disk
  and in R2, newest 30 kept. `db:restore` wraps it so it replaces the existing tables. With
  `--persist-to=<dir>` it restores into a throwaway local database, to rehearse one.
- **Update check** (`worker/update-check.ts`): the nightly run asks GitHub for the latest release
  of `UPSTREAM_REPO` unless `UPDATE_CHECK` is `off`; `GET /api/version` reports what it found to
  Settings. Nothing is sent.

## Reading the ledger on the device

Every screen wants the transactions and most want all of them, since a balance is a sum over the
lot. `src/db/ledger.ts` holds one live subscription to the table — alive rows, newest first — and
the hooks in `src/db/queries.ts` filter it in memory, so a change costs one read however many hooks
are on screen. Measured in Chrome on a laptop: one read is 6 ms at 1,200 rows and about 200 ms at
35,000, while filtering the rows in memory is under 4 ms. Narrow questions (one account's statement,
whether an account is in use) ask an index instead.

## Ways into a new entry

`EntrySheet.tsx` holds the form's state and its two saves; the rate (`useEntryRate`), the hardware
keyboard (`useAmountKeyboard`), the amount block, the kind switch, a transfer's destination and
"make recurring" are files beside it. The report charts are one per file in
`src/features/reports/charts/`.

All of them end in the same `EntrySheet`, opened by the Shell (`src/app/Shell.tsx`) with an optional
starting kind:

| Entry point | Where | Notes |
| --- | --- | --- |
| Tap **+** | every screen | Opens a new entry. |
| Hold **+** / right-click **+** | every screen | `AddMenu` (`src/app/AddMenu.tsx`): Repeat last (named, with its amount), Expense, Income, Transfer. Holding used to repeat at once; it moved into the menu so it says what it will record. |
| `E` / `I` / `T` / `N` | desktop keyboard | Keyed on `event.code`, so they work on a Cyrillic layout. |
| `/?add=expense\|income\|transfer` | any link | Read once at launch into the sheet's initial state, then removed with `replace`. |
| App-icon shortcuts | Android, desktop Chrome/Edge | `shortcuts` in `public/manifest.webmanifest`, pointing at the links above. iOS does not show manifest shortcuts for home-screen web apps, hence the menu on **+**. |
| Repeat tile, quick tiles | Home | Post without opening the sheet. |

Saves, quick tiles, repeats, hold-to-delete and swipe actions call `haptic()` (`src/lib/haptics.ts`):
`navigator.vibrate` on Android, a silent no-op on iPhone, which has no Vibration API.

## Reminders

A count of the member's due recurring payments on the app icon, and one notification a morning.
Plan and decisions: [`docs/plans/push-reminders.md`](docs/plans/push-reminders.md).

**On the phone.** Settings → Reminders sets a per-device preference (`DevicePrefs.reminders`) after
the browser grants notification permission. iOS needs that permission before a badge shows, and
only offers it to the home-screen app. While reminders are on, the Shell:

- sets the badge from `useDueRecurring()` whenever the count changes;
- re-registers the phone for push on every start (`subscribePush`, `src/lib/notifications.ts`).
  That is idempotent, and re-subscribes if the server key changed.

**The push path.** `worker/push.ts` encrypts each message to the phone (RFC 8291, `aes128gcm`) and
signs the request (RFC 8292 VAPID), all on WebCrypto. The Node `web-push` library doesn't run on
Workers. The encryption is pinned to RFC 8291's published test vector. The message carries its own
title, body, badge count and URL, so `public/push-sw.js` never fetches. A phone woken in the
background may have no Access session. The handler shows the notification (iOS requires one per
push), sets the badge, and opens `/recurring` on tap.

**The daily run.** The hourly cron calls `runReminders` (`worker/reminders.ts`). It does nothing
before 08:00 `Europe/Kyiv`. After that, it sends one message per phone that has not had today's
reminder, but only if the owner has payments due. The due rule is the same as the client's:
`active`, `next_on <= today`, `created_by` (falling back to `updated_by`). `last_sent_at` is stamped
only by this job, so a "Send a test" never suppresses the morning reminder. Hourly rather than one
fixed UTC time keeps 08:00 through the clock change and recovers from a missed run.

**Surface and storage:**

| | |
| --- | --- |
| `GET /api/push/key` | The public key, or `null` when push isn't configured. |
| `POST /api/push/subscribe` | Stores the caller's phone. Endpoints are accepted only on Apple, Google, Mozilla and Microsoft push hosts, so the Worker can't be pointed at an arbitrary URL. |
| `DELETE /api/push/subscribe` | Removes the caller's own phone only. |
| `POST /api/push/test` | Sends to the caller's phones now. |
| `push_subscriptions` (migration 0016) | Device state: not synced, not exported, not backed up; a restore clears it. A 404/410 from the push service deletes the row. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Worker secrets, created by `npm run push:keys`. All optional: without them the badge still works and push is skipped. |

Endpoints are capability URLs, so they never appear in responses or logs; a test asserts the push
module has no `console` call.

## Invariants

- **Money is integer minor units, always.** All arithmetic in `shared/money.ts`. See ADR 0003.
- **Amounts are magnitudes; direction comes from `kind`.** Transfers contribute zero to income
  and expense by construction.
- **Historical figures use each transaction's own snapshotted rate**, never today's.
- **Balances are derived, never stored.** A stored balance is a second source of truth.
- **Category and account names are shared data, not translated strings.** Both members read the
  interface in their own language but see one ledger.
- **A budget limit keeps the currency it was set in.** It is converted to the base at today's rate
  when read (`ToBase` in `src/lib/budget-engine.ts`); a limit with no rate is left out rather than
  read as base. A base change converts only limits in the old
  base (`worker/reprice.ts`).
- **A budget is a monthly limit per category, nothing more.** `src/lib/budget-engine.ts` answers
  three questions — which limit applies (`budgetFor`), what it is worth in base (`limitInBase`),
  and what this month's limits add up to (`monthlyTotal`, one limit per category through
  `budgetFor`, so a one-month limit replaces the standing one instead of adding to it). No
  carry-over, no pace. Spending against it is shown only in Reports; the Budgets page is the list
  of limits with that total above it. The total and each limit also read in every other household
  currency (`enabledCurrencies`, via `useConvertAtLatest` in `src/db/useRates.ts`), and the budget
  form offers the same currencies, showing the limit converted into the others as it is typed —
  household-wide rather than the per-device second currency, so both partners see the same. In
  Reports a limit in another currency is read in that currency ("€763 of €650"). One with no rate
  is left out of the total and counted, so the page can say the total is incomplete.
- **No dynamic code evaluation.** `no-eval` / `no-new-func` are errors; a test asserts the
  keypad's evaluator module contains neither.

## Decisions

- [0001 — Cloudflare Access for auth](docs/decisions/0001-cloudflare-access-for-auth.md)
- [0002 — Local-first full replication](docs/decisions/0002-local-first-full-replication.md)
- [0003 — Money representation](docs/decisions/0003-money-representation.md)
- [0004 — Forward-only migrations](docs/decisions/0004-forward-only-migrations.md)
- [0005 — Design tokens](docs/decisions/0005-design-tokens.md)
- [0006 — shadcn/ui](docs/decisions/0006-shadcn-ui.md)
- [0007 — The amount input shows the typing](docs/decisions/0007-amount-input-shows-the-typing.md)
- [0008 — Passkeys first, Access optional](docs/decisions/0008-passkeys-first.md)

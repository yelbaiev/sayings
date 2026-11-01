# Architecture

One Cloudflare Worker serves both the SPA and the API. The client mirrors the entire dataset
locally and computes everything, including reports, on-device. The Worker syncs, fetches FX
rates, stores files, backs up and sends due-payment reminders — it never computes a report.

```
                    Cloudflare Access (Zero Trust)
                              │  two allowed emails
                              ▼
┌──────────────────────────────────────────────────────────┐
│  Worker  (worker/index.ts)                               │
│    /api/*  → auth.ts → sync / fx / backup / push         │
│    else    → ASSETS (the SPA + service worker)           │
│    cron 00:30 UTC → FX → reconcile → R2 snapshot         │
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
| `worker/` | Access verification, sync, FX, backup, Web Push. No business logic beyond persistence. |
| `shared/` | Imported by both sides: zod schema, money, currency, CSV import. |
| `src/db/` | Local mirror, outbox, sync client, read queries. The only place that writes. |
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

## Ways into a new entry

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

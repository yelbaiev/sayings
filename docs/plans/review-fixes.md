# Review fixes (ships as 1.6.7)

Source: the full app check and architecture review of 2026-11-28. Work in groups, run `npm run verify`
after each, commit per group, bump and push once at the end.

## Group 1 — boot and API client
- [x] Offline cold start: cache the `/api/me` profile, boot from it, refresh in the background
- [x] `apiFetch`: a non-JSON *error* is an error, not an expired session; Worker `onError` answers JSON
- [x] The base currency follows the server during a long-lived session

## Group 2 — sync
- [x] A row the server rejects no longer blocks the outbox: rejected per row, parked on the device, shown
- [x] Import: identical rows in one file get distinct hashes
- [x] Sync errors and overwritten edits are shown in the sync pill
- [x] Pull is bounded by the head rev read first, so the cursor cannot skip a concurrent write
- [x] Server jobs (reprice, reconcile) keep `updated_at`; client `updated_at` clamped; upsert is conditional
- [x] Rows pushed in an old base after a base change are re-priced on arrival
- [x] "Re-sync from scratch" waits for the in-flight request
- [x] A pull does not overwrite a row with a newer unpushed local edit
- [x] Outbox lookup by `rowId` (indexed) instead of a scan

## Group 3 — entry
- [x] Editing a row on an archived account keeps its account
- [x] Save has an in-flight guard; split-replace and recurring post are atomic
- [x] One `buildTransaction()` for the row literal

## Group 4 — security
- [x] `/api/version` behind the auth wall
- [x] `safeReturnPath` rejects control characters
- [x] Nightly purge of expired challenges, sessions, invites
- [x] "Sign out everywhere" for the signed-in member
- [x] Body size limits on `/api/sync`, `/api/receipts`, auth bodies validated
- [x] `PUT /household/currencies` refuses a base change once there is data
- [x] Base-change backup is not overwritten by a later one the same day
- [x] `npm audit fix`

## Group 5 — deploy and recovery
- [x] `db:restore` of a `.sql` dump works against an existing database, and is tested
- [x] Deploy builds and checks before it migrates
- [x] Schema guard caches only a passing result
- [x] Push hook installed by `npm install`; handles paths with spaces
- [x] Pre-deploy dumps pruned
- [x] `check-bundle` checks the version precisely

## Group 6 — docs
- [x] Auth docs describe passkey-first; ADR for passkeys; recovery SQL fixed
- [x] ARCHITECTURE.md covers sessions, update check, schema guard, FX, receipts, the cursor protocol
- [x] Smaller false claims (CI, `/design`, lint rule, Settings labels, user-guide index)

## Follow-ups (1.6.8 and 1.6.9)
- [x] Backfilled exchange rates reach phones; a week's lookback for revised rates (1.6.8)
- [x] A source's own pivot currency gets a rate (1.6.8)
- [x] Tests: the device sync loop, both rate sources, the passkey ceremonies
- [x] First-claim race closed in the insert
- [x] SQL rollback rehearsed through real `wrangler`; `--persist-to` for rehearsals
- [x] A large push is ~15 database calls, not ~1000
- [x] Whole-ledger reads measured; one shared read instead of one per hook
- [x] `EntrySheet.tsx` and `charts.tsx` split

## Security review of 1.6.9 (ships as 1.7.0)
- [x] Member and first passkey written in one transaction, with the claim or invite gate
- [x] Access path decides the owner in the insert
- [x] "Unclaimed" means an empty members table, not "no active member"
- [x] Challenge read and deleted in one statement
- [x] Unknown passkey answered like a failed check
- [ ] Not changed: during a large push a member's own `role`/`deleted`/`email` are read when the row is
      queued and written up to 49 rows later. Nothing changes those fields server-side today.

## Still open
- Nothing has been checked on a real phone.

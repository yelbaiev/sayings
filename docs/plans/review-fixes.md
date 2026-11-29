# Review fixes (ships as 1.6.7)

Source: the full app check and architecture review of 2026-11-28. Work in groups, run `npm run verify`
after each, commit per group, bump and push once at the end.

## Group 1 — boot and API client
- [ ] Offline cold start: cache the `/api/me` profile, boot from it, refresh in the background
- [ ] `apiFetch`: a non-JSON *error* is an error, not an expired session; Worker `onError` answers JSON
- [ ] The base currency follows the server during a long-lived session

## Group 2 — sync
- [ ] A row the server rejects no longer blocks the outbox: rejected per row, parked on the device, shown
- [ ] Import: identical rows in one file get distinct hashes
- [ ] Sync errors and overwritten edits are shown in the sync pill
- [ ] Pull is bounded by the head rev read first, so the cursor cannot skip a concurrent write
- [ ] Server jobs (reprice, reconcile) keep `updated_at`; client `updated_at` clamped; upsert is conditional
- [ ] Rows pushed in an old base after a base change are re-priced on arrival
- [ ] "Re-sync from scratch" waits for the in-flight request
- [ ] A pull does not overwrite a row with a newer unpushed local edit
- [ ] Outbox lookup by `rowId` (indexed) instead of a scan

## Group 3 — entry
- [ ] Editing a row on an archived account keeps its account
- [ ] Save has an in-flight guard; split-replace and recurring post are atomic
- [ ] One `buildTransaction()` for the row literal

## Group 4 — security
- [ ] `/api/version` behind the auth wall
- [ ] `safeReturnPath` rejects control characters
- [ ] Nightly purge of expired challenges, sessions, invites
- [ ] "Sign out everywhere" for the signed-in member
- [ ] Body size limits on `/api/sync`, `/api/receipts`, auth bodies validated
- [ ] `PUT /household/currencies` refuses a base change once there is data
- [ ] Base-change backup is not overwritten by a later one the same day
- [ ] `npm audit fix`

## Group 5 — deploy and recovery
- [ ] `db:restore` of a `.sql` dump works against an existing database, and is tested
- [ ] Deploy builds and checks before it migrates
- [ ] Schema guard caches only a passing result
- [ ] Push hook installed by `npm install`; handles paths with spaces
- [ ] Pre-deploy dumps pruned
- [ ] `check-bundle` checks the version precisely

## Group 6 — docs
- [ ] Auth docs describe passkey-first; ADR for passkeys; recovery SQL fixed
- [ ] ARCHITECTURE.md covers sessions, update check, schema guard, FX, receipts, the cursor protocol
- [ ] Smaller false claims (CI, `/design`, lint rule, Settings labels, user-guide index)

## Not in this release
- Splitting `EntrySheet.tsx` / `charts.tsx`, and replacing whole-ledger reads with indexed queries:
  measured first, then done on their own.

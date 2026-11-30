import type { SyncRequest, SyncResponse, SyncedTable } from "@shared/schema";
import { ReauthFailedError, ReauthRequiredError, apiFetch } from "~/lib/api";
import { clearRateCache } from "~/lib/fx";
import {
  LOCAL_SYNCED_TABLES,
  db,
  fxKey,
  getSyncState,
  resetLocalMirror,
  type OutboxEntry,
} from "./dexie";
import { settleOutbox, withoutUnsentEdits } from "./sync-plan";

/**
 * Background sync loop.
 *
 * Push and pull happen in a single request. The client sends whatever is in the outbox plus
 * its cursor; the server applies the writes and returns everything above that cursor,
 * including the client's own rows with their server-assigned revs.
 *
 * Nothing in the UI ever awaits this. A failed sync is not an error the user has to deal
 * with — it retries, and the sync pill says what is going on. That includes the three things that
 * do need a person: sync that keeps failing, an entry the server refused, and an edit that lost to
 * a newer one from the other phone. They are counted here and shown there.
 */

export type SyncStatus = "idle" | "syncing" | "offline" | "reauth";

export interface SyncSnapshot {
  status: SyncStatus;
  /** Entries waiting to be sent. Does not include refused ones — those are not waiting. */
  pending: number;
  /** Entries the server refused. Kept on this device, shown, and sent again only when asked. */
  rejected: number;
  /** Failed attempts in a row. One is a tunnel; several is something to say out loud. */
  failures: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  /** Rows the server overwrote because a newer edit won. Surfaced, never hidden. */
  healedConflicts: number;
  /** The household's base currency as the server last reported it, or null until a rate pull says. */
  serverBase: string | null;
}

type Listener = (snapshot: SyncSnapshot) => void;

const listeners = new Set<Listener>();
let snapshot: SyncSnapshot = {
  status: "idle",
  pending: 0,
  rejected: 0,
  failures: 0,
  lastSyncedAt: null,
  lastError: null,
  healedConflicts: 0,
  serverBase: null,
};

let inFlight: Promise<void> | null = null;
let queuedAgain = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** Set while the mirror is being rebuilt, so no request can start against a half-cleared one. */
let paused = false;
let backoffMs = 1000;

const MAX_BACKOFF_MS = 60_000;
const PUSH_BATCH = 500;

export function subscribeToSync(listener: Listener): () => void {
  listeners.add(listener);
  listener(snapshot);
  return () => listeners.delete(listener);
}

function emit(patch: Partial<SyncSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener(snapshot);
}

/**
 * Requests a sync, coalescing concurrent callers.
 *
 * Every mutation calls this. Without coalescing, adding five transactions in a row would fire
 * five overlapping requests; instead the first runs and the rest collapse into one follow-up.
 */
export function requestSync(): Promise<void> {
  if (paused) return Promise.resolve();
  if (inFlight) {
    queuedAgain = true;
    return inFlight;
  }

  inFlight = runSync()
    .catch(() => {
      /* runSync records its own failures in the snapshot */
    })
    .finally(() => {
      inFlight = null;
      if (queuedAgain) {
        queuedAgain = false;
        void requestSync();
      }
    });

  return inFlight;
}

/** Sendable and refused entries, counted apart. The outbox is small, so one pass is fine. */
async function outboxCounts(): Promise<{ pending: number; rejected: number }> {
  let pending = 0;
  let rejected = 0;
  await db.outbox.each((entry) => {
    if (entry.rejected) rejected += 1;
    else pending += 1;
  });
  return { pending, rejected };
}

async function runSync(): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    emit({ status: "offline", ...(await outboxCounts()) });
    return;
  }

  emit({ status: "syncing" });

  try {
    // Loop while the server reports more, so a first sync of five years of history completes
    // in bounded chunks rather than one enormous response.
    for (;;) {
      const state = await getSyncState();
      const outbox = await db.outbox
        .orderBy("seq")
        // A refused entry is not resent: it would be refused again, ahead of everything behind it.
        .filter((entry) => !entry.rejected)
        .limit(PUSH_BATCH)
        .toArray();

      const request: SyncRequest = {
        since: state.cursor,
        changes: outbox.map((entry) => ({ table: entry.table, row: entry.row })),
      };

      const response = await apiFetch<SyncResponse>("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });

      await applyServerChanges(response, outbox);

      const counts = await outboxCounts();
      emit({
        status: "idle",
        ...counts,
        failures: 0,
        lastSyncedAt: Date.now(),
        lastError: null,
        healedConflicts: snapshot.healedConflicts + response.conflicts.length,
      });

      backoffMs = 1000;
      if (!response.more && counts.pending === 0) break;
      if (!response.more && outbox.length === 0) break;
    }

    await pullFxRates();
  } catch (error) {
    if (error instanceof ReauthRequiredError || error instanceof ReauthFailedError) {
      /*
       * Either a full page navigation is already under way, or one was tried in this tab and did
       * not help. Retrying into that wall every minute achieves nothing and hides the reason; the
       * pill says "Sign in again" and the next page load, or the next tap on it, tries afresh.
       */
      emit({ status: "reauth", lastError: error.message, ...(await outboxCounts()) });
      return;
    }

    const message = error instanceof Error ? error.message : "Sync failed";
    emit({
      status: navigator.onLine ? "idle" : "offline",
      ...(await outboxCounts()),
      failures: snapshot.failures + 1,
      lastError: message,
    });
    scheduleRetry();
    throw error;
  }
}

/**
 * Applies a server response: incoming rows overwrite local ones, conflicts overwrite local
 * ones too (the server's version won), and the pushed outbox entries are settled — cleared, or
 * parked if the server refused them.
 *
 * All in one IndexedDB transaction, so a crash mid-apply cannot leave the cursor ahead of the
 * data it claims to cover — which would silently skip rows forever.
 */
async function applyServerChanges(response: SyncResponse, sent: OutboxEntry[]): Promise<void> {
  const tables = LOCAL_SYNCED_TABLES.map((t) => db[t]);
  const sentSeqs = sent.map((entry) => entry.seq!).filter((seq) => seq !== undefined);
  const { done, parked } = settleOutbox(sentSeqs, response.rejected);

  await db.transaction("rw", [...tables, db.outbox, db.syncState], async () => {
    // Read inside the transaction: an edit saved while the request was in the air is here by now.
    const sentSet = new Set(sentSeqs);
    const unsent = new Set<string>();
    await db.outbox.each((entry) => {
      if (entry.seq !== undefined && !sentSet.has(entry.seq) && !entry.rejected) {
        unsent.add(entry.rowId);
      }
    });

    const grouped = new Map<SyncedTable, Record<string, unknown>[]>();
    for (const { table, row } of withoutUnsentEdits(
      [...response.changes, ...response.conflicts],
      unsent,
    )) {
      const list = grouped.get(table) ?? [];
      list.push(row);
      grouped.set(table, list);
    }

    for (const [table, rows] of grouped) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- one generic bulk write
      await (db[table] as any).bulkPut(rows);
    }

    // Clear only what was actually sent. Entries queued while the request was in flight stay
    // put, so a write made mid-sync is not silently dropped.
    if (done.length) await db.outbox.bulkDelete(done);
    for (const { seq, error } of parked) await db.outbox.update(seq, { rejected: error });

    await db.syncState.put({
      id: "state",
      cursor: response.rev,
      lastSyncedAt: Date.now(),
      lastError: null,
    });
  });
}

/**
 * Rebuilds this device's copy from the server. The "Re-sync from scratch" button.
 *
 * Waits for the request in the air before clearing anything. It used to clear straight away: the
 * response to a request sent with the old cursor then landed on the empty mirror and wrote that
 * cursor back, so the rebuild pulled only what was newer — a handful of rows, reports computed from
 * them, and a pill that said all was well. Most likely exactly when the button gets pressed, because
 * sync looks stuck. Nothing can start while this runs.
 */
export async function resyncFromScratch(): Promise<void> {
  paused = true;
  try {
    while (inFlight) await inFlight;
    await resetLocalMirror();
  } finally {
    paused = false;
  }
  queuedAgain = false;
  return requestSync();
}

/** The entries the server refused, with why. For the repair section in Settings. */
export async function listRejected(): Promise<OutboxEntry[]> {
  return db.outbox.filter((entry) => !!entry.rejected).toArray();
}

/**
 * Puts refused entries back in the queue, at the end.
 *
 * At the end, so that if they are refused again they are refused behind everything else. Worth
 * offering because the usual cause is a version mismatch — a phone still running a cached build
 * against a newer server, or the reverse — and that goes away on its own.
 */
export async function retryRejected(): Promise<void> {
  await db.transaction("rw", db.outbox, async () => {
    const refused = await db.outbox.filter((entry) => !!entry.rejected).toArray();
    for (const entry of refused) {
      if (entry.seq !== undefined) await db.outbox.delete(entry.seq);
      await db.outbox.add({
        table: entry.table,
        rowId: entry.rowId,
        row: entry.row,
        queuedAt: Date.now(),
      });
    }
  });
  emit(await outboxCounts());
  return requestSync();
}

/**
 * How many days behind its newest rate a routine pull starts.
 *
 * The server re-fetches the last few days every night, because a source can publish late or revise.
 * Starting exactly at the newest date held would never see those corrections.
 */
const RATE_LOOKBACK_DAYS = 7;

/** The server total a full refetch was last made for, so a mismatch that will not clear cannot loop. */
let refetchedForTotal: number | null = null;

function daysBefore(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

/**
 * Mirrors FX rates.
 *
 * A separate pull from the household revision stream because rates are public reference data
 * with no owner and no conflicts — dating them is a simpler and cheaper cursor than a rev.
 * Fetches from just behind the newest rate already held, so the usual case transfers a week.
 *
 * `everything` replaces the mirror outright. Two things ask for it: a base change, and a mirror
 * whose row count differs from the server's.
 */
async function pullFxRates(everything = false): Promise<void> {
  const newest = everything ? undefined : await db.fxRates.orderBy("on_date").last();
  const since = newest ? daysBefore(newest.on_date, RATE_LOOKBACK_DAYS) : "1970-01-01";

  const { rates, total } = await apiFetch<{
    rates: { on_date: string; quote: string; rate: number; base?: string }[];
    /** Rates the server holds in all. Absent from a server older than 1.6.8. */
    total?: number;
  }>(`/api/fx?since=${since}`);

  /*
   * A base change invalidates the whole mirror, not just the days since.
   *
   * The pull is deliberately forward-only, which is what makes the usual case a few days of
   * transfer. That same property means a base change would leave every historical rate expressed in
   * the old currency, unreachable and wrong, with reports quietly mixing two bases. Noticing the
   * mismatch and starting over is cheap: a few thousand small rows.
   */
  const incomingBase = rates[0]?.base;
  // Told to the app, which read the base once at boot: after a change made on the other phone, a
  // session left open here would otherwise keep pricing new entries in the old currency.
  if (incomingBase && incomingBase !== snapshot.serverBase) emit({ serverBase: incomingBase });
  if (incomingBase && newest?.base && newest.base !== incomingBase) return pullFxRates(true);

  const rows = rates.map((rate) => ({
    key: fxKey(rate.on_date, rate.quote),
    on_date: rate.on_date,
    quote: rate.quote,
    rate: rate.rate,
    ...(rate.base ? { base: rate.base } : {}),
  }));

  if (everything) {
    // One transaction, so a reader never sees the mirror empty between the clear and the fill.
    await db.transaction("rw", db.fxRates, async () => {
      await db.fxRates.clear();
      await db.fxRates.bulkPut(rows);
    });
  } else if (rows.length > 0) {
    await db.fxRates.bulkPut(rows);
  }

  // The lookup cache is now stale.
  if (everything || rows.length > 0) clearRateCache();

  /*
   * Rates stored for dates *behind* the newest one held: a backfill run before importing old
   * history, or a day the source missed and the server repaired later. Forward-only pulling never
   * reaches them, so the phone went on pricing those dates from the nearest earlier rate — or, with
   * none, at 1 and flagged as an estimate — while the server had the real figure. The count says
   * they exist; fetching the lot is a few hundred kilobytes, once.
   */
  if (everything || total === undefined || total === refetchedForTotal) return;
  if ((await db.fxRates.count()) === total) return;
  refetchedForTotal = total;
  return pullFxRates(true);
}

function scheduleRetry(): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void requestSync();
  }, backoffMs);
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
}

let started = false;

/**
 * Starts the loop: sync on load, when the network returns, when the tab becomes visible, and
 * on a slow poll so the other device's changes turn up without a refresh.
 */
export function startSync(pollMs = 20_000): () => void {
  if (started) return () => {};
  started = true;

  const onOnline = () => {
    backoffMs = 1000;
    void requestSync();
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") void requestSync();
  };

  window.addEventListener("online", onOnline);
  window.addEventListener("offline", () => emit({ status: "offline" }));
  document.addEventListener("visibilitychange", onVisible);
  const interval = setInterval(() => void requestSync(), pollMs);

  void requestSync();

  return () => {
    started = false;
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisible);
    clearInterval(interval);
  };
}

export function acknowledgeConflicts(): void {
  emit({ healedConflicts: 0 });
}

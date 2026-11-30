import type { Transaction } from "@shared/schema";
import { liveQuery, type Subscription } from "dexie";
import { useSyncExternalStore } from "react";
import { db } from "./dexie";

/**
 * The whole ledger, read once and shared.
 *
 * Every screen wants the transactions, most want all of them — a balance is a sum over the lot —
 * and each hook used to read the table for itself: Home three times over, the entry sheet again on
 * top of whatever was behind it. Measured in Chrome on a laptop, one read costs 6 ms at 1,200 rows
 * and about 200 ms at 35,000; three at once, 460 ms; and a phone is several times slower. Nearly
 * all of it is IndexedDB handing the rows over. Filtering and sorting them once they are in memory
 * is under 4 ms even at 35,000.
 *
 * So there is one subscription here, whoever is asking, and the hooks in queries.ts filter its
 * result in memory. A change to the table costs one read instead of one per hook on screen.
 *
 * Index-backed queries were the other candidate and are the wrong tool for most of this: the
 * balances, the reports and the history list need rows from every date. Where a question really is
 * narrow — one account's statement, whether an account is in use — queries.ts asks an index.
 */

const EMPTY: readonly Transaction[] = Object.freeze([]);

/** How long the subscription outlives its last listener, so moving between screens does not re-read. */
const LINGER_MS = 30_000;

let rows: readonly Transaction[] = EMPTY;
let subscription: Subscription | null = null;
let lingering: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function start(): void {
  subscription = liveQuery(async () => {
    const all = await db.transactions.toArray();
    // Soft-deleted rows stay in the table so their removal reaches the other phone, and are never
    // shown. Newest first, which is the order every list in the app wants.
    return all
      .filter((tx) => tx.deleted === 0)
      .sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || b.updated_at - a.updated_at);
  }).subscribe({
    next(next) {
      // Frozen, because it is shared: one caller sorting it in place would reorder every screen.
      rows = Object.freeze(next);
      for (const listener of listeners) listener();
    },
    error() {
      // No database to read (a test, a browser refusing storage). The app shows an empty ledger,
      // as it did when each hook failed on its own.
    },
  });
}

/** Exported for the hook below and for tests; components use `useLedger`. */
export function subscribeToLedger(listener: () => void): () => void {
  listeners.add(listener);
  if (lingering) {
    clearTimeout(lingering);
    lingering = null;
  }
  if (!subscription) start();

  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || lingering) return;
    lingering = setTimeout(() => {
      lingering = null;
      if (listeners.size > 0) return;
      subscription?.unsubscribe();
      subscription = null;
      // Dropped rather than kept: a stale ledger shown on return, even for a moment, is a wrong
      // balance on screen.
      rows = EMPTY;
    }, LINGER_MS);
  };
}

export const readLedger = (): readonly Transaction[] => rows;

/** Every alive transaction, newest first. The same array for every caller until the table changes. */
export function useLedger(): readonly Transaction[] {
  return useSyncExternalStore(subscribeToLedger, readLedger, readLedger);
}

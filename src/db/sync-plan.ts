import type { SyncResponse } from "@shared/schema";

/**
 * The decisions the sync client makes about a server response, as pure functions.
 *
 * Kept apart from sync-client.ts so they can be tested without IndexedDB: these are the two places
 * where a wrong answer loses someone's entry, and neither needs a database to get wrong.
 */

/**
 * Which sent entries are finished and which the server refused.
 *
 * A refused entry is *parked*, not deleted and not resent. Deleting it would drop the entry with no
 * trace; resending it is what used to stop a device syncing for good, because the outbox is sent
 * from the head and the same row failed every time.
 */
export function settleOutbox(
  sentSeqs: readonly number[],
  rejected: SyncResponse["rejected"],
): { done: number[]; parked: { seq: number; error: string }[] } {
  const errors = new Map<number, string>();
  for (const entry of rejected ?? []) {
    const seq = sentSeqs[entry.index];
    if (seq !== undefined) errors.set(seq, entry.error);
  }

  const done: number[] = [];
  const parked: { seq: number; error: string }[] = [];
  for (const seq of sentSeqs) {
    const error = errors.get(seq);
    if (error === undefined) done.push(seq);
    else parked.push({ seq, error });
  }
  return { done, parked };
}

/**
 * Incoming rows, minus any this device has a newer unsent edit for.
 *
 * A response describes the server as it was when the request arrived. An edit saved while that
 * request was in the air, or one further down the outbox than this batch reached, is newer than
 * anything in it — and writing the server's copy over it reverted the edit on screen, and brought a
 * just-deleted row back, until the next round put it right. If the connection dropped in between,
 * it stayed wrong. The edit is still in the outbox, so skipping the row loses nothing: the server
 * answers that push with the outcome, whichever side wins.
 */
export function withoutUnsentEdits<T extends { row: Record<string, unknown> }>(
  incoming: readonly T[],
  unsentRowIds: ReadonlySet<string>,
): T[] {
  if (unsentRowIds.size === 0) return [...incoming];
  return incoming.filter(({ row }) => !unsentRowIds.has(String(row.id)));
}

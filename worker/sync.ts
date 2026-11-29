import {
  HOUSEHOLD_ID,
  SYNCED_TABLES,
  syncRequestSchema,
  tableSchemas,
  type SyncResponse,
  type SyncedTable,
} from "@shared/schema";
import type { Currency } from "@shared/currency";
import { convertMinor } from "@shared/money";
import {
  bumpRevStatement,
  changesSince,
  changesThrough,
  currentRev,
  existingUpdatedAt,
  householdCurrencies,
  readRow,
  upsertStatement,
  type MemberRecord,
} from "./db";
import { rateFor } from "./reprice";

/**
 * Bidirectional sync in one round trip.
 *
 *   push: whole-row upserts, resolved last-write-wins on `updated_at`
 *   pull: every row with rev > the client's cursor
 *
 * Whole-row upserts (rather than field deltas) make a replayed batch a no-op, which is what
 * lets the client retry freely after a dropped mobile connection without a dedupe table.
 */

/** Per-table pull cap. Keeps a first sync of five years of history to a bounded response;
 *  the client loops while `more` is true. */
const PULL_LIMIT = 2000;

/**
 * How far ahead of the server a client's `updated_at` may be before it is not believed.
 *
 * Last-write-wins trusts this number. A phone whose clock is a day ahead would otherwise write rows
 * nobody else could edit until real time caught up — every later change "healed" away without a
 * word. Past the allowance the row is stamped with the server's time instead. Five minutes covers
 * ordinary drift; phones set their clocks from the network.
 */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export async function handleSync(
  db: D1Database,
  member: MemberRecord,
  body: unknown,
  /** Overridable so a test can exercise truncation with a handful of rows. */
  pullLimit = PULL_LIMIT,
): Promise<SyncResponse> {
  const parsed = syncRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new SyncError(`Malformed sync request: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  const { since, changes } = parsed.data;

  const conflicts: SyncResponse["conflicts"] = [];
  const rejected: NonNullable<SyncResponse["rejected"]> = [];
  const now = Date.now();
  /** Read once, and only if a pushed transaction needs it. */
  let base: string | undefined;

  for (const [index, change] of changes.entries()) {
    const schema = tableSchemas[change.table];

    // The client may not write to another household, nor forge authorship. Both are set
    // server-side from the verified identity rather than trusted from the payload.
    const candidate: Record<string, unknown> = {
      ...change.row,
      household_id: HOUSEHOLD_ID,
      updated_by: member.id,
    };

    /*
     * Members: your own row only, and only the parts that are yours to change.
     *
     * The app only ever writes the caller's own name, language and default account. The server used
     * to accept any member row as sent, so one member could push `role: "owner"` for themselves —
     * and create invites — or `deleted: 1` for the owner, after which the owner's passkey and
     * session were refused. Another member's row is refused and the stored one sent back so the
     * client heals; on your own row, role, email, deletion, colour and creation date come from the
     * stored row, never the payload.
     */
    if (change.table === "members") {
      const storedMember = await readRow(db, "members", String(candidate.id));
      if (candidate.id !== member.id || !storedMember) {
        if (storedMember) conflicts.push({ table: "members", row: storedMember });
        continue;
      }
      for (const field of ["role", "email", "deleted", "avatar_color", "created_at"]) {
        candidate[field] = storedMember[field];
      }
    }

    /*
     * A transaction priced by a client older than 1.4.0 arrives without `fx_base`. Left out, the
     * insert fell back to the column default 'UAH' whatever the household's base, and a later base
     * change skipped the row as already converted. The client priced it against the base it knew,
     * which is the current one, so that is what it is stamped with.
     */
    if (change.table === "transactions") {
      base ??= (await householdCurrencies(db)).base;
      if (candidate.fx_base == null) candidate.fx_base = base;
    }

    /*
     * One refused row is that row's problem, not the batch's. This used to throw, which failed the
     * request; the client resends its outbox from the head, so the same row failed the next request
     * too, and the device stopped both sending and receiving until its site data was cleared.
     */
    const validated = schema.safeParse(candidate);
    if (!validated.success) {
      rejected.push({
        index,
        table: change.table,
        id: String(candidate.id ?? ""),
        // Names the offending field, never its value.
        error: validated.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "),
      });
      continue;
    }
    const row = validated.data as Record<string, unknown> & { id: string; updated_at: number };

    if (row.updated_at > now + MAX_CLOCK_SKEW_MS) row.updated_at = now;

    /*
     * Priced in a currency the household no longer reports in: a phone that was offline, or simply
     * left open, through a base change. Stored as sent it would be summed as the new base — a
     * hryvnia figure read as euros — and nothing sweeps it afterwards, because the base change has
     * finished and the nightly reconcile only looks at rows already in the current base.
     */
    if (change.table === "transactions" && base && row.fx_base !== base) {
      await priceInBase(db, row, base as Currency);
    }

    // Last-write-wins. A row older than what is stored loses, and the stored version is
    // returned so the client can heal its local copy instead of retrying forever.
    const stored = await existingUpdatedAt(db, change.table, row.id);
    if (stored !== null && stored > row.updated_at) {
      const winner = await readRow(db, change.table, row.id);
      if (winner) conflicts.push({ table: change.table, row: winner });
      continue;
    }

    // A fresh rev per accepted row keeps the stream strictly ordered, so another device's
    // cursor lands between rows rather than in the middle of a batch. Allocated in the same batch
    // as the write, so the rev never exists without its row — see bumpRevStatement.
    try {
      await db.batch([
        bumpRevStatement(db),
        upsertStatement(db, change.table, row, { revInBatch: true, unlessOlder: true }),
      ]);
    } catch (error) {
      /*
       * A constraint the schema above does not express — a unique index, a NOT NULL column. The row
       * can never be stored as it is, so it is refused like an invalid one. Anything else is the
       * database having a bad moment, and is thrown so the client retries the batch.
       */
      const message = (error as Error).message ?? "";
      if (!/constraint/i.test(message)) throw error;
      rejected.push({ index, table: change.table, id: row.id, error: constraintMessage(message) });
    }
  }

  /*
   * The head, read once, before any table. Seven tables are read one after another, and a push from
   * the other phone can commit between two of them: a category at rev 101, then a transaction at
   * 102. Having already read categories, this pull would return 102, move the cursor past 101, and
   * that category would never be delivered. Nothing above the head read here is returned, so the
   * rows that land meanwhile are simply the next round's.
   */
  const head = await currentRev(db);

  // Read the delta only after applying the push, so the response also carries back the
  // caller's own writes with their server-assigned revs.
  const byTable: { table: SyncedTable; rows: Record<string, unknown>[] }[] = [];
  /*
   * Where a truncated table stopped. Each table is capped on its own, so one that hit the cap may
   * have rows *below* revs another table returned. The cursor therefore cannot pass the lowest of
   * these: rows above it are held back for the next round, whichever table they are in.
   */
  let truncatedAt = Number.POSITIVE_INFINITY;

  for (const table of SYNCED_TABLES) {
    let rows = await changesSince(db, table, since, pullLimit, head);
    if (rows.length === pullLimit) {
      // Finish the last rev: rows sharing it may lie beyond the cap. See changesThrough.
      const lastRev = rows[rows.length - 1]!.rev as number;
      rows = await changesThrough(db, table, since, lastRev);
      truncatedAt = Math.min(truncatedAt, lastRev);
    }
    byTable.push({ table, rows });
  }

  const more = truncatedAt !== Number.POSITIVE_INFINITY;
  const pulled: SyncResponse["changes"] = [];
  let cursor = since;
  for (const { table, rows } of byTable) {
    for (const row of rows) {
      const rev = row.rev as number;
      if (rev > truncatedAt) continue;
      pulled.push({ table, row });
      cursor = Math.max(cursor, rev);
    }
  }

  /*
   * The cursor is the highest rev actually delivered — never the household's head.
   *
   * It used to be the head, read after the pull. With a table truncated at the cap, that jumped
   * the device's cursor over every row the cap held back, and the next round started above them:
   * a new phone with 5 000 transactions would have received 2 000, forever, with "Reset local
   * mirror" repeating the same loss.
   */
  return { rev: cursor, changes: pulled, conflicts, rejected, more };
}

/** What a failed constraint is called, without the SQLite prefix or anything from the row. */
function constraintMessage(message: string): string {
  const match = /(UNIQUE|NOT NULL|CHECK|FOREIGN KEY) constraint failed(?::\s*([\w., ]+))?/i.exec(message);
  if (!match) return "the database refused this row";
  return match[2] ? `${match[1]!.toLowerCase()} rule on ${match[2].trim()}` : `${match[1]!.toLowerCase()} rule`;
}

/**
 * Re-prices one incoming transaction into the household's base, in place.
 *
 * The same rules as the base change itself (`rateFor` in reprice.ts), applied to a row that missed
 * it: a typed rate is carried across, and a row with no rate on or before its date is priced at 1
 * and flagged, which hands it to the nightly reconcile like any entry saved without a rate.
 */
async function priceInBase(
  db: D1Database,
  row: Record<string, unknown>,
  base: Currency,
): Promise<void> {
  const currency = row.currency as Currency;
  const oldBase = row.fx_base as Currency;
  const onDate = row.occurred_on as string;

  const nearest = (quote: string) =>
    db
      .prepare(
        `SELECT rate FROM fx_rates
          WHERE quote = ? AND base = ? AND on_date <= ?
          ORDER BY on_date DESC LIMIT 1`,
      )
      .bind(quote, base, onDate)
      .first<{ rate: number }>();

  const sourceRate = currency === base ? null : ((await nearest(currency))?.rate ?? null);
  const oldBaseRate = oldBase === base ? null : ((await nearest(oldBase))?.rate ?? null);

  const rate = rateFor(
    {
      currency,
      fx_rate: row.fx_rate as number,
      fx_source: (row.fx_source as string | null | undefined) ?? null,
      source_rate: sourceRate,
      old_base_rate: oldBaseRate,
    },
    oldBase,
    base,
  );

  row.base_amount_minor = convertMinor(row.amount_minor as number, rate, currency, base);
  row.fx_rate = rate;
  row.fx_base = base;
  row.fx_estimated = rate === 1 && currency !== base ? 1 : 0;
}

export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncError";
  }
}

/** Full snapshot of a household, used by the export and backup paths. */
export async function dumpHousehold(
  db: D1Database,
): Promise<Record<SyncedTable, Record<string, unknown>[]>> {
  const dump = {} as Record<SyncedTable, Record<string, unknown>[]>;
  for (const table of SYNCED_TABLES) {
    // rev > 0 is every row that has ever been written.
    dump[table] = await changesSince(db, table, 0, Number.MAX_SAFE_INTEGER);
  }
  return dump;
}

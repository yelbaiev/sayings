import { isCurrency, parseEnabledCurrencies, type Currency } from "@shared/currency";
import { HOUSEHOLD_ID, type SyncedTable } from "@shared/schema";
import type { AccessIdentity } from "./auth";

/** Column lists per table, in migration order. Used to build INSERT/UPDATE statements and,
 *  more importantly, to whitelist what a client is allowed to write — a row arriving over
 *  the wire can only ever set these columns. */
export const TABLE_COLUMNS: Record<SyncedTable, readonly string[]> = {
  members: [
    "id",
    "household_id",
    "email",
    "display_name",
    "avatar_color",
    "locale",
    "default_account_id",
    "role",
    "created_at",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
  accounts: [
    "id",
    "household_id",
    "name",
    "type",
    "currency",
    "opening_balance_minor",
    "icon",
    "color",
    "exclude_from_totals",
    "archived",
    "sort_order",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
  categories: [
    "id",
    "household_id",
    "kind",
    "name",
    "parent_id",
    "icon",
    "color",
    "archived",
    "sort_order",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
  transactions: [
    "id",
    "household_id",
    "kind",
    "occurred_on",
    "account_id",
    "to_account_id",
    "category_id",
    "amount_minor",
    "currency",
    "to_amount_minor",
    "to_currency",
    "base_amount_minor",
    "fx_rate",
    "fx_estimated",
    "fx_source",
    "fx_base",
    "created_by",
    "note",
    "payee",
    "tags",
    "split_parent_id",
    "receipt_key",
    "import_hash",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
  budgets: [
    "id",
    "household_id",
    "category_id",
    "period_month",
    "amount_minor",
    "currency",
    "rollover",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
  recurring: [
    "id",
    "household_id",
    "label",
    "template",
    "cadence",
    "day_of",
    "next_on",
    "active",
    "created_by",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
  quick_tiles: [
    "id",
    "household_id",
    "member_id",
    "label",
    "template",
    "sort_order",
    "rev",
    "updated_at",
    "updated_by",
    "deleted",
  ],
};

/**
 * Table names are interpolated into SQL below, which is only safe because they come from
 * this fixed set — never from a request. Values are always bound parameters.
 */
function assertKnownTable(table: string): asserts table is SyncedTable {
  if (!Object.prototype.hasOwnProperty.call(TABLE_COLUMNS, table)) {
    throw new Error(`Unknown table: ${table}`);
  }
}

export interface MemberRecord {
  id: string;
  household_id: string;
  email: string;
  display_name: string;
  locale: string;
  default_account_id?: string | null;
  role: string;
}

/**
 * Avatar colours, one per member.
 *
 * Ten, and chosen by a hash of the member id rather than by join order. With four colours and five
 * members the fifth person took the first person's colour, which is worse than it sounds: the avatar
 * is what tells the two of you apart at a glance in a shared list, so a collision does not look like
 * a cosmetic clash — it looks like the other person entered your transaction.
 *
 * A hash also means the colour is stable. Deriving it from a running count made it depend on who
 * signed in first, so restoring a backup in a different order could recolour everybody.
 */
const PALETTE = [
  "#3E63DD",
  "#E93D82",
  "#30A46C",
  "#F76B15",
  "#8E4EC6",
  "#0D9488",
  "#D6409F",
  "#C2410C",
  "#0284C7",
  "#65A30D",
];

/** FNV-1a. Not for security — just a stable spread of ids across the palette. */
export function avatarColorFor(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return PALETTE[Math.abs(hash) % PALETTE.length] ?? PALETTE[0]!;
}

/**
 * Resolves the Access identity to a member row, creating one on first sight.
 *
 * Emails are deliberately not hardcoded in a migration. Cloudflare Access decides who may reach this
 * code at all; anyone who gets through is, by definition, an authorised household member.
 *
 * There is no cap on how many. There used to be one, offered as a backstop against an over-broad
 * Access policy, and it was the wrong shape of protection: it could not tell a household of six from
 * a policy matching a whole domain, so it blocked the legitimate case and merely delayed the other by
 * the time it takes to notice five strangers in the members list. The Access policy is the control —
 * see SECURITY.md, where an `Emails` selector rather than a domain match is now load-bearing rather
 * than advisory.
 */

export async function ensureMember(db: D1Database, identity: AccessIdentity): Promise<MemberRecord> {
  const existing = await db
    .prepare(
      `SELECT id, household_id, email, display_name, locale, default_account_id, role
         FROM members WHERE email = ? AND deleted = 0`,
    )
    .bind(identity.email)
    .first<MemberRecord>();

  if (existing) return existing;

  const now = Date.now();
  const localPart = identity.email.split("@")[0] ?? identity.email;
  const displayName = localPart.charAt(0).toUpperCase() + localPart.slice(1);
  const member: MemberRecord = {
    id: crypto.randomUUID(),
    household_id: HOUSEHOLD_ID,
    email: identity.email,
    display_name: displayName,
    locale: "en",
    role: "member",
  };

  /*
   * Whoever arrives first owns the household, and the insert is what decides who that was. The role
   * used to come from a count taken beforehand, so two people opening a fresh installation at the
   * same moment both counted zero and both became owner. "First" means the table is empty: a
   * removed member still counts, as it does for a passkey claim.
   *
   * One batch: the rev and the row it labels become visible together. See bumpRevStatement.
   */
  const results = await db.batch<{ role: string }>([
    bumpRevStatement(db),
    db
      .prepare(
        `INSERT INTO members
           (id, household_id, email, display_name, avatar_color, locale, role,
            created_at, rev, updated_at, updated_by, deleted)
         SELECT ?, ?, ?, ?, ?, ?,
                CASE WHEN EXISTS (SELECT 1 FROM members) THEN 'member' ELSE 'owner' END,
                ?, ${REV_IN_BATCH}, ?, ?, 0
         RETURNING role`,
      )
      .bind(
        member.id,
        member.household_id,
        member.email,
        member.display_name,
        avatarColorFor(member.id),
        member.locale,
        now,
        HOUSEHOLD_ID,
        now,
        member.id,
      ),
  ]);

  const role = results[1]?.results[0]?.role;
  if (!role) throw new Error("the member row was not written");
  return { ...member, role };
}

/**
 * Allocates the next revision number for the household.
 *
 * `rev` must be strictly increasing and gap-free from a client's perspective: the sync cursor
 * is "give me everything above N", so a row written at a rev a client has already passed
 * would be invisible forever. `UPDATE ... RETURNING` makes the read and the increment one
 * atomic statement, which is what keeps two concurrent writers from sharing a rev.
 */
export async function bumpRev(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`UPDATE household_seq SET rev = rev + 1 WHERE household_id = ? RETURNING rev`)
    .bind(HOUSEHOLD_ID)
    .first<{ rev: number }>();

  if (!row) throw new Error("household_seq row is missing — was the seed migration applied?");
  return row.rev;
}

/**
 * The rev increment as a statement, for a `db.batch` that also writes the rows it labels.
 *
 * A batch is one transaction, so the new rev and its rows become visible together. Allocating with
 * `bumpRev` and writing in a later statement left a window where the rev existed with nothing at
 * it: a concurrent sync could write rev N+1, a third device could pull it and move its cursor past
 * N, and the row at N then landed below that cursor, never to be delivered. Pair this with
 * `REV_IN_BATCH` in the writes that follow it.
 */
export function bumpRevStatement(db: D1Database): D1PreparedStatement {
  return db
    .prepare(`UPDATE household_seq SET rev = rev + 1 WHERE household_id = ?`)
    .bind(HOUSEHOLD_ID);
}

/** SQL for "the rev just allocated in this batch". Takes one bound parameter: the household id. */
export const REV_IN_BATCH = `(SELECT rev FROM household_seq WHERE household_id = ?)`;

/**
 * `updated_at` for a row the *server* rewrites — a nightly rate correction, a base change.
 *
 * One millisecond on, not the current time. Last-write-wins compares this column, and stamping it
 * with now made the server's bookkeeping the newest edit: a correction someone typed offline the
 * evening before, and synced the morning after, was older than the 00:30 job and was discarded, and
 * the phone's copy overwritten with the row it had just fixed. One on is enough to beat a replay of
 * the exact row the job read, which is the only thing it must beat; any real edit made since wins.
 */
export const SERVER_EDIT = `updated_at + 1`;

export async function currentRev(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT rev FROM household_seq WHERE household_id = ?`)
    .bind(HOUSEHOLD_ID)
    .first<{ rev: number }>();
  return row?.rev ?? 0;
}

/**
 * Builds an idempotent whole-row upsert. Only whitelisted columns are ever written.
 *
 * With `revInBatch`, the row's rev is not taken from `row` but read from `household_seq`, for use
 * right after `bumpRevStatement` in the same `db.batch` — see there for why.
 */
export function upsertStatement(
  db: D1Database,
  table: SyncedTable,
  row: Record<string, unknown>,
  {
    revInBatch = false,
    unlessOlder = false,
  }: {
    revInBatch?: boolean;
    /**
     * Leave a stored row alone when it is newer than this one. The sync path reads the stored
     * `updated_at` first to report a conflict, but that read and this write are separate round
     * trips; without the condition two pushes of one row landing together could store the older.
     */
    unlessOlder?: boolean;
  } = {},
): D1PreparedStatement {
  assertKnownTable(table);
  const columns = TABLE_COLUMNS[table].filter((c) => (revInBatch && c === "rev" ? true : c in row));
  const placeholders = columns.map((c) => (revInBatch && c === "rev" ? REV_IN_BATCH : "?")).join(", ");
  const assignments = columns
    .filter((c) => c !== "id")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");

  return db
    .prepare(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})
       ON CONFLICT(id) DO UPDATE SET ${assignments}${
         unlessOlder ? ` WHERE excluded.updated_at >= ${table}.updated_at` : ""
       }`,
    )
    .bind(
      ...columns.map((c) => (revInBatch && c === "rev" ? HOUSEHOLD_ID : (row[c] ?? null))),
    );
}

/** Reads the stored `updated_at` for a row, or null when it does not exist yet. */
export async function existingUpdatedAt(
  db: D1Database,
  table: SyncedTable,
  id: string,
): Promise<number | null> {
  assertKnownTable(table);
  const row = await db
    .prepare(`SELECT updated_at FROM ${table} WHERE id = ? AND household_id = ?`)
    .bind(id, HOUSEHOLD_ID)
    .first<{ updated_at: number }>();
  return row?.updated_at ?? null;
}

/**
 * Stored `updated_at` for many rows of one table at once. Ids with no row are absent from the map.
 *
 * In chunks, because D1 allows a hundred bound parameters to a statement.
 */
export async function existingUpdatedAtMany(
  db: D1Database,
  table: SyncedTable,
  ids: string[],
): Promise<Map<string, number>> {
  assertKnownTable(table);
  const out = new Map<string, number>();
  const CHUNK = 90;
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const { results } = await db
      .prepare(
        `SELECT id, updated_at FROM ${table}
          WHERE household_id = ? AND id IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(HOUSEHOLD_ID, ...chunk)
      .all<{ id: string; updated_at: number }>();
    for (const row of results) out.set(row.id, row.updated_at);
  }
  return out;
}

/** Reads a full row, used to hand a conflict's winning version back to the client. */
export async function readRow(
  db: D1Database,
  table: SyncedTable,
  id: string,
): Promise<Record<string, unknown> | null> {
  assertKnownTable(table);
  return await db
    .prepare(`SELECT * FROM ${table} WHERE id = ? AND household_id = ?`)
    .bind(id, HOUSEHOLD_ID)
    .first<Record<string, unknown>>();
}

/** Rows changed since a cursor, oldest first, capped so one response cannot grow unbounded. */
export async function changesSince(
  db: D1Database,
  table: SyncedTable,
  since: number,
  limit: number,
  /** Nothing above this rev. The sync pull passes the head it read before the first table. */
  through: number = Number.MAX_SAFE_INTEGER,
): Promise<Record<string, unknown>[]> {
  assertKnownTable(table);
  const { results } = await db
    .prepare(
      `SELECT * FROM ${table}
        WHERE household_id = ? AND rev > ? AND rev <= ?
        ORDER BY rev ASC
        LIMIT ?`,
    )
    .bind(HOUSEHOLD_ID, since, through, limit)
    .all<Record<string, unknown>>();
  return results;
}

/**
 * Every row with `since < rev <= through`, uncapped.
 *
 * Revs are not unique per row: the seed migration put all thirty categories at one rev, and an
 * import writes hundreds of transactions under one. A capped page can therefore stop in the middle
 * of a rev, and a cursor set to that rev would skip the rest of it. A truncated page is completed
 * with this, so it always ends on a whole rev.
 */
export async function changesThrough(
  db: D1Database,
  table: SyncedTable,
  since: number,
  through: number,
): Promise<Record<string, unknown>[]> {
  assertKnownTable(table);
  const { results } = await db
    .prepare(
      `SELECT * FROM ${table}
        WHERE household_id = ? AND rev > ? AND rev <= ?
        ORDER BY rev ASC`,
    )
    .bind(HOUSEHOLD_ID, since, through)
    .all<Record<string, unknown>>();
  return results;
}

/**
 * The household's currency configuration.
 *
 * Read on every `/api/me` rather than cached, because it is one row by primary key and the cost of a
 * stale copy is a client pricing money in the wrong currency.
 */
export async function householdCurrencies(
  db: D1Database,
): Promise<{ base: Currency; enabled: Currency[] }> {
  const row = await db
    .prepare(`SELECT base_currency, enabled_currencies FROM households WHERE id = ?`)
    .bind(HOUSEHOLD_ID)
    .first<{ base_currency: string; enabled_currencies: string | null }>();

  // A missing row means the seed migration has not run. Falling back rather than throwing keeps the
  // app startable, and the schema guard is what actually reports a database in that state.
  const base = isCurrency(row?.base_currency) ? row.base_currency : "UAH";
  return { base, enabled: parseEnabledCurrencies(row?.enabled_currencies, base) };
}

/**
 * Whether the currencies still need choosing.
 *
 * True only for an installation that has never chosen and has nothing recorded. The marker lives in
 * `app_meta` rather than on the household row because it is a fact about this deployment, not about
 * the household — and because the column default cannot serve as the marker: it has to describe the
 * existing installation being upgraded, which makes "unset" indistinguishable from "chosen".
 *
 * The transaction count is the second condition, and it is the one that matters. An upgrade from an
 * older version has no marker either, and must not be asked to set up a household it already has.
 */
export async function needsCurrencySetup(db: D1Database): Promise<boolean> {
  const marker = await db
    .prepare(`SELECT value FROM app_meta WHERE key = 'currency_setup'`)
    .first<{ value: string }>();
  if (marker) return false;

  const counted = await db
    .prepare(`SELECT COUNT(*) AS count FROM transactions WHERE deleted = 0`)
    .first<{ count: number }>();
  return (counted?.count ?? 0) === 0;
}

/**
 * Writes the household's currency configuration.
 *
 * Validated here rather than trusted from the client, because this row decides how every stored
 * amount is interpreted. An unrecognised code would not fail loudly — it would index into the
 * minor-unit table with undefined and turn amounts into NaN.
 *
 * Changing the base does **not** re-price existing transactions: `base_amount_minor` is denormalised
 * on every row, so that is a migration rather than a setting, and it lives behind its own explicit
 * operation with a backup. This function is what a first-run setup and adding a currency use.
 */
export async function setHouseholdCurrencies(
  db: D1Database,
  input: { base: unknown; enabled: unknown },
): Promise<{ base: Currency; enabled: Currency[] }> {
  if (!isCurrency(input.base)) {
    throw new Error(`Unsupported base currency: ${String(input.base)}`);
  }
  const enabled = parseEnabledCurrencies(input.enabled, input.base);

  /*
   * Not a way to change the base once anything is recorded. Every stored row carries its amount in
   * the base it was priced in, so switching the label here without converting them makes every
   * total wrong at once — and a later, proper base change then finds "old" and "new" equal and
   * writes reciprocal rates under the wrong currency. A stale setup screen on the second phone, or
   * an old client, could send exactly that. The real change is POST /household/base.
   */
  const current = await householdCurrencies(db);
  if (current.base !== input.base) {
    const recorded = await db
      .prepare(`SELECT COUNT(*) AS count FROM transactions`)
      .first<{ count: number }>();
    if ((recorded?.count ?? 0) > 0) {
      throw new Error(
        `The base currency is ${current.base} and entries are already priced in it. Change it from Settings, which converts them.`,
      );
    }
  }

  await db.batch([
    db
      .prepare(`UPDATE households SET base_currency = ?, enabled_currencies = ? WHERE id = ?`)
      .bind(input.base, JSON.stringify(enabled), HOUSEHOLD_ID),
    // Records that the choice has been made, so first-run setup does not ask again on an
    // installation whose answer happened to match the defaults.
    db
      .prepare(
        `INSERT INTO app_meta (key, value, updated_at) VALUES ('currency_setup', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(input.base, Date.now()),
  ]);

  return { base: input.base, enabled };
}

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changesSince, currentRev } from "../../worker/db";
import { reconcileEstimatedRates } from "../../worker/fx";
import { handleSync } from "../../worker/sync";
import { accountRow, resetHousehold, testMember, txRow } from "./helpers";

/**
 * The ways one device's sync used to be able to stop, or to lose an edit, without saying so.
 *
 * Each of these was found by reading the code rather than by a failing test, which is the reason
 * they are pinned here: none of them produced an error anywhere a person would see one.
 */

beforeEach(async () => {
  await resetHousehold();
  await handleSync(env.DB, testMember, {
    since: 0,
    changes: [{ table: "accounts", row: accountRow() }],
  });
});

const push = (changes: { table: string; row: Record<string, unknown> }[], since = 0) =>
  handleSync(env.DB, testMember, { since, changes });

const stored = (id: string) =>
  env.DB.prepare(`SELECT * FROM transactions WHERE id = ?`).bind(id).first<Record<string, unknown>>();

describe("a row the server cannot store", () => {
  it("is refused on its own, and the rows around it are stored", async () => {
    const response = await push([
      { table: "transactions", row: txRow({ id: "tx_before" }) },
      { table: "transactions", row: txRow({ id: "tx_bad", amount_minor: -5 }) },
      { table: "transactions", row: txRow({ id: "tx_after" }) },
    ]);

    expect(response.rejected).toEqual([
      expect.objectContaining({ table: "transactions", id: "tx_bad" }),
    ]);
    expect(await stored("tx_before")).not.toBeNull();
    expect(await stored("tx_after")).not.toBeNull();
    expect(await stored("tx_bad")).toBeNull();
  });

  it("names the field and never the value", async () => {
    const response = await push([
      { table: "transactions", row: txRow({ id: "tx_note", note: "x".repeat(501) }) },
    ]);
    expect(response.rejected![0]!.error).toContain("note");
    expect(response.rejected![0]!.error).not.toContain("xxxx");
  });

  it("covers a database constraint the schema does not express", async () => {
    /*
     * Two imported rows with one hash: two bus tickets on the same day, same amount, no note. The
     * unique index refuses the second. That used to be an uncaught error — a 500 on every retry of
     * the same outbox, for good.
     */
    const response = await push([
      { table: "transactions", row: txRow({ id: "tx_first", import_hash: "same" }) },
      { table: "transactions", row: txRow({ id: "tx_second", import_hash: "same" }) },
      { table: "transactions", row: txRow({ id: "tx_third" }) },
    ]);

    expect(response.rejected).toHaveLength(1);
    expect(response.rejected![0]).toMatchObject({ id: "tx_second" });
    expect(response.rejected![0]!.error).toContain("unique");
    expect(await stored("tx_first")).not.toBeNull();
    expect(await stored("tx_third")).not.toBeNull();
  });
});

describe("the client's clock", () => {
  it("is not believed when it is far ahead of the server's", async () => {
    const tomorrow = Date.now() + 24 * 60 * 60_000;
    await push([{ table: "transactions", row: txRow({ id: "tx_ahead", updated_at: tomorrow }) }]);

    const row = await stored("tx_ahead");
    expect(row!.updated_at as number).toBeLessThanOrEqual(Date.now());

    // Which is what lets the other phone edit the row today rather than tomorrow.
    const response = await push([
      { table: "transactions", row: txRow({ id: "tx_ahead", note: "edited", updated_at: Date.now() + 1000 }) },
    ]);
    expect(response.conflicts).toHaveLength(0);
    expect((await stored("tx_ahead"))!.note).toBe("edited");
  });
});

describe("a nightly rate correction", () => {
  const T = 1_780_000_000_000;

  beforeEach(async () => {
    await env.DB.prepare(`DELETE FROM fx_rates`).run();
    await push([
      { table: "accounts", row: accountRow({ id: "acc_eur", currency: "EUR" }) },
      {
        table: "transactions",
        row: txRow({
          id: "tx_eur",
          account_id: "acc_eur",
          currency: "EUR",
          amount_minor: 10_000,
          base_amount_minor: 10_000,
          fx_rate: 1,
          fx_estimated: 1,
          fx_source: "estimated",
          updated_at: T,
        }),
      },
    ]);
    await env.DB.prepare(
      `INSERT INTO fx_rates (on_date, quote, rate, source, base) VALUES ('2026-08-04', 'EUR', 50, 'nbu', 'UAH')`,
    ).run();
    expect(await reconcileEstimatedRates(env.DB)).toBe(1);
  });

  afterEach(() => env.DB.prepare(`DELETE FROM fx_rates`).run());

  it("does not outrank an edit made offline before it ran and synced after", async () => {
    // Typed the evening before, an hour after the row was first saved; pushed the next morning.
    const response = await push([
      {
        table: "transactions",
        row: txRow({
          id: "tx_eur",
          account_id: "acc_eur",
          currency: "EUR",
          amount_minor: 12_000,
          base_amount_minor: 12_000,
          fx_rate: 1,
          fx_estimated: 1,
          fx_source: "estimated",
          updated_at: T + 60 * 60_000,
        }),
      },
    ]);

    expect(response.conflicts).toHaveLength(0);
    expect((await stored("tx_eur"))!.amount_minor).toBe(12_000);
  });

  it("still outranks a replay of the row it corrected", async () => {
    const response = await push([
      {
        table: "transactions",
        row: txRow({
          id: "tx_eur",
          account_id: "acc_eur",
          currency: "EUR",
          amount_minor: 10_000,
          base_amount_minor: 10_000,
          fx_rate: 1,
          fx_estimated: 1,
          fx_source: "estimated",
          updated_at: T,
        }),
      },
    ]);

    expect(response.conflicts).toHaveLength(1);
    const row = await stored("tx_eur");
    expect(row!.fx_estimated).toBe(0);
    expect(row!.base_amount_minor).toBe(500_000);
  });
});

describe("a row priced in a base the household has left", () => {
  beforeEach(async () => {
    await env.DB.prepare(`DELETE FROM fx_rates`).run();
    await env.DB.prepare(`UPDATE households SET base_currency = 'EUR' WHERE id = 'hh_default'`).run();
    await env.DB.prepare(
      `INSERT INTO fx_rates (on_date, quote, rate, source, base) VALUES ('2026-08-01', 'UAH', 0.02, 'nbu', 'EUR')`,
    ).run();
  });

  afterEach(async () => {
    await env.DB.prepare(`UPDATE households SET base_currency = 'UAH' WHERE id = 'hh_default'`).run();
    await env.DB.prepare(`DELETE FROM fx_rates`).run();
  });

  it("is re-priced on arrival instead of being summed as the new base", async () => {
    // The other phone, offline through the change: ₴410.00, priced as hryvnias in hryvnias.
    await push([
      {
        table: "transactions",
        row: txRow({ id: "tx_stale", amount_minor: 41_000, currency: "UAH", fx_base: "UAH", fx_rate: 1 }),
      },
    ]);

    const row = await stored("tx_stale");
    expect(row!.fx_base).toBe("EUR");
    expect(row!.base_amount_minor).toBe(820); // €8.20, not €410.00
    expect(row!.fx_rate).toBe(0.02);
    expect(row!.fx_estimated).toBe(0);
  });

  it("flags the row for the nightly reconcile when there is no rate to price it with", async () => {
    await env.DB.prepare(`DELETE FROM fx_rates`).run();
    await push([
      {
        table: "transactions",
        row: txRow({ id: "tx_norate", amount_minor: 41_000, currency: "UAH", fx_base: "UAH" }),
      },
    ]);
    const row = await stored("tx_norate");
    expect(row!.fx_base).toBe("EUR");
    expect(row!.fx_estimated).toBe(1);
  });
});

describe("a pull", () => {
  it("returns nothing above the head it read first", async () => {
    /*
     * The seven tables are read one after another. Bounding each read by the head taken before the
     * first is what stops a push that commits in between from moving the cursor past a row in a
     * table already read.
     */
    await push([{ table: "transactions", row: txRow({ id: "tx_one" }) }]);
    const head = await currentRev(env.DB);
    await push([{ table: "transactions", row: txRow({ id: "tx_two" }) }]);

    const bounded = await changesSince(env.DB, "transactions", 0, 100, head);
    expect(bounded.map((row) => row.id)).toEqual(["tx_one"]);
  });
});

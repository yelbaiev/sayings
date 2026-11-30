import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "@shared/schema";

/**
 * The shared ledger: one read of the transaction table, however many screens are asking.
 */

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await tick();
}

function tx(id: string, occurredOn: string, overrides: Partial<Transaction> = {}): Transaction {
  return {
    id,
    household_id: "hh_default",
    kind: "expense",
    occurred_on: occurredOn,
    account_id: "acc_1",
    category_id: "cat_1",
    amount_minor: 100,
    currency: "UAH",
    base_amount_minor: 100,
    fx_rate: 1,
    fx_estimated: 0,
    rev: 1,
    updated_at: 1,
    updated_by: "mem_1",
    deleted: 0,
    ...overrides,
  } as Transaction;
}

async function load() {
  const { db } = await import("~/db/dexie");
  const ledger = await import("~/db/ledger");
  return { db, ...ledger };
}

beforeEach(async () => {
  vi.resetModules();
  const { db } = await import("~/db/dexie");
  await db.transactions.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the shared ledger", () => {
  it("reads the table once for any number of listeners", async () => {
    const { db, subscribeToLedger, readLedger } = await load();
    await db.transactions.bulkPut([tx("a", "2026-11-01"), tx("b", "2026-11-02")]);
    const reads = vi.spyOn(db.transactions, "toArray");

    const stops = [subscribeToLedger(() => {}), subscribeToLedger(() => {}), subscribeToLedger(() => {})];
    await settle();

    expect(reads).toHaveBeenCalledTimes(1);
    expect(readLedger().map((row) => row.id)).toEqual(["b", "a"]);
    stops.forEach((stop) => stop());
  });

  it("is newest first, without deleted rows, and cannot be reordered by a caller", async () => {
    const { db, subscribeToLedger, readLedger } = await load();
    await db.transactions.bulkPut([
      tx("old", "2026-10-01"),
      tx("gone", "2026-11-05", { deleted: 1 }),
      tx("same-day-earlier", "2026-11-03", { updated_at: 5 }),
      tx("same-day-later", "2026-11-03", { updated_at: 9 }),
    ]);

    const stop = subscribeToLedger(() => {});
    await settle();

    expect(readLedger().map((row) => row.id)).toEqual(["same-day-later", "same-day-earlier", "old"]);
    expect(() => (readLedger() as Transaction[]).reverse()).toThrow();
    stop();
  });

  it("tells every listener when a row is written, with one more read", async () => {
    const { db, subscribeToLedger, readLedger } = await load();
    const heard = [vi.fn(), vi.fn()];
    const stops = heard.map((listener) => subscribeToLedger(listener));
    await settle();
    const reads = vi.spyOn(db.transactions, "toArray");
    heard.forEach((listener) => listener.mockClear());

    await db.transactions.put(tx("new", "2026-11-20"));
    await settle();

    expect(reads).toHaveBeenCalledTimes(1);
    heard.forEach((listener) => expect(listener).toHaveBeenCalledTimes(1));
    expect(readLedger().map((row) => row.id)).toEqual(["new"]);
    stops.forEach((stop) => stop());
  });

  it("keeps its subscription across a change of screen, and lets go when nobody returns", async () => {
    const { db, subscribeToLedger, readLedger } = await load();
    await db.transactions.put(tx("a", "2026-11-01"));
    const reads = vi.spyOn(db.transactions, "toArray");

    subscribeToLedger(() => {})();
    await settle();
    const stop = subscribeToLedger(() => {});
    await settle();
    expect(reads).toHaveBeenCalledTimes(1);
    expect(readLedger()).toHaveLength(1);

    // Dexie starts a live query on a timer of its own, so only this stretch runs on a fake clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stop();
    vi.advanceTimersByTime(30_000);
    vi.useRealTimers();
    expect(readLedger()).toHaveLength(0);

    // And it starts again for the next listener.
    const again = subscribeToLedger(() => {});
    await settle();
    expect(readLedger()).toHaveLength(1);
    again();
  });
});

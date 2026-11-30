import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncRequest, SyncResponse } from "@shared/schema";

/**
 * The sync loop on the device, run for real: Dexie on an in-memory IndexedDB, the actual
 * `mutations.ts` and `sync-client.ts`, and only the network replaced.
 *
 * The server half is tested against real D1 in tests/worker, and the decisions in `sync-plan.ts`
 * are pure and tested on their own. What neither reaches is the loop that joins them — the outbox,
 * the cursor, a request in the air while the person keeps typing — and that is where an entry made
 * in a basement is either sent later or lost.
 */

type Fx = { rates: { on_date: string; quote: string; rate: number; base?: string }[]; total?: number };

interface Call {
  path: string;
  body?: SyncRequest;
}

let calls: Call[] = [];
let inProgress = 0;
let onSync: (request: SyncRequest) => Promise<SyncResponse> | SyncResponse;
let onFx: (since: string) => Promise<Fx> | Fx;

vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  apiFetch: async (path: string, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as SyncRequest) : undefined;
    calls.push({ path, ...(body ? { body } : {}) });
    inProgress += 1;
    try {
      if (path === "/api/sync") return await onSync(body!);
      return await onFx(new URL(path, "https://app.invalid").searchParams.get("since")!);
    } finally {
      inProgress -= 1;
    }
  },
}));

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Waits until the loop has gone quiet: nothing in the air and no new request for a good while. */
async function settle(): Promise<void> {
  let quiet = 0;
  let seen = calls.length;
  while (quiet < 60) {
    await tick();
    if (inProgress > 0 || calls.length !== seen) {
      quiet = 0;
      seen = calls.length;
    } else {
      quiet += 1;
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const online = { onLine: true };
const author = { id: "mem_test" };
const empty = (rev: number): SyncResponse => ({ rev, changes: [], conflicts: [], more: false });

/** A server that accepts everything, handing out revs from 100. */
function acceptingServer() {
  let rev = 100;
  return (request: SyncRequest): SyncResponse => ({
    rev: request.changes.length ? rev + request.changes.length : Math.max(rev, request.since),
    changes: request.changes.map(({ table, row }) => ({ table, row: { ...row, rev: ++rev } })),
    conflicts: [],
    more: false,
  });
}

function account(id: string, name: string) {
  return { id, name, currency: "UAH", sort_order: 0, archived: 0 };
}

async function load() {
  const dexie = await import("~/db/dexie");
  const sync = await import("~/db/sync-client");
  const mutations = await import("~/db/mutations");
  const api = await import("~/lib/api");
  return { ...dexie, sync, ...mutations, api };
}

const syncCalls = () => calls.filter((call) => call.path === "/api/sync");
const fxCalls = () => calls.filter((call) => call.path.startsWith("/api/fx"));

beforeEach(async () => {
  vi.resetModules();
  // Only the retry timer is faked. The in-memory IndexedDB runs on setImmediate, which stays real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  online.onLine = true;
  vi.stubGlobal("navigator", online);
  calls = [];
  inProgress = 0;
  onSync = acceptingServer();
  onFx = () => ({ rates: [] });

  const { db } = await import("~/db/dexie");
  await Promise.all(db.tables.map((table) => table.clear()));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("an entry made offline", () => {
  it("is kept on the device and sent when the connection returns", async () => {
    const { db, put, sync } = await load();
    online.onLine = false;

    await put("accounts", account("acc_1", "Cash") as never, author);
    await settle();

    expect(calls).toHaveLength(0);
    expect(await db.accounts.get("acc_1")).toMatchObject({ name: "Cash", rev: 0 });
    expect(await db.outbox.count()).toBe(1);

    let snapshot!: { status: string; pending: number };
    sync.subscribeToSync((s) => (snapshot = s));
    expect(snapshot).toMatchObject({ status: "offline", pending: 1 });

    online.onLine = true;
    await sync.requestSync();
    await settle();

    expect(syncCalls()[0]!.body).toMatchObject({
      since: 0,
      changes: [{ table: "accounts", row: { id: "acc_1", name: "Cash" } }],
    });
    expect(await db.outbox.count()).toBe(0);
    // The server's copy, with its rev, replaces the unacknowledged one.
    expect(await db.accounts.get("acc_1")).toMatchObject({ name: "Cash", rev: 101 });
    expect((await db.syncState.get("state"))!.cursor).toBe(101);
    expect(snapshot).toMatchObject({ status: "idle", pending: 0 });
  });

  it("sends one entry for a row edited several times while offline", async () => {
    const { put, sync } = await load();
    online.onLine = false;
    await put("accounts", account("acc_1", "Cash") as never, author);
    await put("accounts", account("acc_1", "Wallet") as never, author);
    await put("accounts", account("acc_1", "Pocket") as never, author);

    online.onLine = true;
    await sync.requestSync();
    await settle();

    const sent = syncCalls().flatMap((call) => call.body!.changes);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.row).toMatchObject({ name: "Pocket" });
  });
});

describe("a row the server refuses", () => {
  it("is parked, the rest of the batch is settled, and it is not sent again", async () => {
    const { db, put, sync } = await load();
    const accept = acceptingServer();
    onSync = (request) => {
      const index = request.changes.findIndex((change) => change.row.id === "acc_bad");
      if (index < 0) return accept(request);
      const good = { ...request, changes: request.changes.filter((_, i) => i !== index) };
      return {
        ...accept(good),
        rejected: [{ index, table: "accounts", id: "acc_bad", error: "name too long" }],
      };
    };

    online.onLine = false;
    await put("accounts", account("acc_bad", "Bad") as never, author);
    await put("accounts", account("acc_ok", "Fine") as never, author);
    online.onLine = true;
    await sync.requestSync();
    await settle();

    const left = await db.outbox.toArray();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ rowId: "acc_bad", rejected: "name too long" });
    expect(await db.accounts.get("acc_ok")).toMatchObject({ rev: 101 });

    let snapshot!: { pending: number; rejected: number };
    sync.subscribeToSync((s) => (snapshot = s));
    expect(snapshot).toMatchObject({ pending: 0, rejected: 1 });

    const before = syncCalls().length;
    await sync.requestSync();
    await settle();
    expect(syncCalls().slice(before).flatMap((call) => call.body!.changes)).toEqual([]);
  });

  it("goes out again, behind everything else, when asked to", async () => {
    const { db, put, sync } = await load();
    let refuse = true;
    const accept = acceptingServer();
    onSync = (request) =>
      refuse && request.changes.length
        ? { ...empty(100), rejected: [{ index: 0, table: "accounts", id: "acc_1", error: "no" }] }
        : accept(request);

    await put("accounts", account("acc_1", "Cash") as never, author);
    await settle();
    expect(await sync.listRejected()).toHaveLength(1);

    refuse = false;
    await sync.retryRejected();
    await settle();

    expect(await db.outbox.count()).toBe(0);
    expect(await db.accounts.get("acc_1")).toMatchObject({ rev: 101 });
  });
});

describe("an edit made while a request is in the air", () => {
  it("is neither dropped from the queue nor overwritten by the response", async () => {
    const { db, put } = await load();
    const accept = acceptingServer();
    const gate = deferred<void>();
    let first = true;
    onSync = async (request) => {
      const response = accept(request);
      if (first) {
        first = false;
        await gate.promise;
      }
      return response;
    };

    await put("accounts", account("acc_1", "Cash") as never, author);
    while (syncCalls().length === 0) await tick();
    // The request carrying "Cash" is now waiting on the server.
    await put("accounts", account("acc_1", "Wallet") as never, author);
    gate.resolve();
    await settle();

    // The response to the first request said "Cash". The newer edit must have survived it…
    const sent = syncCalls().flatMap((call) => call.body!.changes.map((change) => change.row.name));
    expect(sent).toEqual(["Cash", "Wallet"]);
    // …and ended up as what both sides hold.
    expect(await db.accounts.get("acc_1")).toMatchObject({ name: "Wallet", rev: 102 });
    expect(await db.outbox.count()).toBe(0);
  });
});

describe("pulling", () => {
  it("keeps asking while the server says there is more, and ends on the last cursor", async () => {
    const { db, sync } = await load();
    const pages: SyncResponse[] = [
      { rev: 2, changes: [{ table: "accounts", row: { ...account("a", "A"), rev: 2 } }], conflicts: [], more: true },
      { rev: 3, changes: [{ table: "accounts", row: { ...account("b", "B"), rev: 3 } }], conflicts: [], more: true },
      { rev: 4, changes: [{ table: "accounts", row: { ...account("c", "C"), rev: 4 } }], conflicts: [], more: false },
    ];
    onSync = (request) => pages.shift() ?? empty(request.since);

    await sync.requestSync();
    await settle();

    expect(syncCalls().map((call) => call.body!.since)).toEqual([0, 2, 3]);
    expect(await db.accounts.count()).toBe(3);
    expect((await db.syncState.get("state"))!.cursor).toBe(4);
  });

  it("takes the server's version of a row that lost, and counts it", async () => {
    const { db, put, sync } = await load();
    onSync = (request) =>
      request.changes.length
        ? { rev: 9, changes: [], conflicts: [{ table: "accounts", row: { ...account("acc_1", "Theirs"), rev: 9 } }], more: false }
        : empty(request.since);

    await put("accounts", account("acc_1", "Mine") as never, author);
    await settle();

    expect(await db.accounts.get("acc_1")).toMatchObject({ name: "Theirs" });
    expect(await db.outbox.count()).toBe(0);
    let snapshot!: { healedConflicts: number };
    sync.subscribeToSync((s) => (snapshot = s));
    expect(snapshot.healedConflicts).toBe(1);
  });
});

describe("when a request fails", () => {
  it("keeps the entry, counts the failure, and tries again after a wait", async () => {
    const { db, put, sync } = await load();
    const accept = acceptingServer();
    let failing = true;
    onSync = (request) => {
      if (failing) throw new Error("Request failed with 502");
      return accept(request);
    };

    await put("accounts", account("acc_1", "Cash") as never, author);
    await settle();

    let snapshot!: { failures: number; lastError: string | null; pending: number };
    sync.subscribeToSync((s) => (snapshot = s));
    expect(snapshot).toMatchObject({ failures: 1, lastError: "Request failed with 502", pending: 1 });
    expect(await db.outbox.count()).toBe(1);

    failing = false;
    vi.advanceTimersByTime(1000);
    await settle();

    expect(snapshot).toMatchObject({ failures: 0, lastError: null, pending: 0 });
    expect(await db.outbox.count()).toBe(0);
  });

  it("stops and says so when the session is gone, instead of retrying into the wall", async () => {
    const { db, put, sync, api } = await load();
    onSync = () => {
      throw new api.ReauthFailedError();
    };

    await put("accounts", account("acc_1", "Cash") as never, author);
    await settle();

    let snapshot!: { status: string; pending: number };
    sync.subscribeToSync((s) => (snapshot = s));
    expect(snapshot).toMatchObject({ status: "reauth", pending: 1 });

    const before = calls.length;
    vi.advanceTimersByTime(120_000);
    await settle();
    expect(calls.length).toBe(before);
    expect(await db.outbox.count()).toBe(1);
  });
});

describe("re-sync from scratch", () => {
  it("waits for the request in the air, so its old cursor cannot land on the cleared mirror", async () => {
    const { db, sync } = await load();
    await db.syncState.put({ id: "state", cursor: 50, lastSyncedAt: null, lastError: null });
    await db.accounts.put({ ...account("stale", "Stale"), rev: 7 } as never);

    const gate = deferred<void>();
    let first = true;
    onSync = async (request) => {
      if (first) {
        first = false;
        await gate.promise;
        return empty(50);
      }
      return request.since === 0
        ? { rev: 60, changes: [{ table: "accounts", row: { ...account("fresh", "Fresh"), rev: 60 } }], conflicts: [], more: false }
        : empty(request.since);
    };

    void sync.requestSync();
    await tick();
    const rebuilt = sync.resyncFromScratch();
    await tick();
    gate.resolve();
    await rebuilt;
    await settle();

    expect(syncCalls().map((call) => call.body!.since)).toContain(0);
    expect(await db.accounts.get("stale")).toBeUndefined();
    expect(await db.accounts.get("fresh")).toBeDefined();
    expect((await db.syncState.get("state"))!.cursor).toBe(60);
  });
});

describe("exchange rates", () => {
  const rate = (on_date: string, value: number, quote = "USD") => ({ on_date, quote, rate: value, base: "UAH" });

  it("asks for everything the first time, then from a week behind the newest it holds", async () => {
    const { db, sync } = await load();
    onFx = () => ({ rates: [rate("2026-11-20", 41), rate("2026-11-21", 41.1)], total: 2 });

    await sync.requestSync();
    await settle();
    expect(fxCalls()[0]!.path).toBe("/api/fx?since=1970-01-01");
    expect(await db.fxRates.count()).toBe(2);

    await sync.requestSync();
    await settle();
    expect(fxCalls().at(-1)!.path).toBe("/api/fx?since=2026-11-14");
  });

  it("picks up a rate the server corrected inside the last week", async () => {
    const { db, sync } = await load();
    onFx = () => ({ rates: [rate("2026-11-20", 41), rate("2026-11-21", 41.1)], total: 2 });
    await sync.requestSync();
    await settle();

    onFx = () => ({ rates: [rate("2026-11-20", 40.5), rate("2026-11-21", 41.1)], total: 2 });
    await sync.requestSync();
    await settle();

    expect((await db.fxRates.get("2026-11-20:USD"))!.rate).toBe(40.5);
  });

  it("fetches the lot again when the server holds rates for dates behind its newest", async () => {
    const { db, sync } = await load();
    onFx = () => ({ rates: [rate("2026-11-20", 41), rate("2026-11-21", 41.1)], total: 2 });
    await sync.requestSync();
    await settle();

    // A backfill before importing old history: two years-old rates appear on the server.
    const history = [rate("2021-03-01", 27.9), rate("2021-03-02", 27.95), rate("2026-11-20", 41), rate("2026-11-21", 41.1)];
    onFx = (since) => ({ rates: history.filter((row) => row.on_date >= since), total: history.length });
    const before = fxCalls().length;
    await sync.requestSync();
    await settle();

    expect(fxCalls().slice(before, before + 2).map((call) => call.path)).toEqual([
      "/api/fx?since=2026-11-14",
      "/api/fx?since=1970-01-01",
    ]);
    expect((await db.fxRates.get("2021-03-01:USD"))!.rate).toBe(27.9);
    expect(await db.fxRates.count()).toBe(4);

    // In step now, so the next round is an ordinary one.
    const after = fxCalls().length;
    await sync.requestSync();
    await settle();
    expect(fxCalls().slice(after).every((call) => call.path === "/api/fx?since=2026-11-14")).toBe(true);
  });

  it("does not refetch on every round when the counts can never agree", async () => {
    const { sync } = await load();
    onFx = () => ({ rates: [rate("2026-11-20", 41)], total: 99 });

    await sync.requestSync();
    await settle();
    await sync.requestSync();
    await settle();

    expect(fxCalls().filter((call) => call.path.endsWith("1970-01-01")).length).toBeLessThanOrEqual(2);
    expect(fxCalls().at(-1)!.path).toBe("/api/fx?since=2026-11-13");
  });

  it("replaces the whole mirror, and tells the app, when the base currency changed", async () => {
    const { db, sync } = await load();
    onFx = () => ({ rates: [rate("2026-11-20", 41), rate("2026-11-21", 41.1)], total: 2 });
    await sync.requestSync();
    await settle();

    const inEuro = [
      { on_date: "2026-11-20", quote: "USD", rate: 0.86, base: "EUR" },
      { on_date: "2026-11-21", quote: "UAH", rate: 0.021, base: "EUR" },
    ];
    onFx = (since) => ({ rates: inEuro.filter((row) => row.on_date >= since), total: 2 });
    await sync.requestSync();
    await settle();

    const held = await db.fxRates.toArray();
    expect(held.map((row) => row.base)).toEqual(["EUR", "EUR"]);
    expect(held.map((row) => row.key).sort()).toEqual(["2026-11-20:USD", "2026-11-21:UAH"]);
    let snapshot!: { serverBase: string | null };
    sync.subscribeToSync((s) => (snapshot = s));
    expect(snapshot.serverBase).toBe("EUR");
  });

  it("works against a server that does not report a total", async () => {
    const { db, sync } = await load();
    onFx = () => ({ rates: [rate("2026-11-20", 41)] });
    await sync.requestSync();
    await settle();
    expect(await db.fxRates.count()).toBe(1);
    expect(fxCalls()).toHaveLength(1);
  });
});

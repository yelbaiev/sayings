import { describe, expect, it } from "vitest";
import { settleOutbox, withoutUnsentEdits } from "~/db/sync-plan";

/**
 * What the sync client does with a server response.
 *
 * The two decisions here are the ones where a wrong answer loses an entry without an error: which
 * sent rows to forget, and which incoming rows may overwrite what is on the phone.
 */

describe("settleOutbox", () => {
  it("clears everything when nothing was refused", () => {
    expect(settleOutbox([4, 5, 6], [])).toEqual({ done: [4, 5, 6], parked: [] });
    // A server older than the client sends no `rejected` at all.
    expect(settleOutbox([4, 5, 6], undefined)).toEqual({ done: [4, 5, 6], parked: [] });
  });

  it("parks a refused entry and clears the rest", () => {
    const result = settleOutbox(
      [4, 5, 6],
      [{ index: 1, table: "transactions", id: "tx_bad", error: "amount_minor too small" }],
    );
    expect(result.done).toEqual([4, 6]);
    expect(result.parked).toEqual([{ seq: 5, error: "amount_minor too small" }]);
  });

  it("goes by position, so a row with an unusable id is still matched", () => {
    const result = settleOutbox([9], [{ index: 0, table: "transactions", id: "", error: "id required" }]);
    expect(result).toEqual({ done: [], parked: [{ seq: 9, error: "id required" }] });
  });

  it("ignores a position it did not send", () => {
    expect(settleOutbox([9], [{ index: 3, table: "accounts", id: "x", error: "?" }]).done).toEqual([9]);
  });
});

describe("withoutUnsentEdits", () => {
  const incoming = [
    { table: "transactions", row: { id: "tx_a", note: "server" } },
    { table: "transactions", row: { id: "tx_b", note: "server" } },
  ];

  it("lets everything through when nothing is waiting", () => {
    expect(withoutUnsentEdits(incoming, new Set())).toEqual(incoming);
  });

  it("holds back a row this phone has a newer unsent edit for", () => {
    /*
     * Saved while the request was in the air. Writing the server's copy over it put the old note
     * back on screen — and brought a just-deleted row back — until the next round.
     */
    expect(withoutUnsentEdits(incoming, new Set(["tx_b"])).map(({ row }) => row.id)).toEqual(["tx_a"]);
  });
});

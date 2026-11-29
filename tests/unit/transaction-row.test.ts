import { describe, expect, it } from "vitest";
import { transactionSchema } from "@shared/schema";
import { buildTransaction, type TransactionInput } from "~/db/transaction-row";

/**
 * The one place a transaction row is assembled.
 *
 * Checked against the same schema the server validates with: a row this builds and the server then
 * refuses is an entry that stays on one phone.
 */

const input: TransactionInput = {
  id: "tx1",
  createdBy: "m1",
  kind: "expense",
  occurredOn: "2026-11-28",
  accountId: "acc_eur",
  categoryId: "cat_groceries",
  amountMinor: 1_000,
  currency: "EUR",
  rate: 48.5,
  estimated: false,
  baseCurrency: "UAH",
};

const stamped = (row: Record<string, unknown>) => ({
  ...row,
  household_id: "hh_default",
  rev: 0,
  updated_at: 1,
  deleted: 0,
});

describe("buildTransaction", () => {
  it("builds a row the server accepts", () => {
    expect(transactionSchema.safeParse(stamped(buildTransaction(input))).success).toBe(true);
  });

  it("derives the base amount, and says which base it is in", () => {
    const row = buildTransaction(input);
    expect(row.base_amount_minor).toBe(48_500);
    expect(row.fx_base).toBe("UAH");
    expect(row.fx_source).toBe("auto");
    expect(row.fx_estimated).toBe(0);
  });

  it("marks a typed rate as the person's, never as an estimate", () => {
    const row = buildTransaction({ ...input, manual: true, estimated: true });
    expect(row.fx_source).toBe("manual");
    expect(row.fx_estimated).toBe(0);
  });

  it("marks a rate that was guessed, so the nightly reconcile picks it up", () => {
    const row = buildTransaction({ ...input, estimated: true });
    expect(row.fx_source).toBe("estimated");
    expect(row.fx_estimated).toBe(1);
  });

  it("gives a transfer a destination and no category", () => {
    const row = buildTransaction({
      ...input,
      kind: "transfer",
      to: { accountId: "acc_uah", amountMinor: 48_500, currency: "UAH" },
    });
    expect(row.category_id).toBeNull();
    expect(row.to_account_id).toBe("acc_uah");
    expect(row.to_amount_minor).toBe(48_500);
    expect(transactionSchema.safeParse(stamped(row)).success).toBe(true);
  });
});

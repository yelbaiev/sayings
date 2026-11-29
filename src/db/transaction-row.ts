import type { Currency } from "@shared/currency";
import { convertMinor, type TxKind } from "@shared/money";

/**
 * A new or edited transaction row, built in one place.
 *
 * The twenty-odd fields used to be written out by hand at every call site — the entry sheet twice,
 * the quick tiles, the scheduled payments, the importer. A field added in one and forgotten in
 * another is how `fx_base` went missing from rows and a base change later skipped them, and it is
 * the shape every pricing bug here has had. The pricing fields in particular are derived, never
 * passed: the base amount, the flags and the base they are in cannot disagree with the rate.
 */
export interface TransactionInput {
  id: string;
  createdBy: string | null;
  kind: TxKind;
  occurredOn: string;
  accountId: string;
  categoryId: string | null;
  amountMinor: number;
  currency: Currency;
  /** Set for a transfer. */
  to?: { accountId: string; amountMinor: number; currency: string } | null;
  /** The rate into `baseCurrency`, and where it came from. */
  rate: number;
  estimated: boolean;
  /** True when the person typed the rate. It is then theirs, and the nightly reconcile leaves it. */
  manual?: boolean;
  baseCurrency: Currency;
  note?: string | null;
  payee?: string | null;
  splitParentId?: string | null;
  receiptKey?: string | null;
  importHash?: string | null;
}

export function buildTransaction(input: TransactionInput): Record<string, unknown> {
  const manual = input.manual === true;
  const estimated = !manual && input.estimated;

  return {
    id: input.id,
    created_by: input.createdBy,
    kind: input.kind,
    occurred_on: input.occurredOn,
    account_id: input.accountId,
    to_account_id: input.to?.accountId ?? null,
    category_id: input.to ? null : input.categoryId,
    amount_minor: input.amountMinor,
    currency: input.currency,
    to_amount_minor: input.to?.amountMinor ?? null,
    to_currency: input.to?.currency ?? null,
    base_amount_minor: convertMinor(input.amountMinor, input.rate, input.currency, input.baseCurrency),
    fx_rate: input.rate,
    fx_estimated: estimated ? 1 : 0,
    /*
     * Recorded so the nightly reconcile knows what it may touch. A hand-entered rate is the fact for
     * this household — the bank's own figure — and re-pricing it from a reference rate overnight
     * would replace a deliberate correction with an approximation, silently.
     */
    fx_source: manual ? "manual" : estimated ? "estimated" : "auto",
    // What base_amount_minor is in. Without it the server filled in its column default (hryvnia)
    // whatever the base actually was, and a later base change then skipped the row as done.
    fx_base: input.baseCurrency,
    note: input.note ?? null,
    payee: input.payee ?? null,
    tags: null,
    split_parent_id: input.splitParentId ?? null,
    receipt_key: input.receiptKey ?? null,
    import_hash: input.importHash ?? null,
  };
}

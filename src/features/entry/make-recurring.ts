import type { Currency } from "@shared/currency";
import { serialiseTemplate, type QuickTileTemplate } from "@shared/quick-tile";
import type { Transaction } from "@shared/schema";
import { newId, put, type Author } from "~/db/mutations";
import { nextOccurrence } from "~/lib/recurring";

/**
 * Turns a transaction into a monthly schedule.
 *
 * Monthly on the transaction's own day-of-month, because that is what a recurring payment almost
 * always is — rent, a subscription, a standing transfer. Weekly and yearly exist but guessing
 * between them from a single transaction would be a coin flip, so the schedule is created and the
 * toast says where to change it.
 *
 * Transfers cannot become schedules: a template needs a category, and a transfer has none. Returns
 * false for one, having done nothing.
 */
export async function makeRecurring(tx: Transaction, label: string, me: Author): Promise<boolean> {
  if (!tx.category_id) return false;
  const template: QuickTileTemplate = {
    kind: tx.kind === "income" ? "income" : "expense",
    amount_minor: tx.amount_minor,
    currency: tx.currency as Currency,
    category_id: tx.category_id,
    account_id: tx.account_id,
    note: tx.note ?? null,
  };
  const dayOf = Number(tx.occurred_on.slice(8, 10));

  await put(
    "recurring",
    {
      id: newId(),
      label,
      template: serialiseTemplate(template),
      cadence: "monthly",
      day_of: dayOf,
      // Never today: posting it immediately would duplicate the transaction it came from.
      next_on: nextOccurrence(tx.occurred_on, "monthly", dayOf),
      active: 1,
      created_by: me.id,
    } as never,
    me,
  );
  return true;
}

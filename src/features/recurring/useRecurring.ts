import { parseTemplate, type QuickTileTemplate } from "@shared/quick-tile";
import type { Recurring } from "@shared/schema";
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback } from "react";
import { useApp } from "~/app/AppContext";
import { db } from "~/db/dexie";
import { newId, put, putMany, remove } from "~/db/mutations";
import { buildTransaction } from "~/db/transaction-row";
import { rateFor } from "~/lib/fx";
import { catchUp, dueRecurring, isMine, nextOccurrence } from "~/lib/recurring";
import { todayIso } from "~/lib/format";

/**
 * Recurring schedules and the two things you can do with a due one: post it or skip it.
 *
 * Both advance the schedule, so a skipped month does not reappear tomorrow. The transaction
 * template reuses the quick-tile shape — the two are the same idea (a saved intent that becomes a
 * transaction), differing only in what triggers them.
 */
export function useRecurringList(): Recurring[] {
  const { me } = useApp();
  return (
    useLiveQuery(async () => {
      const rows = await db.recurring.toArray();
      return rows
        .filter((r) => r.deleted === 0 && isMine(r, me.id))
        .sort((a, b) => a.next_on.localeCompare(b.next_on));
    }, [me.id]) ?? []
  );
}

export function useDueRecurring(): Recurring[] {
  const all = useRecurringList();
  return dueRecurring(all, todayIso());
}

/**
 * Schedules with a post or skip in progress. A double tap on "Add now" used to post twice: both taps
 * read the same schedule before either had advanced it. Module-level, so the list and the Home
 * prompt — separate hook instances — share it.
 */
const inFlight = new Set<string>();

async function once<T>(id: string, run: () => Promise<T>, busy: T): Promise<T> {
  if (inFlight.has(id)) return busy;
  inFlight.add(id);
  try {
    return await run();
  } finally {
    inFlight.delete(id);
  }
}

export function useRecurringActions() {
  const { me, baseCurrency } = useApp();

  /** Advances the schedule past today so missed periods produce one prompt, not many. */
  const advance = useCallback(
    async (item: Recurring) => {
      const { next } = catchUp(item.next_on, item.cadence, item.day_of, todayIso());
      await put("recurring", { ...item, next_on: next } as never, me);
    },
    [me],
  );

  const postOnce = useCallback(
    async (item: Recurring): Promise<{ transactionId: string } | null> => {
      const template = parseTemplate(item.template) as QuickTileTemplate | null;
      // A schedule whose category or account has gone is skipped rather than writing a row that
      // would fail validation on sync.
      if (!template) {
        await advance(item);
        return null;
      }

      const today = todayIso();
      const fx = await rateFor(template.currency, today, baseCurrency);
      const id = newId();

      /*
       * The entry and the schedule's new date, in one write. As two, a tab closed between them left
       * the payment recorded and the schedule still due — and the next open recorded it again.
       */
      const { next } = catchUp(item.next_on, item.cadence, item.day_of, today);
      await putMany(
        [
          {
            table: "transactions",
            row: buildTransaction({
              id,
              createdBy: me.id,
              kind: template.kind,
              occurredOn: today,
              accountId: template.account_id,
              categoryId: template.category_id,
              amountMinor: template.amount_minor,
              currency: template.currency,
              rate: fx.rate,
              estimated: fx.estimated,
              baseCurrency,
              note: template.note ?? item.label,
            }),
          },
          { table: "recurring", row: { ...item, next_on: next } },
        ],
        me,
      );

      return { transactionId: id };
    },
    [me, advance, baseCurrency],
  );

  const post = useCallback(
    (item: Recurring) => once(item.id, () => postOnce(item), null),
    [postOnce],
  );
  const skip = useCallback(
    (item: Recurring) => once(item.id, () => advance(item), undefined),
    [advance],
  );

  const undoPost = useCallback(
    async (transactionId: string, item: Recurring, previousNextOn: string) => {
      await remove("transactions", transactionId, me);
      // Roll the schedule back too, or an undone post would silently consume the period.
      await put("recurring", { ...item, next_on: previousNextOn } as never, me);
    },
    [me],
  );

  return { post, skip, undoPost, nextOccurrence };
}

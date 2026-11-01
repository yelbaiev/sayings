import { type Currency } from "@shared/currency";
import type { Budget, Category } from "@shared/schema";
import { useMemo, useState } from "react";
import { useApp } from "~/app/AppContext";
import { db } from "~/db/dexie";
import { newId, put, remove } from "~/db/mutations";
import { useCategories } from "~/db/queries";
import { useConvertAtLatest, useToBase } from "~/db/useRates";
import { AmountField } from "~/features/entry/AmountField";
import { monthlyTotal } from "~/lib/budget-engine";
import { formatMoney, formatMonth, monthOf, todayIso } from "~/lib/format";
import { useLiveQuery } from "dexie-react-hooks";
import { Amount, Chip, EmptyState, Field, IconChip, Sheet } from "~/ui";
import { Button } from "~/ui/Button";
import { HoldButton } from "~/ui/HoldButton";
import { cn } from "~/lib/cn";
import { HINT, LIST, PAGE, PAGE_TITLE, ROW, ROW_SUB, ROW_TITLE } from "~/ui/recipes";

/**
 * The list of monthly limits, their total, and each in the other household currencies.
 *
 * This page used to be a dashboard — a month stepper, spent/limit bars, "over by", carried-over
 * amounts. Spending against a budget now lives in Reports, beside the rest of the month's
 * figures, so this is where limits are *set*: category, amount, done. Two places showing the same
 * comparison in two different ways was the complexity.
 */
export function BudgetsPage() {
  const { t, locale, baseCurrency, enabledCurrencies } = useApp();
  const toBase = useToBase(baseCurrency);
  // Every household currency, base first. Household-wide rather than the per-device second
  // currency, so either partner reads the same figures on any phone.
  const currencies = [...new Set([baseCurrency, ...enabledCurrencies])];
  const convert = useConvertAtLatest(baseCurrency);
  const categories = useCategories("expense");
  const budgets = useLiveQuery(async () => db.budgets.toArray());
  const [editing, setEditing] = useState<Budget | "new" | null>(null);

  // In the categories' own order, so the list reads like the category picker.
  const rows = useMemo(() => {
    const order = new Map(categories.map((c, index) => [c.id, index]));
    return (budgets ?? [])
      .filter((b) => b.deleted === 0 && order.has(b.category_id))
      .sort(
        (a, b) =>
          order.get(a.category_id)! - order.get(b.category_id)! ||
          (a.period_month ?? "").localeCompare(b.period_month ?? ""),
      )
      .map((budget) => ({
        budget,
        category: categories.find((c) => c.id === budget.category_id)!,
      }));
  }, [budgets, categories]);

  /*
   * What all the limits add up to this month, in the main currency, with the other household
   * currencies under it. Counted per category, so an older one-month limit replaces the standing
   * one for its month rather than adding to it.
   */
  const month = monthOf(todayIso());
  const total = useMemo(
    () =>
      monthlyTotal(
        rows.map((row) => row.budget),
        categories.map((c) => c.id),
        month,
        toBase,
      ),
    [rows, categories, month, toBase],
  );

  return (
    <div className={PAGE}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h1 className={cn(PAGE_TITLE, "mb-0")}>{t("budgets.title")}</h1>
        <Button variant="primary" size="sm" onClick={() => setEditing("new")}>
          {t("budgets.add")}
        </Button>
      </div>
      <p className={cn(HINT, "mb-4")}>{t("budgets.hint")}</p>

      {rows.length > 0 && (
        <div className="mb-4 flex items-start justify-between gap-3">
          <span className="min-w-0">
            <span className={ROW_TITLE}>{t("budgets.total")}</span>
            <span className={ROW_SUB}>
              {total.unconverted > 0
                ? t("budgets.totalMissing", { count: total.unconverted })
                : formatMonth(month, locale)}
            </span>
          </span>
          <span className="text-right">
            <Amount minor={total.total} currency={baseCurrency} tone="neutral" />
            <Converted
              minor={total.total}
              from={baseCurrency}
              currencies={currencies}
              convert={convert}
            />
          </span>
        </div>
      )}

      {rows.length === 0 ? (
        <EmptyState icon="🎯" message={t("budgets.empty")} />
      ) : (
        <div className={LIST}>
          {rows.map(({ budget, category }) => (
            <button
              key={budget.id}
              type="button"
              className={cn(ROW, "hover:bg-accent active:bg-accent")}
              onClick={() => setEditing(budget)}
            >
              <IconChip icon={category.icon} color={category.color} />
              <span className="min-w-0 flex-1">
                <span className={ROW_TITLE}>{category.name}</span>
                {/* Older one-month limits still exist; they say which month they are for. */}
                {budget.period_month && (
                  <span className={ROW_SUB}>
                    {t("budgets.onlyMonth", {
                      month: formatMonth(budget.period_month, locale),
                    })}
                  </span>
                )}
              </span>
              <span className="text-right">
                <Amount
                  minor={budget.amount_minor}
                  currency={budget.currency as Currency}
                  tone="neutral"
                />
                <Converted
                  minor={budget.amount_minor}
                  from={budget.currency as Currency}
                  currencies={currencies}
                  convert={convert}
                />
              </span>
            </button>
          ))}
        </div>
      )}

      {editing && (
        <BudgetSheet
          budget={editing === "new" ? undefined : editing}
          categories={categories}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/**
 * An amount in each of the other household currencies at today's rate, one "≈" line apiece — under
 * a limit, so a hryvnia limit also reads in euros and a euro one in hryvnias. A currency with no
 * rate yet is skipped rather than shown as zero.
 */
function Converted({
  minor,
  from,
  currencies,
  convert,
}: {
  minor: number;
  from: Currency;
  currencies: Currency[];
  // Passed in, so a long list shares one rates query instead of opening one per row.
  convert: (minor: number, from: Currency, to: Currency) => number | null;
}) {
  const { locale } = useApp();
  return currencies
    .filter((c) => c !== from)
    .map((currency) => {
      const converted = convert(minor, from, currency);
      return (
        converted !== null && (
          <span key={currency} className="sensitive block text-xs text-muted-foreground">
            ≈ {formatMoney(converted, currency, locale)}
          </span>
        )
      );
    });
}

function BudgetSheet({
  budget,
  categories,
  onClose,
}: {
  budget?: Budget | undefined;
  // Passed in rather than queried: a sheet's first render happens before its own Dexie query
  // resolves, so a useState initialiser reading it would see an empty list.
  categories: Category[];
  onClose: () => void;
}) {
  const { t, me, locale, baseCurrency, enabledCurrencies } = useApp();
  const convert = useConvertAtLatest(baseCurrency);

  /*
   * Every household currency, base first, and — when editing — whatever the budget is already in,
   * so a limit set in a currency since switched off can still be saved as it is. Household-wide
   * rather than the per-device second currency, so both partners get the same choice.
   */
  const currencies = [
    ...new Set(
      [baseCurrency, ...enabledCurrencies, budget?.currency as Currency | undefined].filter(
        (c): c is Currency => !!c,
      ),
    ),
  ];
  const [currency, setCurrency] = useState<Currency>(
    (budget?.currency as Currency | undefined) ?? baseCurrency,
  );

  const [categoryId, setCategoryId] = useState(budget?.category_id ?? categories[0]?.id ?? "");
  const [amountMinor, setAmountMinor] = useState<number | null>(budget?.amount_minor ?? null);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    // The pad cannot produce anything unparseable, so the try/catch the text input needed is gone.
    const minor = amountMinor ?? 0;
    if (minor <= 0 || !categoryId) {
      setError(t("entry.needAmount"));
      return;
    }

    await put(
      "budgets",
      {
        id: budget?.id ?? newId(),
        category_id: categoryId,
        // Every limit is a standing monthly one now. An older one-month limit keeps its month
        // when edited, so changing its amount does not quietly turn it into every month.
        period_month: budget?.period_month ?? null,
        amount_minor: minor,
        currency,
        // Carry-over is gone: Reports compare each month with its own limit.
        rollover: 0,
      } as never,
      me,
    );
    onClose();
  }

  return (
    <Sheet title={t("budgets.add")} onClose={onClose}>
      {/* Fields in a sheet stack with a gap now that the legacy .field margin is gone. */}
      <Field label={t("entry.category")}>
        <select value={categoryId} onChange={(event) => setCategoryId(event.target.value)}>
          {categories.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name}
            </option>
          ))}
        </select>
      </Field>

      {/* Only offered when there is a choice: a household with one currency never sees this. */}
      {currencies.length > 1 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {currencies.map((option) => (
            <Chip key={option} active={currency === option} onClick={() => setCurrency(option)}>
              {option}
            </Chip>
          ))}
        </div>
      )}

      <Field label={t("budgets.limit")}>
        {/* A budget is said as arithmetic more often than as a figure — "1200 a week times four" —
            which is exactly what the pad is for. */}
        <AmountField
          valueMinor={amountMinor}
          currency={currency}
          onChange={setAmountMinor}
          label={t("budgets.limit")}
          autoFocus
        />
      </Field>

      {/* The limit in every other household currency as it is typed, so either can be the one
          entered. Only a missing rate *to the base* matters: that one keeps it out of the total. */}
      {currencies.length > 1 && amountMinor !== null && amountMinor > 0 && (
        <p className="sensitive mt-1.5 text-xs text-muted-foreground">
          {(() => {
            if (convert(amountMinor, currency, baseCurrency) === null) {
              return t("budgets.noRate", { currency });
            }
            const others = currencies
              .filter((c) => c !== currency)
              .flatMap((c) => {
                const converted = convert(amountMinor, currency, c);
                return converted === null ? [] : [formatMoney(converted, c, locale)];
              });
            return t("budgets.inBase", { amount: others.join(" · ") });
          })()}
        </p>
      )}

      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}

      <Button variant="primary" block layoutClassName="mt-4" onClick={() => void save()}>
        {t("common.save")}
      </Button>

      {budget && (
        <HoldButton
          block
          layoutClassName="mt-2"
          onConfirm={() => void remove("budgets", budget.id, me).then(onClose)}
        >
          {t("common.delete")}
        </HoldButton>
      )}
    </Sheet>
  );
}

import type { Currency } from "@shared/currency";
import type { TxKind } from "@shared/money";
import { useApp } from "~/app/AppContext";
import { formatExpression, isEmpty, type Expression } from "~/lib/calc";
import { cn } from "~/lib/cn";
import { formatMoney } from "~/lib/format";

/**
 * The amount block: what it costs the household, above what it costs in the account's own
 * currency.
 *
 * The converted figure sits *above* rather than in a field of its own. It is the same fact the
 * rate is, said in the only unit anyone reasons about — and as a line above the number it needs
 * no label, no row, and no explanation. Tapping it opens the rate, which is where the small
 * number came from; that is a far better home for the control than a permanent field, because
 * the rate is worth correcting perhaps twice a year and worth *seeing* every time.
 */
export function AmountDisplay({
  kind,
  expression,
  currency,
  convertedMinor,
  rateEdited,
  keypadOpen,
  onOpenKeypad,
  onOpenRate,
}: {
  kind: TxKind;
  expression: Expression;
  currency: Currency;
  /** The amount in the household's base currency, at the rate in force. */
  convertedMinor: number;
  /** Whether that rate was typed by hand. */
  rateEdited: boolean;
  keypadOpen: boolean;
  onOpenKeypad: () => void;
  onOpenRate: () => void;
}) {
  const { t, locale, baseCurrency } = useApp();

  /*
   * The amount line: the expression as typed, or the figure once there is only a figure.
   *
   * Empty while the pad is open and nothing has been keyed. A `0` sitting in an active field is a
   * value the field does not have — it reads as an amount already entered, and the first digit
   * then looks like it replaced something rather than like it was the first thing typed. Closed
   * and empty, the `0` comes back: a blank field with no keypad under it looks broken.
   */
  const amountText =
    isEmpty(expression) && keypadOpen ? "" : formatExpression(expression, currency, locale);
  /*
   * The figure shrinks rather than clipping, the way a calculator's does. A receipt of three or
   * four terms is longer than any single amount, and losing the end of it — which is the part
   * being typed — would be worse than losing a few points of type size.
   */
  const amountSize =
    amountText.length <= 12
      ? "text-[32px]"
      : amountText.length <= 18
        ? "text-[26px]"
        : amountText.length <= 26
          ? "text-[20px]"
          : "text-[17px]";

  return (
    <div className="mt-3">
      {currency !== baseCurrency && (
        <button
          type="button"
          data-slot="converted-amount"
          className="block px-3 pb-0.5 text-xs tabular-nums text-muted-foreground hover:text-foreground active:opacity-70"
          onClick={onOpenRate}
        >
          {formatMoney(convertedMinor, baseCurrency, locale, { cents: true })}
          {rateEdited && (
            <span className="ml-0.5" title={t("entry.rateEdited")} aria-hidden>
              ✎
            </span>
          )}
        </button>
      )}

      {/* No currency badge beside the field: the symbol inside the amount already says it, and the
          same fact twice on one line reads as two facts. The account row below is where the
          currency is *chosen*, via the account. */}
      <div className="flex items-stretch gap-2">
        {/* The amount doubles as the control that summons the keypad, so there is one obvious
            place to tap rather than a separate affordance. */}
        <button
          type="button"
          className={cn(
            // Centred, not baseline-aligned: the figure changes type size as the expression grows.
            "flex min-h-14 w-full items-center justify-start gap-2 rounded-lg border px-3 py-2.5",
            keypadOpen ? "border-primary bg-secondary" : "border-border bg-card",
          )}
          onClick={onOpenKeypad}
          aria-expanded={keypadOpen}
          aria-label={t("entry.amount")}
        >
          {/*
            One line, showing exactly what was keyed: `120 + 45,5` while an expression is open,
            the result once `=` closes it. Two things were wrong with showing the running total
            here instead. The number in the biggest type on screen was one nobody had typed —
            `120 + 45` drew as 165 — and, because it was a *number*, anything typed that did not
            change it was invisible: `45`, `45,` and `45,0` were all `45`, so the decimal key
            looked broken until a second fraction digit arrived.
          */}
          {/* Equal-width digits, unlike other figures this size. This one changes under the
              finger — every keypress rewrites it — and proportional digits make it jitter
              sideways as 1s and 8s trade places. Alignment here is against its own previous
              frame. */}
          <span
            className={cn(
              "sensitive block min-w-0 flex-1 truncate text-left font-bold tabular-nums tracking-tight",
              amountSize,
              kind === "expense" && "text-expense",
              kind === "income" && "text-income",
              kind === "transfer" && "text-transfer",
            )}
            aria-live="polite"
          >
            {amountText}
          </span>
        </button>
      </div>
    </div>
  );
}

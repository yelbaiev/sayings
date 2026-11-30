import type { Currency } from "@shared/currency";
import type { Account } from "@shared/schema";
import { useApp } from "~/app/AppContext";
import { cn } from "~/lib/cn";
import { Amount } from "~/ui";
import { CARD } from "~/ui/recipes";
import { AmountField } from "./AmountField";
import { EntryRow } from "./EntryRow";

/**
 * Where a transfer goes, and — when the two accounts hold different currencies — how much arrives.
 *
 * Cross-currency transfers take both legs explicitly rather than deriving the second from a rate,
 * so neither balance inherits a rounding error.
 */
export function TransferDestination({
  toAccount,
  crossCurrency,
  toAmountMinor,
  onAmountChange,
  onPick,
}: {
  toAccount: Account | undefined;
  crossCurrency: boolean;
  toAmountMinor: number | null;
  onAmountChange: (minor: number | null) => void;
  onPick: () => void;
}) {
  const { t } = useApp();
  return (
    <>
      <EntryRow
        icon={toAccount?.icon ?? "🏦"}
        color={toAccount?.color}
        label={t("entry.to")}
        value={toAccount?.name}
        placeholder={t("entry.to")}
        onClick={onPick}
      />

      {crossCurrency && toAccount && (
        <div className={cn(CARD, "mt-3")}>
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">
              {toAccount.name} {t("entry.receives")}
            </span>
            <Amount
              minor={toAmountMinor ?? 0}
              currency={toAccount.currency as Currency}
              tone="income"
              cents
            />
          </div>
          {/*
            The pad, not a text field. This leg used to take digits through a raw input that
            stripped anything but `[\d.,]` straight into an expression's `current` — no arithmetic,
            no grouping, and the only amount in the app whose display disagreed with the one
            directly above it.
          */}
          <div className="mt-2">
            <AmountField
              valueMinor={toAmountMinor}
              currency={toAccount.currency as Currency}
              onChange={onAmountChange}
              label={`${toAccount.name} ${t("entry.amount")}`}
            />
          </div>
        </div>
      )}
    </>
  );
}

import type { TxKind } from "@shared/money";
import { useApp } from "~/app/AppContext";
import { cn } from "~/lib/cn";

/**
 * The kind switch, rendered as the entry sheet's title.
 *
 * It is what the dialog is about, so a separate heading saying "New transaction" above it was the
 * same information twice — and it cost a row on a form that has to fit above the keypad.
 *
 * `onChange` is called for a real change only: tapping the current kind used to clear the category.
 */
export function KindSwitch({ kind, onChange }: { kind: TxKind; onChange: (kind: TxKind) => void }) {
  const { t } = useApp();
  return (
    <div
      className="mr-2 flex min-w-0 flex-1 rounded-lg bg-muted p-1"
      role="group"
      aria-label={t("entry.kind")}
    >
      {(["expense", "income", "transfer"] as TxKind[]).map((option) => (
        <button
          key={option}
          type="button"
          className={cn(
            "min-h-9 min-w-0 flex-1 truncate rounded-md text-sm font-medium text-muted-foreground",
            kind === option && "bg-background text-foreground shadow-sm",
          )}
          aria-pressed={kind === option}
          onClick={() => {
            if (option !== kind) onChange(option);
          }}
        >
          {t(`kind.${option}`)}
        </button>
      ))}
    </div>
  );
}

import type { Minor } from "@shared/money";
import { useApp } from "~/app/AppContext";
import { cn } from "~/lib/cn";
import { formatMonthShort } from "~/lib/format";

export interface PeriodBar {
  period: string;
  value: Minor;
}

/**
 * The strip of months under a report: how big each was, and which one is being read.
 *
 * It is a control before it is a chart — the way to move between months without stepping through
 * them one arrow at a time — so the selected column is filled and the rest are a track. Nine of
 * them, ending at the selected month, which is as many as fit under a thumb at phone width.
 */
export function PeriodStrip({
  bars,
  selected,
  onSelect,
  tone,
}: {
  bars: PeriodBar[];
  selected: string;
  onSelect: (period: string) => void;
  tone: "expense" | "income";
}) {
  const { locale } = useApp();
  const max = Math.max(...bars.map((bar) => bar.value), 1);

  return (
    <div className="flex items-end gap-1">
      {bars.map((bar) => {
        const isSelected = bar.period === selected;
        return (
          <button
            key={bar.period}
            type="button"
            className="min-w-0 flex-1"
            onClick={() => onSelect(bar.period)}
            aria-pressed={isSelected}
          >
            <span className="flex h-12 w-full items-end rounded-sm bg-muted">
              {/* Every month in the colour of what it measures, the chosen one at full strength.
                  Grey columns with one coloured said "buttons, one of them on"; this says "spending,
                  and this is the month you are reading". */}
              <span
                className={cn(
                  "sensitive block w-full rounded-sm",
                  tone === "income" ? "bg-income" : "bg-expense",
                  !isSelected && "opacity-30",
                )}
                // eslint-disable-next-line no-restricted-syntax -- the bar's height is its value
                style={{ height: `${Math.max(6, (bar.value / max) * 100)}%` }}
              />
            </span>
            <span
              className={cn(
                "mt-1 block truncate text-[10px]",
                isSelected ? "font-semibold text-foreground" : "text-muted-foreground",
              )}
            >
              {formatMonthShort(bar.period, locale)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

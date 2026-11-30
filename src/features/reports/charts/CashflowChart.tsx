import type { Currency } from "@shared/currency";
import type { Minor } from "@shared/money";
import { useApp } from "~/app/AppContext";
import { formatAmount, formatMonthShort } from "~/lib/format";
import { Amount, SecondaryAmount } from "~/ui";
import { useWidth, useScrub, ChartFrame, Legend, columnPath } from "./shared";

export interface CashflowSeriesPoint {
  period: string;
  income: Minor;
  expenses: Minor;
  net: Minor;
}

/**
 * Income above the line, expense below it, month by month.
 *
 * The one question the tables answer badly: whether the household is spending more than it earns,
 * and whether that is getting worse. Reading it off the matrix means comparing two numbers across
 * twelve columns.
 *
 * Both sides share one scale — the same money per pixel above and below — so the columns can be
 * compared by eye. Two scales would let a small surplus look like a large one.
 */
export function CashflowChart({
  points,
  currency,
}: {
  points: CashflowSeriesPoint[];
  currency: Currency;
}) {
  const { t, locale } = useApp();
  const [container, width] = useWidth();
  const slotWidth = points.length > 0 ? width / points.length : width;
  const { active, handlers } = useScrub(points.length, (x) => Math.floor(x / slotWidth));

  const height = 152;
  const axis = 16; // room under the plot for the period labels
  const label = 12; // headroom top and bottom, so a direct label is never clipped by the frame
  const plot = height - axis - label * 2;
  /* The 2px surface gap, split across the baseline. Without it a month's two columns meet and read
     as one bar crossing the line, and the baseline itself disappears behind them. */
  const gap = 1;

  // Hooks first, then the guard: a period range is never empty in practice, and an early return
  // above a hook would change their order between renders.
  if (points.length === 0) return null;

  const maxIncome = Math.max(...points.map((p) => p.income), 0);
  const maxExpense = Math.max(...points.map((p) => p.expenses), 0);
  const span = maxIncome + maxExpense || 1;
  const zeroY = label + (maxIncome / span) * plot;

  const slot = slotWidth;
  // ≤24px thick, and never filling the slot: the leftover is the 2px surface gap and then air.
  const barWidth = Math.max(3, Math.min(10, slot / 2 - 1));

  const shown = active !== null ? points[active] : undefined;

  const table = (
    <table className="matrix">
      <thead>
        <tr>
          <th>{t("reports.month")}</th>
          <th>{t("kind.income")}</th>
          <th>{t("kind.expense")}</th>
          <th>{t("reports.profit")}</th>
        </tr>
      </thead>
      <tbody>
        {points.map((point) => (
          <tr key={point.period}>
            <td>{formatMonthShort(point.period, locale)}</td>
            <td className="sensitive tabular-nums">{formatAmount(point.income, currency, locale)}</td>
            <td className="sensitive tabular-nums">{formatAmount(point.expenses, currency, locale)}</td>
            <td className="sensitive tabular-nums">{formatAmount(point.net, currency, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartFrame
      title={t("reports.cashflow")}
      containerRef={container}
      legend={
        <Legend
          items={[
            { color: "var(--income)", label: t("kind.income") },
            { color: "var(--expense)", label: t("kind.expense") },
          ]}
        />
      }
      readout={
        /*
         * The month's figures, at the size of the thing they are.
         *
         * They were set in the same 12px muted grey as an axis label, which put the chart's whole
         * answer — did this month end up or down — below the legend in reading order and below the
         * period names in weight. The net leads, coloured by direction like every other amount in
         * the app; what came in and what went out sit under it as its parts.
         *
         * Always present, defaulting to the latest month: rendering it only while a finger was down
         * made the plot jump 16px away from the point being aimed at.
         */
        (() => {
          const point = shown ?? points[points.length - 1]!;
          return (
            <div role="status" aria-live="polite">
              <Amount
                minor={point.net}
                currency={currency}
                tone={point.net < 0 ? "expense" : "income"}
                size="hero"
                signed
              />
              <SecondaryAmount minor={point.net} />
              <span className="block text-xs text-muted-foreground">
                {formatMonthShort(point.period, locale)} ·{" "}
                <span className="sensitive">
                  +{formatAmount(point.income, currency, locale)} · −
                  {formatAmount(point.expenses, currency, locale)}
                </span>
              </span>
            </div>
          );
        })()
      }
      table={table}
    >
      <svg
        className="sensitive block w-full touch-pan-y"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={t("reports.cashflow")}
        {...handlers}
      >
        {/* Behind the columns: the month under the finger, so the readout above is not the only
            thing that says which one is being read. */}
        {active !== null && (
          <rect
            className="chart-cursor"
            x={active * slot}
            y={0}
            width={slot}
            height={height - axis}
            rx={4}
            fill="var(--border)"
            opacity={0.5}
          />
        )}

        {/* The baseline. Solid hairline, one step off the surface — it is the thing both series are
            measured from, not decoration. */}
        <line x1={0} y1={zeroY} x2={width} y2={zeroY} stroke="var(--border)" strokeWidth={1} />

        {points.map((point, index) => {
          const centre = index * slot + slot / 2;
          const x = centre - barWidth / 2;
          const up = (point.income / span) * plot;
          const down = (point.expenses / span) * plot;

          return (
            <g key={point.period}>
              {point.income > 0 && (
                <path d={columnPath(x, barWidth, zeroY - gap, up, true)} fill="var(--income)" />
              )}
              {point.expenses > 0 && (
                <path d={columnPath(x, barWidth, zeroY + gap, down, false)} fill="var(--expense)" />
              )}
            </g>
          );
        })}

        {/*
          Two direct labels, not sixteen: the largest month on each side. A number over every column
          is unreadable at this width, and the axis, the readout and the table carry the rest.
        */}
        {[
          { value: maxIncome, index: points.findIndex((p) => p.income === maxIncome), up: true },
          { value: maxExpense, index: points.findIndex((p) => p.expenses === maxExpense), up: false },
        ]
          .filter((peak) => peak.value > 0 && peak.index >= 0)
          .map((peak) => {
            const centre = peak.index * slot + slot / 2;
            const size = (peak.value / span) * plot;
            // Anchored inward at the edges, so a wide figure cannot overflow the plot.
            const anchor = centre < 40 ? "start" : centre > width - 40 ? "end" : "middle";
            const x = anchor === "start" ? 0 : anchor === "end" ? width : centre;
            return (
              <text
                key={peak.up ? "in" : "out"}
                x={x}
                y={peak.up ? zeroY - gap - size - 4 : zeroY + gap + size + 10}
                textAnchor={anchor}
                className="fill-muted-foreground text-[10px]"
              >
                {formatAmount(peak.value, currency, locale)}
              </text>
            );
          })}

        {/* First and last period only. Twelve labels along a phone's width is a smear, and the
            readout above names whichever column is being touched. */}
        {points.length > 0 && (
          <>
            <text x={0} y={height - 4} className="fill-muted-foreground text-[10px]">
              {formatMonthShort(points[0]!.period, locale)}
            </text>
            <text
              x={width}
              y={height - 4}
              textAnchor="end"
              className="fill-muted-foreground text-[10px]"
            >
              {formatMonthShort(points[points.length - 1]!.period, locale)}
            </text>
          </>
        )}
      </svg>
    </ChartFrame>
  );
}

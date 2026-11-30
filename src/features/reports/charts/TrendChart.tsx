import type { Currency } from "@shared/currency";
import type { Minor } from "@shared/money";
import { useApp } from "~/app/AppContext";
import { cn } from "~/lib/cn";
import { formatAmount, formatMoney, formatMonthShort } from "~/lib/format";
import { Amount, SecondaryAmount } from "~/ui";
import { useWidth, useScrub, ChartFrame, smoothPath } from "./shared";

export interface TrendSeriesPoint {
  period: string;
  total: Minor;
}

/**
 * Net worth over time.
 *
 * A single series, so no legend: the title says what is plotted, and a box with one swatch in it
 * would only restate the title.
 *
 * The line this replaced had three faults worth naming, because each is easy to write again. It
 * scaled with `preserveAspectRatio="none"`, which stretched its 2px stroke into whatever the
 * container width made of it. It pinned the floor of its scale to zero, so a household always in
 * the black got a line hugging the top of an empty box and two screenshots of different months
 * could not be compared. And it carried no `sensitive` class, so privacy mode blurred the figure
 * above it and left the shape of the household's savings drawn in full.
 */
export function TrendChart({
  points,
  currency,
  title,
}: {
  points: TrendSeriesPoint[];
  currency: Currency;
  title: string;
}) {
  const { t, locale } = useApp();
  const [container, width] = useWidth();

  const height = 132;
  const axis = 16;
  const plot = height - axis;
  const inset = 6; // room for the end marker's ring, which would otherwise be clipped

  /* Nearest point, not the band it fell in: on a line the reader is aiming at a vertex, and
     rounding to the closest one means the marker lands where the eye already is. */
  const step = points.length > 1 ? (width - inset * 2) / (points.length - 1) : width;
  const { active, handlers } = useScrub(points.length, (x) => Math.round((x - inset) / step));

  if (points.length === 0) return null;

  const values = points.map((point) => point.total);
  /*
   * Scaled to the data, with zero included only when the data is near it.
   *
   * Forcing zero into the range flattens a line whose whole story is a slow climb from 400k to
   * 480k. Excluding it always would let a fall through zero pass unmarked, which is the one level
   * on this chart that means something.
   */
  const dataMin = Math.min(...values);
  const dataMax = Math.max(...values);
  const includeZero = dataMin > 0 && dataMin < dataMax * 0.25;
  const low = Math.min(dataMin, includeZero || dataMin < 0 ? 0 : dataMin);
  const high = Math.max(dataMax, 0);
  const span = high - low || 1;

  const xOf = (index: number) =>
    points.length === 1 ? width / 2 : inset + (index / (points.length - 1)) * (width - inset * 2);
  const yOf = (value: Minor) => inset + (1 - (value - low) / span) * (plot - inset * 2);

  const plotted = points.map((point, i) => ({ x: xOf(i), y: yOf(point.total) }));
  const path = smoothPath(plotted);
  /* A wash under the curve, at the tenth-opacity the mark spec allows. It is what makes the line
     read as a quantity rather than as a squiggle, and it is where the eye goes while scrubbing. */
  const area =
    plotted.length > 1
      ? `${path} L${plotted[plotted.length - 1]!.x},${plot} L${plotted[0]!.x},${plot} Z`
      : "";
  const last = points[points.length - 1];
  const shown = active !== null ? points[active] : undefined;
  const zeroInside = low < 0 && high > 0;
  const delta = ((shown ?? last)?.total ?? 0) - (points[0]?.total ?? 0);

  const table = (
    <table className="matrix">
      <thead>
        <tr>
          <th>{t("reports.month")}</th>
          <th>{title}</th>
        </tr>
      </thead>
      <tbody>
        {points.map((point) => (
          <tr key={point.period}>
            <td>{formatMonthShort(point.period, locale)}</td>
            <td className="sensitive tabular-nums">{formatAmount(point.total, currency, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartFrame
      title={title}
      containerRef={container}
      readout={
        /*
         * The figure, not only the shape. A single current value with a trend behind it is a stat
         * tile before it is a chart — the number is what gets read, and the line is what puts it in
         * context. Touching a period swaps the figure for that month's rather than adding a second
         * number beside it, so there is only ever one to read.
         */
        <div role="status" aria-live="polite">
          <Amount
            minor={(shown ?? last)?.total ?? 0}
            currency={currency}
            tone="neutral"
            size="hero"
          />
          <SecondaryAmount minor={(shown ?? last)?.total ?? 0} />
          {/*
            The change since the start of the range, beside the month. Scrubbing a net-worth line is
            rarely about the figure on its own — it is about whether it is above or below where the
            year began, which is a subtraction nobody should be doing in their head.
          */}
          <span className="block text-xs text-muted-foreground">
            {formatMonthShort((shown ?? last)?.period ?? "", locale)}
            {delta !== 0 && (
              <>
                {" · "}
                <span className={cn("sensitive", delta > 0 ? "text-income" : "text-expense")}>
                  {formatMoney(delta, currency, locale, { signed: true })}
                </span>
              </>
            )}
          </span>
        </div>
      }
      table={table}
    >
      <svg
        className="sensitive block w-full touch-pan-y"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={title}
        {...handlers}
      >
        {zeroInside && (
          <line
            x1={0}
            y1={yOf(0)}
            x2={width}
            y2={yOf(0)}
            stroke="var(--border)"
            strokeWidth={1}
          />
        )}

        {area && (
          <>
            {/* The wash fades out downward rather than ending on a hard horizontal edge, which
                reads as a second baseline the chart does not have. */}
            <defs>
              <linearGradient id="net-worth-wash" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--transfer)" stopOpacity={0.16} />
                <stop offset="100%" stopColor="var(--transfer)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <path d={area} fill="url(#net-worth-wash)" />
          </>
        )}

        {/* The finger's position: a hairline down the plot and a marker on the curve. Both ride a
            translate so they glide between months instead of teleporting — see .chart-cursor. */}
        {active !== null && shown && (
          <line
            className="chart-cursor"
            x1={xOf(active)}
            y1={0}
            x2={xOf(active)}
            y2={plot}
            stroke="var(--border)"
            strokeWidth={1}
          />
        )}

        <path
          d={path}
          fill="none"
          stroke="var(--transfer)"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {active !== null && shown && (
          <circle
            className="chart-cursor"
            cx={xOf(active)}
            cy={yOf(shown.total)}
            r={5}
            fill="var(--transfer)"
            stroke="var(--card)"
            strokeWidth={2}
          />
        )}

        {/* The end marker, with a 2px ring in the surface colour so it stays legible where it sits
            on the line. */}
        {last && (
          <circle
            cx={xOf(points.length - 1)}
            cy={yOf(last.total)}
            r={4}
            fill="var(--transfer)"
            stroke="var(--card)"
            strokeWidth={2}
          />
        )}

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

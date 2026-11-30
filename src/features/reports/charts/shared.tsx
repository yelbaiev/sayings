import { useEffect, useRef, useState, type ReactNode } from "react";
import { useApp } from "~/app/AppContext";
import { CARD, SECTION_TITLE } from "~/ui/recipes";

/**
 * The two charts the reports need, drawn by hand in SVG.
 *
 * No charting library, and not for novelty: recharts is around 100 kB for what is here a polyline
 * and a column of rectangles, this app bundles every asset locally, and a new runtime dependency
 * has to earn its place. What a library would have given for free is instead written down —
 * geometry in real pixels, a hit target per period, a table twin — and that list is short.
 *
 * Three rules the rest of the file exists to keep:
 *
 * 1. **Every figure is `sensitive`.** Privacy mode blurs amounts so the screen can be shown to
 *    someone else, and the shape of a net-worth line says as much as the number at the end of it.
 *    The chart this replaced left its plot crisp while the figure above it blurred.
 * 2. **Colour is never the only thing carrying meaning.** This app draws income green and expense
 *    red everywhere, and that pair is close to invisible under deuteranopia — measured, not
 *    guessed: ΔE 4.7 in OKLab, where 8 is the floor. So income sits above a baseline and expense
 *    below it, the legend spells both out, and the table twin has words. Someone who sees no
 *    colour at all reads these charts exactly as well.
 * 3. **The tooltip never gates a value.** Tapping a period reads it out, and everything is also in
 *    the table behind the toggle.
 */

/* The plot's real width in pixels. Geometry in a scaled viewBox distorts: a column's width and its
   rounded cap stretch with the container, and `preserveAspectRatio="none"` — what the old net-worth
   line used — stretched its 2px stroke along with them. */
export function useWidth(fallback = 320): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(fallback);

  useEffect(() => {
    const element = ref.current;
    // jsdom has no ResizeObserver, and neither does an old browser worth not crashing on.
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry?.contentRect.width ?? 0;
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return [ref, width];
}

/**
 * Turns a pointer anywhere over the plot into an index, and keeps delivering while a finger moves.
 *
 * Two details make the difference between tapping and scrubbing on a phone. The pointer is
 * *captured* on the way down, so a finger that slides past the edge of the chart — or off it
 * entirely — keeps reporting instead of stopping at the boundary. And `touch-action: pan-y` on the
 * plot leaves the vertical axis to the browser, so the page still scrolls under a finger that
 * started on the chart while the horizontal axis belongs to us. It is the same division the swipe
 * rows use.
 */
export function useScrub(count: number, indexAt: (x: number) => number) {
  const [active, setActive] = useState<number | null>(null);

  const read = (event: React.PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    // jsdom reports a zero-width box; falling back to raw coordinates keeps the maths meaningful
    // in tests instead of dividing by nothing.
    const scale = box.width > 0 ? event.currentTarget.viewBox.baseVal.width / box.width : 1;
    const x = (event.clientX - box.left) * scale;
    setActive(Math.max(0, Math.min(count - 1, indexAt(x))));
  };

  return {
    active,
    clear: () => setActive(null),
    handlers: {
      /* The same readings by keyboard, which is the only way a chart driven by pointer position is
         reachable without one. Arrow keys walk the series; Home and End jump to its ends. */
      tabIndex: 0,
      onKeyDown: (event: React.KeyboardEvent<SVGSVGElement>) => {
        const step =
          event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (step === 0 && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        setActive((current) => {
          if (event.key === "Home") return 0;
          if (event.key === "End") return count - 1;
          const from = current ?? (step > 0 ? -1 : count);
          return Math.max(0, Math.min(count - 1, from + step));
        });
      },
      onBlur: () => setActive(null),
      onPointerDown: (event: React.PointerEvent<SVGSVGElement>) => {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        read(event);
      },
      onPointerMove: (event: React.PointerEvent<SVGSVGElement>) => read(event),
      onPointerUp: (event: React.PointerEvent<SVGSVGElement>) => {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      },
      // A mouse leaving puts the chart back to its resting state; a finger lifting does not, because
      // the reason to lift it is to read what is under it.
      onPointerLeave: (event: React.PointerEvent<SVGSVGElement>) => {
        if (event.pointerType === "mouse") setActive(null);
      },
    },
  };
}

/** Title, an optional readout, the plot, and the table twin behind a toggle. */
export function ChartFrame({
  title,
  readout,
  legend,
  table,
  children,
  containerRef,
}: {
  title: string;
  readout?: ReactNode;
  legend?: ReactNode;
  table: ReactNode;
  children: ReactNode;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { t } = useApp();
  const [showTable, setShowTable] = useState(false);

  return (
    <div className={CARD}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className={SECTION_TITLE}>{title}</div>
          {readout}
        </div>
        <button
          type="button"
          className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => setShowTable((v) => !v)}
          aria-expanded={showTable}
        >
          {showTable ? t("reports.hideTable") : t("reports.showTable")}
        </button>
      </div>

      {legend}

      <div ref={containerRef} className="mt-2 w-full">
        {children}
      </div>

      {showTable && <div className="mt-3 overflow-x-auto">{table}</div>}
    </div>
  );
}

export function Legend({ items }: { items: { color: string; label: string }[] }) {
  return (
    <div className="mt-1 flex flex-wrap gap-3">
      {items.map((item) => (
        <span key={item.label} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {/* The swatch carries the identity; the label stays in text ink, because a light hue is
              illegible as text and a coloured word is one more thing to decode. */}
          <span
            aria-hidden
            className="inline-block size-2.5 rounded-full"
            // eslint-disable-next-line no-restricted-syntax -- a series colour, by definition dynamic
            style={{ background: item.color }}
          />
          {item.label}
        </span>
      ))}
    </div>
  );
}

/**
 * A smooth path through the points, using monotone cubic interpolation.
 *
 * Not Catmull-Rom, and the difference matters for money: a plain spline overshoots between points,
 * so a curve drawn through three rising balances can dip below the lower one on its way — a fall
 * the household never had, drawn on the chart. Monotone cubic (Fritsch–Carlson) is constructed so
 * the curve never leaves the interval between neighbouring values, which is the only kind of
 * smoothing a balance chart may have.
 */
export function smoothPath(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return "";
  if (pts.length < 3) return pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");

  const n = pts.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1]!.x - pts[i]!.x;
    slope[i] = (pts[i + 1]!.y - pts[i]!.y) / dx[i]!;
  }

  // Tangents. A sign change means a turning point, and its tangent is flat — that is the clamp
  // that keeps the curve inside the data.
  const m: number[] = [slope[0]!];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1]! * slope[i]! <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * dx[i]! + dx[i - 1]!;
      const w2 = dx[i]! + 2 * dx[i - 1]!;
      m[i] = (w1 + w2) / (w1 / slope[i - 1]! + w2 / slope[i]!);
    }
  }
  m[n - 1] = slope[n - 2]!;

  let d = `M${pts[0]!.x},${pts[0]!.y}`;
  for (let i = 0; i < n - 1; i++) {
    const third = dx[i]! / 3;
    d +=
      ` C${pts[i]!.x + third},${pts[i]!.y + m[i]! * third}` +
      ` ${pts[i + 1]!.x - third},${pts[i + 1]!.y - m[i + 1]! * third}` +
      ` ${pts[i + 1]!.x},${pts[i + 1]!.y}`;
  }
  return d;
}

/** A column with its far end rounded and its baseline end square, per the mark spec. */
export function columnPath(x: number, width: number, zeroY: number, height: number, up: boolean): string {
  const radius = Math.min(4, width / 2, height);
  const end = up ? zeroY - height : zeroY + height;
  const sweep = up ? 1 : 0;
  const dir = up ? 1 : -1;

  return [
    `M${x},${zeroY}`,
    `L${x},${end + radius * dir}`,
    `A${radius},${radius} 0 0 ${sweep} ${x + radius},${end}`,
    `L${x + width - radius},${end}`,
    `A${radius},${radius} 0 0 ${sweep} ${x + width},${end + radius * dir}`,
    `L${x + width},${zeroY}`,
    "Z",
  ].join(" ");
}

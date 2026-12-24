// Where a chart's marks go at a given width: the scales, the ticks, how the x labels fit, the end labels' places.
// Pure, so the view only draws.
import { formatTick, formatValue, niceTicks, SLANT_MAX, slantNames, type ReportChart } from "../../../shared/reportBlocks";
import { fitText, textWidth } from "./hooks";

export const TICK_SIZE = 12;
export const END_GAP = 10;
const END_PITCH = 16;

export interface EndLabel {
  readonly slot: number;
  readonly name: string;
  readonly value: string;
  /** The label's baseline middle, nudged off its neighbours. */
  readonly y: number;
  /** The point it labels. */
  readonly pointY: number;
}

export interface VerticalGeometry {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly ticks: readonly number[];
  readonly y: (v: number) => number;
  /** Each point's x: a band's centre for bars, spread edge to edge for lines. */
  readonly xs: readonly number[];
  readonly band: number;
  /** Which x labels show, and how each is anchored. */
  readonly shownX: readonly { readonly i: number; readonly text: string; readonly anchor: "start" | "middle" | "end" }[];
  /** Whether every x label shows, side by side: bars that can't have that lie on their side. */
  readonly named: boolean;
  /** The x labels are turned 45°, each ending at its point. */
  readonly slanted: boolean;
  readonly ends: readonly EndLabel[];
  /** The unit, printed over the axis when the ticks don't carry it. */
  readonly unitLabel?: string;
  /** Each stacked series' lower and upper value at each x. */
  readonly stack?: readonly (readonly (readonly [number, number])[])[];
}

const tickCarriesUnit = (unit: string | undefined) => unit === undefined || formatTick(1, unit) !== formatTick(1);

export function stackOf(series: ReportChart["series"], n: number): [number, number][][] {
  const base = Array.from({ length: n }, () => 0);
  return series.map((s) =>
    Array.from({ length: n }, (_, i) => {
      const lo = base[i] ?? 0;
      const hi = lo + (s.values[i] ?? 0);
      base[i] = hi;
      return [lo, hi] as [number, number];
    }),
  );
}

/** Pushes labels at least `pitch` apart, keeping them inside [lo, hi]; undefined when they can't fit. */
export function spread(ys: readonly number[], pitch: number, lo: number, hi: number): number[] | undefined {
  if (ys.length * pitch > hi - lo + pitch) return undefined;
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const out = order.map((o) => Math.min(hi, Math.max(lo, o.y)));
  for (let pass = 0; pass < 20; pass++) {
    let moved = false;
    for (let k = 1; k < out.length; k++) {
      const gap = (out[k] ?? 0) - (out[k - 1] ?? 0);
      if (gap < pitch - 0.01) {
        const push = (pitch - gap) / 2;
        out[k - 1] = (out[k - 1] ?? 0) - push;
        out[k] = (out[k] ?? 0) + push;
        moved = true;
      }
    }
    const first = out[0] ?? lo;
    if (first < lo) for (let k = 0; k < out.length; k++) out[k] = (out[k] ?? 0) + (lo - first);
    const last = out[out.length - 1] ?? hi;
    if (last > hi) for (let k = 0; k < out.length; k++) out[k] = (out[k] ?? 0) - (last - hi);
    if (!moved) break;
  }
  const back: number[] = [];
  order.forEach((o, k) => (back[o.i] = out[k] ?? o.y));
  return back;
}

/** Every `step`-th label back from the last, the newest point being the one a reader looks for. */
function everyNth(labels: readonly string[], step: number): { readonly i: number; readonly text: string }[] {
  return labels.map((text, i) => ({ i, text })).filter(({ i }) => (labels.length - 1 - i) % step === 0);
}

/**
 * Line, area and upright bars, the range shown. On a `scale` (dates, numbers) as many labels as fit; else they are
 * names, and a line's that don't fit side by side are turned so that each still shows. `height` grows to hold them.
 */
export function verticalGeometry(chart: ReportChart, labels: readonly string[], width: number, height: number, scale: boolean): VerticalGeometry {
  const n = chart.x.length;
  const bar = chart.chart === "bar";
  const stacked = chart.stacked && chart.series.length > 1;
  const stack = stacked ? stackOf(chart.series, n) : undefined;
  const all = stack !== undefined ? stack.flatMap((s) => s.flatMap(([lo, hi]) => [lo, hi])) : chart.series.flatMap((s) => s.values.slice(0, n));
  const min = Math.min(...all, Number.POSITIVE_INFINITY);
  const max = Math.max(...all, Number.NEGATIVE_INFINITY);
  const fromZero = bar || stacked || chart.chart === "area" || !(min > 0 && min > max * 0.55);
  const ticks = Number.isFinite(min) ? niceTicks(min, max, height < 200 ? 3 : 4, fromZero) : [0, 1];
  const lo = ticks[0] ?? 0;
  const hi = ticks[ticks.length - 1] ?? 1;
  const unitLabel = tickCarriesUnit(chart.unit) ? undefined : chart.unit;
  const largest = Math.max(...ticks.map(Math.abs));
  const tickW = Math.max(
    ...ticks.map((t) => textWidth(formatTick(t, chart.unit, largest), TICK_SIZE)),
    unitLabel !== undefined ? textWidth(unitLabel, TICK_SIZE) : 0,
  );
  let left = Math.ceil(tickW) + 10;
  const top = unitLabel !== undefined ? 22 : 8;
  const bottom = height - 24;

  // End labels: lines and areas with up to four series, at the last point, nudged apart; kept only if they fit.
  let right = width - (bar ? 2 : 6);
  let ends: EndLabel[] = [];
  const y = (v: number) => bottom - ((v - lo) / (hi - lo || 1)) * (bottom - top);
  if (!bar && chart.series.length <= 4 && n > 0) {
    const single = chart.series.length === 1;
    const rows = chart.series.map((s, slot) => {
      const last = stack?.[slot]?.[n - 1]?.[1] ?? s.values[n - 1] ?? 0;
      const value = formatValue(s.values[n - 1] ?? 0, chart.unit);
      const name = single ? "" : s.name;
      const w = (name === "" ? 0 : textWidth(name, TICK_SIZE, 600) + 5) + textWidth(value, TICK_SIZE);
      return { slot, name, value, w, pointY: y(last) };
    });
    const need = Math.ceil(Math.max(...rows.map((r) => r.w))) + END_GAP + 4;
    const placed = spread(
      rows.map((r) => r.pointY),
      END_PITCH,
      top + 4,
      bottom - 4,
    );
    if (placed !== undefined && need <= width * 0.34) {
      right = width - need;
      ends = rows.map((r, k) => ({ slot: r.slot, name: r.name, value: r.value, pointY: r.pointY, y: placed[k] ?? r.pointY }));
    }
  }
  // X labels: as many as fit with room between, always the last; the ends anchored inward on a line.
  const place = () => {
    const plotW = Math.max(1, right - left);
    const band = plotW / Math.max(1, n);
    const xs = labels.map((_, i) => (bar ? left + band * (i + 0.5) : left + (n === 1 ? plotW / 2 : (plotW * i) / (n - 1))));
    return { band, xs };
  };
  let { band, xs } = place();
  const pitch = n > 1 ? (xs[1] ?? 0) - (xs[0] ?? 0) : right - left;
  const widths = labels.map((l) => textWidth(l, TICK_SIZE));
  const every = Math.max(1, Math.ceil((Math.max(0, ...widths) + 14) / Math.max(1, pitch)));
  let shownX = everyNth(labels, every).map(({ i, text }) => {
    const w = widths[i] ?? 0;
    const at = xs[i] ?? 0;
    const anchor = bar ? "middle" : at - w / 2 < left - 4 ? "start" : at + w / 2 > width ? "end" : "middle";
    return { i, text, anchor, from: anchor === "start" ? at : anchor === "end" ? at - w : at - w / 2, w } as const;
  });
  const named = shownX.length === n && shownX.every((s, k) => k === 0 || s.from >= (shownX[k - 1]?.from ?? 0) + (shownX[k - 1]?.w ?? 0) + 6);
  const slanted = !bar && !scale && !named;
  let foot = 24;
  if (slanted) {
    const slant = slantNames(widths, left, right);
    left = slant.left;
    foot = slant.drop;
    ({ band, xs } = place());
    shownX = everyNth(labels, slant.every).map(({ i, text }) => ({ i, text: fitText(text, SLANT_MAX, TICK_SIZE), anchor: "end", from: 0, w: 0 }));
  }
  return {
    width,
    height: bottom + foot,
    left,
    right,
    top,
    bottom,
    ticks,
    y,
    xs,
    band,
    shownX,
    named,
    slanted,
    ends,
    ...(unitLabel !== undefined ? { unitLabel } : {}),
    ...(stack !== undefined ? { stack } : {}),
  };
}

/**
 * A stacked segment's run from `from` (where the segments under it end) to `to`. The 2px surface gap to the segment
 * under it (`gap`) comes out of its own length, never more than half of it; an empty segment draws nothing.
 */
export function stackRun(from: number, to: number, gap: boolean): readonly [number, number] | undefined {
  const len = Math.abs(to - from);
  if (len < 0.5) return undefined;
  return [from + Math.sign(to - from) * (gap ? Math.min(2, len / 2) : 0), to];
}

/** A bar from `base` to `end` with its data end rounded (4px, less on a short bar); either way up or sideways. */
export function barPath(x: number, w: number, base: number, end: number, horizontal: boolean, round = true): string {
  const len = Math.abs(end - base);
  if (len < 0.5) return "";
  const r = round ? Math.min(4, w / 2, len) : 0;
  const s = end >= base ? 1 : -1;
  if (!horizontal) {
    // x is the left edge; y runs from base to end (end above base when s = -1).
    const x0 = x;
    const x1 = x + w;
    return `M${String(x0)},${String(base)}V${String(end - s * r)}Q${String(x0)},${String(end)} ${String(x0 + r)},${String(end)}H${String(x1 - r)}Q${String(x1)},${String(end)} ${String(x1)},${String(end - s * r)}V${String(base)}Z`;
  }
  // Sideways: x is the top edge; the bar runs from base to end along the x axis.
  const y0 = x;
  const y1 = x + w;
  return `M${String(base)},${String(y0)}H${String(end - s * r)}Q${String(end)},${String(y0)} ${String(end)},${String(y0 + r)}V${String(y1 - r)}Q${String(end)},${String(y1)} ${String(end - s * r)},${String(y1)}H${String(base)}Z`;
}

export function linePath(xs: readonly number[], ys: readonly number[]): string {
  return xs.map((x, i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${(ys[i] ?? 0).toFixed(1)}`).join("");
}

/** The band between an upper line and a lower one (a baseline, or the series under it when stacked). */
export function bandPath(xs: readonly number[], upper: readonly number[], lower: readonly number[]): string {
  const back = xs.map((_, k) => xs.length - 1 - k);
  return `${linePath(xs, upper)}${back.map((i) => `L${(xs[i] ?? 0).toFixed(1)},${(lower[i] ?? 0).toFixed(1)}`).join("")}Z`;
}

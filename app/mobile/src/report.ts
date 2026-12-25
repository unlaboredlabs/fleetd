// A report block's geometry on the phone, kept pure so it is unit-tested: the spec, its validator, numbers, colours and
// the diagram's layout are the desktop's own (app/desktop/src/shared/reportBlocks); this is only how a phone's narrow
// width fits them. A chart fits the width (no sideways scroll: that is the table view's), dates and numbers along it
// thinned to what fits and names never (Chart.tsx), its end labels kept only where they don't collide, and a finger's x (or y, on sideways bars) read as the point
// nearest it.
import { formatTick, niceTicks, SERIES, STATUS, type ReportChart, type ReportTheme } from "../../desktop/src/shared/reportBlocks";

export * from "../../desktop/src/shared/reportBlocks";

/**
 * The desktop's report look (tokens.css), per theme: a block's card, its hairline and the sparkline's faint grey; the
 * plot's grid, and `rule`, a step stronger, for its baseline and the readout's edge and total line, which sit on the
 * raised readout and would vanish in the hairline there.
 */
export const LOOK: Readonly<Record<ReportTheme, { card: string; hairline: string; faint: string; grid: string; rule: string; tip: string }>> = {
  light: { card: "#ffffff", hairline: "#eaecef", faint: "#9298a1", grid: "#eef0f2", rule: "#dcdfe3", tip: "#ffffff" },
  dark: { card: "#1a1b1f", hairline: "#24262b", faint: "#5f646c", grid: "#26282d", rule: "#3a3c42", tip: "#26282d" },
};

/** `ink` laid `amount` (0 to 1) over `ground`, both #rrggbb: CSS's color-mix(in srgb, ink amount, ground). */
export const tint = (ink: string, ground: string, amount: number): string => {
  const ch = (hex: string, i: number) => Number.parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16);
  let out = "#";
  for (let i = 0; i < 3; i++) out += Math.round(ch(ink, i) * amount + ch(ground, i) * (1 - amount)).toString(16).padStart(2, "0");
  return out;
};

export const themeOf = (dark: boolean): ReportTheme => (dark ? "dark" : "light");
export const seriesColor = (i: number, theme: ReportTheme): string => SERIES[theme][i] ?? SERIES[theme][0] ?? "#2a78d6";
export const statusColor = (s: "good" | "bad" | "warn", theme: ReportTheme): string => STATUS[theme][s];

/**
 * About how wide `text` draws in the system font at `size`: digits and most letters near 0.55 em, narrow ones less,
 * wide ones more. For room only (a gutter, whether labels fit): what draws is measured by the text itself.
 */
export const textWidth = (text: string, size: number, bold = false): number => {
  let em = 0;
  for (const c of text) {
    if ("iljI.,:;'|!·".includes(c)) em += 0.28;
    else if ("ft r()[]-".includes(c)) em += 0.36;
    else if ("mwMW%@".includes(c)) em += 0.86;
    else if (c >= "A" && c <= "Z") em += 0.66;
    else if (c >= "0" && c <= "9") em += 0.6;
    else em += 0.56;
  }
  // A little over, never under: a gutter a hair wide beats words cut short.
  return Math.ceil(em * size * (bold ? 1.05 : 1)) + 2;
};

/** The chart with only its last `count` points: a range chip's slice. */
export const lastPoints = (c: ReportChart, count: number): ReportChart =>
  count >= c.x.length ? c : { ...c, x: c.x.slice(-count), series: c.series.map((s) => ({ ...s, values: s.values.slice(-count) })) };

/** Each x's stacked total from 0, or the values' own extent: the value axis's [min, max]. */
export const valueExtent = (c: ReportChart): { min: number; max: number } => {
  if (c.stacked) {
    let max = 0;
    for (let i = 0; i < c.x.length; i++) {
      let sum = 0;
      for (const s of c.series) sum += s.values[i] ?? 0;
      if (sum > max) max = sum;
    }
    return { min: 0, max };
  }
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const s of c.series)
    for (const v of s.values) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  return Number.isFinite(min) ? { min, max } : { min: 0, max: 0 };
};

/**
 * Whether the value axis starts at 0, as the desktop's: bars and areas always do; a line does unless every value sits
 * well above it (its lowest over 55% of its highest), where 0 would squash the lines flat at the top.
 */
export const axisFromZero = (c: ReportChart, ext: { min: number; max: number }): boolean =>
  c.chart !== "line" || c.stacked || !(ext.min > 0 && ext.min > ext.max * 0.55);

/** The unit printed over the value axis when its ticks don't carry it ("ms", "h"; not "$" or "%"), as the desktop's. */
export const axisUnit = (unit: string | undefined): string | undefined =>
  unit === undefined || formatTick(1, unit) !== formatTick(1) ? undefined : unit;

/** Where point `i` of `n` sits along `length`: lines span edge to edge; bars sit in the middle of equal bands. */
export const along = (i: number, n: number, length: number, banded: boolean): number =>
  banded ? ((i + 0.5) * length) / Math.max(1, n) : n <= 1 ? length / 2 : (i * length) / (n - 1);

/** The point nearest `pos` (a finger's offset into the plot), as `along` places them; undefined past either end. */
export const nearestIndex = (pos: number, n: number, length: number, banded: boolean, slop = 24): number | undefined => {
  if (n === 0 || pos < -slop || pos > length + slop) return undefined;
  if (banded) return Math.min(n - 1, Math.max(0, Math.floor((pos / Math.max(1, length)) * n)));
  if (n === 1) return 0;
  return Math.min(n - 1, Math.max(0, Math.round((pos / Math.max(1, length)) * (n - 1))));
};

/**
 * Which x labels draw: every one when they fit side by side, else every k-th, k the smallest that keeps them apart as
 * drawn (each centred on its point, the first and last held inside the plot, so the first sits further right than its
 * point), always keeping the last (the newest point is the one a reader looks for) and dropping one beside it that
 * would collide.
 */
export const shownLabels = (labels: readonly string[], length: number, size: number, banded: boolean): number[] => {
  const n = labels.length;
  if (n === 0) return [];
  const step = n <= 1 ? length : banded ? length / n : length / (n - 1);
  const span = (i: number): readonly [number, number] => {
    const w = textWidth(labels[i] ?? "", size) + LABEL_PAD;
    const l = Math.max(LABEL_SLOP, Math.min((banded ? i + 0.5 : i) * step - w / 2, length - LABEL_SLOP - w));
    return [l, l + w];
  };
  const apart = (a: number, b: number) => span(b)[0] - span(a)[1] >= LABEL_GAP;
  let out: number[] = [];
  for (let every = 1; every <= n; every++) {
    out = [];
    for (let i = 0; i < n; i += every) out.push(i);
    if (out.every((i, k) => k === 0 || apart(out[k - 1] ?? 0, i))) break;
  }
  const last = n - 1;
  if (out[out.length - 1] !== last) {
    while (out.length > 1 && !apart(out[out.length - 1] ?? 0, last)) out.pop();
    if (out.length === 1 && !apart(out[0] ?? 0, last)) return [last];
    out.push(last);
  }
  return out;
};

/** A drawn x label's room past its words, the gap between two, and how far past the plot's ends one may sit. */
export const LABEL_PAD = 8;
const LABEL_GAP = 4;
const LABEL_SLOP = -4;

/** The value axis down the left of an upright chart: its ticks, their words, and the room they take. */
export const valueAxis = (c: ReportChart, size: number) => {
  const ext = valueExtent(c);
  const ticks = niceTicks(ext.min, ext.max, 4, axisFromZero(c, ext));
  // Every tick in one suffix (0, 5K, 10K; never 5,000 beside 10K), as the desktop's.
  const scale = Math.max(...ticks.map(Math.abs));
  const tickText = ticks.map((v) => formatTick(v, c.unit, scale));
  return { ticks, tickText, left: Math.max(...tickText.map((s) => textWidth(s, size))) + 12 };
};

/** The room right of upright bars. */
export const BARS_RIGHT = 8;

/** Whether bars lie on their side at `width`: when their names don't all fit side by side under them. */
export const liesDown = (c: ReportChart, labels: readonly string[], width: number, size: number): boolean =>
  c.chart === "bar" && shownLabels(labels, Math.max(40, width - valueAxis(c, size).left - BARS_RIGHT), size, true).length < labels.length;

/**
 * End labels' y, each nudged off its neighbours to at least `pitch` apart and kept inside [lo, hi], in the order given,
 * as the desktop's; undefined when they can't all fit (then the legend alone names the lines).
 */
export const endLabels = (ys: readonly number[], pitch: number, lo: number, hi: number): number[] | undefined => {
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
};

/**
 * The gap of card a stacked segment `length` long leaves under the one above it: `gap`, but never more than half the
 * segment, so a thin segment still draws (thinner) instead of vanishing or turning inside out. Nothing for nothing.
 */
export const stackGap = (length: number, gap: number): number => (length <= 0 ? 0 : Math.min(gap, length / 2));

/**
 * A bar's path: square at its baseline, its data end rounded by `r` (less on a short bar). Vertical bars grow up;
 * sideways ones grow right, or left with `back` (a negative value, its end at the left).
 */
export const barPath = (x: number, y: number, w: number, h: number, r: number, horizontal: boolean, back = false): string => {
  if (w <= 0 || h <= 0) return "";
  const f = (v: number) => (Math.round(v * 10) / 10).toString();
  if (horizontal) {
    const k = Math.min(r, w, h / 2);
    if (back) return `M${f(x + w)},${f(y)}H${f(x + k)}Q${f(x)},${f(y)} ${f(x)},${f(y + k)}V${f(y + h - k)}Q${f(x)},${f(y + h)} ${f(x + k)},${f(y + h)}H${f(x + w)}Z`;
    return `M${f(x)},${f(y)}H${f(x + w - k)}Q${f(x + w)},${f(y)} ${f(x + w)},${f(y + k)}V${f(y + h - k)}Q${f(x + w)},${f(y + h)} ${f(x + w - k)},${f(y + h)}H${f(x)}Z`;
  }
  const k = Math.min(r, h, w / 2);
  return `M${f(x)},${f(y + h)}V${f(y + k)}Q${f(x)},${f(y)} ${f(x + k)},${f(y)}H${f(x + w - k)}Q${f(x + w)},${f(y)} ${f(x + w)},${f(y + k)}V${f(y + h)}Z`;
};

/**
 * Sideways bars across `width`: the names down the left, then room for the values of bars running left of 0, the
 * plot, and room for the values of bars running right. Its ticks run through 0 and cover every value, negative ones
 * too; `sx` is a value's x on the row.
 */
export const sideways = (values: readonly number[], o: { nameW: number; gap: number; tipW: number; tips: boolean; width: number }) => {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const ticks = niceTicks(min, max, 3);
  const lo = ticks[0] ?? 0;
  const hi = ticks[ticks.length - 1] ?? 1;
  const left = o.nameW + o.gap + (o.tips && min < 0 ? o.tipW : 0);
  const plotW = Math.max(40, o.width - left - (o.tips && max > 0 ? o.tipW : 8));
  const sx = (v: number) => left + ((v - lo) / (hi - lo || 1)) * plotW;
  return { ticks, left, plotW, sx };
};

/** A sideways bar's value label's left edge: past the bar's end, on its side of 0. */
export const tipLeft = (v: number, end: number, w: number): number => (v >= 0 ? end + 6 : end - 6 - w);

/**
 * The tapped point, if it's still there: a pick is kept with how many points it was made among, so a range chip
 * changing them forgets it rather than reading out a point that isn't there.
 */
export const pointIn = (picked: { i: number; n: number } | undefined, n: number): number | undefined =>
  picked !== undefined && picked.n === n && picked.i >= 0 && picked.i < n ? picked.i : undefined;

/** A heatmap's values' range, past nulls. */
export const heatExtent = (values: readonly (readonly (number | null)[])[]): { min: number; max: number } => {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const r of values)
    for (const v of r) {
      if (v === null) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  return Number.isFinite(min) ? { min, max } : { min: 0, max: 0 };
};

/** A heatmap's column labels shown: every one when they fit over their cells, else every k-th from the first. */
export const shownColumns = (labels: readonly string[], cell: number, size: number): number[] => {
  let widest = 0;
  for (const l of labels) widest = Math.max(widest, textWidth(l, size));
  const every = Math.max(1, Math.ceil((widest + 6) / Math.max(1, cell)));
  const out: number[] = [];
  for (let i = 0; i < labels.length; i += every) out.push(i);
  return out;
};

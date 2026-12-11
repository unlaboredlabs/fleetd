// Numbers, units, ticks and dates for the report blocks, shared by the desktop, the web and the phone. Plain code: no
// Intl (the phone's engine has only part of it), no newer built-ins.

const PREFIX_UNITS = new Set(["$", "€", "£", "¥"]);
const TIGHT_UNITS = new Set(["%", "×", "x", "K", "M", "B"]);

/** Digits with thousands separators: 141082 → "141,082". */
function grouped(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
}

/** A number with at most `places` decimals, trailing zeros dropped, thousands grouped; a true minus sign. */
export function plainNumber(v: number, places: number): string {
  if (!Number.isFinite(v)) return "–";
  const fixed = Math.abs(v).toFixed(places);
  const [int = "0", frac = ""] = fixed.split(".");
  const tail = frac.replace(/0+$/u, "");
  const body = grouped(int) + (tail === "" ? "" : `.${tail}`);
  return (v < 0 && Number(fixed) !== 0 ? "−" : "") + body;
}

/** Decimals that keep about three significant figures: 1.25, 12.5, 125. */
const placesFor = (a: number): number => (a >= 100 ? 0 : a >= 10 ? 1 : 2);

/**
 * Short form: in full under 10,000 (9,800 · 182 · 3.4), then 48.2K, 13.5M, 1.2B. Labels, ticks and tiles use it.
 */
export function compactNumber(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${plainNumber(v / 1e9, placesFor(a / 1e9))}B`;
  if (a >= 1e6) return `${plainNumber(v / 1e6, placesFor(a / 1e6))}M`;
  if (a >= 1e4) return `${plainNumber(v / 1e3, placesFor(a / 1e3))}K`;
  return plainNumber(v, placesFor(a));
}

/** A number with its unit: "72%", "$4.2K", "182 ms", "1.7×", "13.5M tokens". */
export function withUnit(text: string, unit: string | undefined): string {
  if (unit === undefined || unit === "") return text;
  if (PREFIX_UNITS.has(unit)) return text.startsWith("−") ? `−${unit}${text.slice(1)}` : `${unit}${text}`;
  if (TIGHT_UNITS.has(unit)) return `${text}${unit}`;
  return `${text} ${unit}`;
}

/** A value as a label reads it: compact, with its unit. */
export function formatValue(v: number, unit?: string): string {
  return withUnit(compactNumber(v), unit);
}

/** A value as a table cell reads it: in full (up to two decimals), with its unit. */
export function formatFull(v: number, unit?: string): string {
  return withUnit(plainNumber(v, Math.abs(v) >= 1000 ? 0 : 2), unit);
}

/** A signed change: "+2.1%", "−12 ms", "0". */
export function formatDelta(v: number, unit?: string): string {
  const body = formatValue(Math.abs(v), unit);
  return v > 0 ? `+${body}` : v < 0 ? `−${body}` : body;
}

/**
 * An axis tick: the unit rides only on units read as part of the number (%, $, ×). `top`, the axis's largest tick,
 * puts every tick in one scale: 0 · 2.5K · 5K · 7.5K · 10K, never 5,000 beside 10K.
 */
export function formatTick(v: number, unit?: string, top = v): string {
  const a = Math.abs(top);
  const [div, suffix] = a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e4 ? [1e3, "K"] : [1, ""];
  const n = div === 1 ? compactNumber(v) : `${plainNumber(v / div, 2)}${v === 0 ? "" : suffix}`;
  return unit !== undefined && (PREFIX_UNITS.has(unit) || TIGHT_UNITS.has(unit)) ? withUnit(n, unit) : n;
}

/**
 * Round, evenly spaced ticks covering [min, max], always through 0: bars grow from it, all-negative ones too. With
 * `fromZero` false, from just below `min` (a line whose values sit far from zero).
 */
export function niceTicks(min: number, max: number, count = 4, fromZero = true): number[] {
  const lo = fromZero ? Math.min(0, min) : min;
  const top = fromZero ? Math.max(0, max) : max;
  const hi = top <= lo ? lo + 1 : top;
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const start = Math.floor(lo / step) * step;
  const out: number[] = [];
  for (let v = start; v < hi + step * 0.999; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

// Dates.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_MONTH = /^(\d{4})-(\d{2})$/u;

export interface DateAxis {
  /** Each label's day, as UTC milliseconds. */
  readonly ms: readonly number[];
  /** "day" for daily or weekly points, "month" for YYYY-MM. */
  readonly grain: "day" | "month";
  /** The labels as the axis prints them: "Sep 28", or "Sep '25" for months across years. */
  readonly short: readonly string[];
  /** The labels as a readout prints them: "Sep 28, 2026", "Sep 2026". */
  readonly long: readonly string[];
}

/** The x labels as dates, when every one is an ISO day (2026-09-28) or month (2026-09); else undefined. */
export function dateAxis(x: readonly string[]): DateAxis | undefined {
  if (x.length < 2) return undefined;
  const days = x.map((s) => ISO_DAY.exec(s));
  const months = x.map((s) => ISO_MONTH.exec(s));
  const grain = days.every((m) => m !== null) ? "day" : months.every((m) => m !== null) ? "month" : undefined;
  if (grain === undefined) return undefined;
  const parts = (grain === "day" ? days : months).map((m) => {
    const y = Number(m?.[1]);
    const mo = Number(m?.[2]) - 1;
    const d = grain === "day" ? Number(m?.[3]) : 1;
    return { y, mo, d, ms: Date.UTC(y, mo, d) };
  });
  if (parts.some((p) => !Number.isFinite(p.ms) || p.mo < 0 || p.mo > 11 || p.d < 1 || p.d > 31)) return undefined;
  for (let i = 1; i < parts.length; i++) if ((parts[i]?.ms ?? 0) <= (parts[i - 1]?.ms ?? 0)) return undefined;
  const years = new Set(parts.map((p) => p.y)).size > 1;
  const short = parts.map((p) =>
    grain === "day" ? `${MONTHS[p.mo] ?? ""} ${String(p.d)}` : years ? `${MONTHS[p.mo] ?? ""} '${String(p.y).slice(2)}` : (MONTHS[p.mo] ?? ""),
  );
  const long = parts.map((p) => (grain === "day" ? `${MONTHS[p.mo] ?? ""} ${String(p.d)}, ${String(p.y)}` : `${MONTHS[p.mo] ?? ""} ${String(p.y)}`));
  return { ms: parts.map((p) => p.ms), grain, short, long };
}

export interface RangeChip {
  readonly label: string;
  /** How many of the last points it shows. */
  readonly count: number;
}

const DAY = 86_400_000;

/**
 * The range chips a dated chart offers (4W · 8W · 12W), each the last so many points; the last chip is every point.
 * None when the data isn't dated, or is too short for a choice.
 */
export function rangeChips(axis: DateAxis | undefined): RangeChip[] {
  if (axis === undefined || axis.ms.length < 6) return [];
  const n = axis.ms.length;
  const gaps: number[] = [];
  for (let i = 1; i < n; i++) gaps.push(((axis.ms[i] ?? 0) - (axis.ms[i - 1] ?? 0)) / DAY);
  gaps.sort((a, b) => a - b);
  const step = gaps[Math.floor(gaps.length / 2)] ?? 1;
  const scale =
    axis.grain === "month" || step >= 27
      ? { per: 1, suffix: "M", sizes: [3, 6, 12, 24] }
      : step >= 6
        ? { per: 1, suffix: "W", sizes: [4, 8, 12, 26, 52] }
        : step >= 0.9
          ? { per: 1, suffix: "D", sizes: [7, 14, 30, 90] }
          : undefined;
  if (scale === undefined) return [];
  const chips = scale.sizes.filter((s) => s < n && s * 1.5 <= n + 0.01 && s >= 3).map((s) => ({ label: `${String(s)}${scale.suffix}`, count: s }));
  if (chips.length === 0) return [];
  const all = n <= 104 && scale.suffix !== "D" ? `${String(n)}${scale.suffix}` : "All";
  return [...chips.slice(-3), { label: all, count: n }];
}

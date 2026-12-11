// The report blocks' colours, per theme, for renderers that can't read the desktop's CSS (the phone). The desktop
// draws the same values from tokens.css (--series-1…5); a change here changes both.
//
// Series: the dataviz palette's first five, run through its validate_palette.js against each theme's surface (light
// #ffffff, dark #1a1b1f): every check passes; in light, slots 3 to 5 sit under 3:1, so every chart that uses them labels
// its lines or has its table one press away (both always do). Sequential: one hue (blue), light to dark, monotonic in
// lightness; on the dark surface it runs the other way, so a bigger value is always the one further from the surface.

export type ReportTheme = "light" | "dark";

/** Charts draw at most this many series, in this order; a sixth would repeat a colour. */
export const SERIES_MAX = 5;

export const SERIES: Readonly<Record<ReportTheme, readonly string[]>> = {
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4"],
  dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181"],
};

/** The heatmap's scale, lowest value first. */
export const SEQUENTIAL: Readonly<Record<ReportTheme, readonly string[]>> = {
  light: ["#e3effd", "#b6d5f8", "#84b9f3", "#519ced", "#2a78d6", "#1b64be", "#0f4a96", "#0e3d7e"],
  dark: ["#16304f", "#0f4a96", "#1b64be", "#2a78d6", "#519ced", "#84b9f3", "#b6d5f8", "#dcebfd"],
};

/** Words and marks that mean good, bad and needs-a-look (the app's --success, --danger and --warning). */
export const STATUS: Readonly<Record<ReportTheme, { good: string; bad: string; warn: string }>> = {
  light: { good: "#1a6c3c", bad: "#b8322d", warn: "#8a5800" },
  dark: { good: "#5fc487", bad: "#f2847f", warn: "#e2a945" },
};

const hex = (c: string): [number, number, number] => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
const toHex = (n: number): string => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");

/** The scale's colour at `t` in [0, 1], between its stops. */
export function sequentialColor(t: number, theme: ReportTheme): string {
  const stops = SEQUENTIAL[theme];
  const at = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(at));
  const f = at - i;
  const a = hex(stops[i] ?? "#000000");
  const b = hex(stops[i + 1] ?? "#000000");
  return `#${toHex(a[0] + (b[0] - a[0]) * f)}${toHex(a[1] + (b[1] - a[1]) * f)}${toHex(a[2] + (b[2] - a[2]) * f)}`;
}

/** White or near-black, whichever reads on `fill`. */
export function inkOn(fill: string): string {
  const [r, g, b] = hex(fill).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return l > 0.36 ? "#0b0d10" : "#ffffff";
}

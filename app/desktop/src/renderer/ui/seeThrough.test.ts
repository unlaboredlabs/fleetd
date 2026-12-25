// The see-through sidebar's words over the brightest window behind it, worked out from the sheets' own colours: a page
// screenshot can't see the Mac's material.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

type Rgb = readonly [number, number, number];
const sheet = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = sheet("tokens.css");
const layout = sheet("layout/layout.module.css");
const sidebar = sheet("../screens/shell/sidebar.module.css");

/** What macOS paints of its dark sidebar material over a white window, read off a screenshot of the app. */
const OVER_WHITE: Rgb = [86, 86, 86];

const hex = (value: string): Rgb => [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16)) as unknown as Rgb;
const mix = (a: Rgb, b: Rgb, share: number): Rgb => [0, 1, 2].map((i) => (a[i] ?? 0) * share + (b[i] ?? 0) * (1 - share)) as unknown as Rgb;
const luminance = (rgb: Rgb) => {
  const [r, g, b] = rgb.map((x) => (x / 255 <= 0.03928 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4)) as unknown as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [dark, bright] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
  return (bright + 0.05) / (dark + 0.05);
};
/** What the last rule with `selector` gives `name`. */
const rule = (css: string, selector: string, name: string): string | undefined =>
  [...css.replace(/\/\*[^]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter((m) => (m[1] ?? "").split(",").some((one) => one.trim() === selector))
    .flatMap((m) => new RegExp(`(?:^|;)\\s*${name}:\\s*([^;]+)`, "u").exec(m[2] ?? "")?.[1] ?? [])
    .at(-1);

it("keeps names and lines at 4.5 to 1 and times at 3 to 1 over a white window, on a plain row and the open one", () => {
  const SIDE = ':root[data-vibrancy][data-theme="dark"]:not([data-solid-sidebar]) .translucent > .side';
  const token = (name: string) => rule(layout, SIDE, name) ?? rule(tokens, '[data-theme="dark"]', name) ?? "";
  const tint = /^color-mix\(in srgb, var\(--sidebar\) (\d+)%, transparent\)$/u.exec(rule(layout, `${SIDE}:not([data-motion="out"])`, "background") ?? "");
  const plain = mix(hex(token("--sidebar")), OVER_WHITE, Number(tint?.[1] ?? 0) / 100);
  const on = token("--row-on");
  const open = mix(hex(on), plain, parseInt(on.slice(7), 16) / 255);
  const line = /^color-mix\(in srgb, var\(--quiet\) (\d+)%, var\(--faint\)\)$/u.exec(rule(sidebar, ".sidebar", "--row-line") ?? "");
  const words = { name: hex(token("--text")), line: mix(hex(token("--quiet")), hex(token("--faint")), Number(line?.[1]) / 100), time: hex(token("--faint")) };
  expect(rule(sidebar, ".line", "color")).toBe("var(--row-line)");
  for (const ground of [plain, open]) {
    expect(contrast(words.name, ground)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(words.line, ground)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(words.time, ground)).toBeGreaterThanOrEqual(3);
  }
  // Still see-through, and the rows paint nothing of their own on it.
  expect(Number(tint?.[1])).toBeLessThanOrEqual(60);
  expect(rule(sidebar, ".row", "background")).toBe("transparent");
});

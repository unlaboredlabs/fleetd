// Every corner on the phone comes from its scale (theme.ts `shape`), a bubble (bubble.ts), or is half its own size: a
// loose number fails here, with where it is.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";

const SRC = import.meta.dirname;
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/"));
const read = (file: string) => readFileSync(path.join(SRC, file), "utf8");
const blank = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gmu, (c) => c.replace(/[^\n]/gu, " "));

/** The only corners not from the scale, each for its reason. */
const LOOSE: Record<string, { values: readonly string[]; why: string }> = {
  "bubble.ts": { values: ["21"], why: "a bubble's own" },
  "screens/DeviceFrame.tsx": { values: ["radius(1)", "radius(2)", "radius(3)"], why: "a real phone's own corners, from its measurements" },
  "swipe.ts": { values: ["26"], why: "a chat lifted by a swipe, as Messages'" },
  "ui/SwipeRow.tsx": { values: ["Math.min(CARD_RADIUS, m.height / 2) * Math.min(1, Math.max(0, lift.value))"], why: "that lifted chat, rounding as it lifts" },
  "screens/Pinned.tsx": { values: ["28", "15"], why: "the card a held pin lifts on, and the small bubble over it" },
  "screens/Connect.tsx": { values: ["23"], why: "the app's icon, as iOS rounds it" },
  "ui/Media.tsx": { values: ["6"], why: "between the pictures of one strip" },
  "ui/report/Chart.tsx": { values: ["4"], why: "a chart's bar" },
  "ui/report/Heatmap.tsx": { values: ["Math.min(3, cellW / 4)", "Math.min(4, cellW / 4) + 1.5"], why: "a heatmap's cell, and the ring round it" },
};

/** What is left of a radius once the scale, a bubble's and half or a share of its own size are taken out: a number there is loose. */
const isLoose = (value: string) => /\bspace\.|(?<![\w.])(?!0(?![\d.]))\d/u.test(value.replace(/(?:[\w.]+|\([^()]*\)) \/ 2\b|\b(?:shape|bubble)\.\w+(?: [-+] \d+)?|\w+ \* 0?\.\d+/gu, " "));

function loose(file: string, text: string): string[] {
  const found = /(?<![\w])(?:border(?:Top|Bottom)?(?:Left|Right|Start|End)?Radius:\s*|(?:radius|inner)(?::| =)\s*|(?:radius|r[xy])=\{|const (?:\w+_)?RADIUS = )((?:[^,;{}()]|\((?:[^()]|\([^()]*\))*\))+)/gu;
  return [...blank(text).matchAll(found)].flatMap((m) => {
    const value = (m[1] ?? "").trim();
    if (!isLoose(value) || LOOSE[file]?.values.includes(value) === true) return [];
    return [`${file}:${String(text.slice(0, m.index).split("\n").length)} ${m[0].trim()}`];
  });
}

test("every corner comes from the scale", () => {
  const drawn = files.filter((f) => /\.tsx?$/u.test(f) && !/\.test\.tsx?$/u.test(f));
  expect(drawn.length).toBeGreaterThan(100);
  expect(drawn.flatMap((f) => loose(f, read(f))), "Use shape.<what it is> (theme.ts), or half its own size as `44 / 2`").toEqual([]);
});

test("the exceptions are still there", () => {
  for (const [file, { values }] of Object.entries(LOOSE)) for (const v of values) expect(read(file), file).toContain(v);
});

test("a loose corner is refused", () => {
  for (const bad of ["borderRadius: 8,", "borderTopLeftRadius: 18 }", "borderRadius: open ? 22 : 18,", "borderRadius: space.lg,", "const ROW_RADIUS = 16;", "radius={12} />", "borderRadius: 999,"]) {
    expect(loose("a.tsx", `const s = 1;\n${bad}`), bad).toHaveLength(1);
  }
  for (const good of ["borderRadius: shape.card,", "borderRadius: 44 / 2,", "borderRadius: (SWATCH + 6) / 2,", "borderRadius: 0 }", "borderRadius: shape.field - 2,", "borderRadius: size * 0.24,", "borderRadius: bubble.radius,", "shadowRadius: 16,", "radius={RELAY_RADIUS} />"]) {
    expect(loose("a.tsx", good), good).toEqual([]);
  }
});

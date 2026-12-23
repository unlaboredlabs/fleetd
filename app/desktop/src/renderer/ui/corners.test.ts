// Every corner comes from the scale by role in tokens.css: a loose radius fails here, with where it is and what to use.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { curveOf } from "../../../scripts/cornerShape.ts";

const SRC = path.resolve(import.meta.dirname, "../..");
const TOKENS = "renderer/ui/tokens.css";
const read = (file: string) => readFileSync(path.join(SRC, file), "utf8");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/"));
const blank = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gmu, (c) => c.replace(/[^\n]/gu, " "));

/** The only corners not from the scale, each for its reason. */
const LOOSE: Record<string, { values: readonly string[]; why: string }> = {
  "renderer/screens/sessions/DeviceStage.tsx": { values: ["radius(f.outer)", "radius(f.inner)"], why: "a real phone's own corners, from its measurements" },
  "renderer/screens/sessions/DeviceRail.tsx": { values: ["2.5"], why: "a drawn icon of a phone" },
  "renderer/screens/onboarding/Mark.tsx": { values: ["185"], why: "the app's icon, drawn" },
  "renderer/screens/factory/charts/Lead.tsx": { values: ["2"], why: "a chart's bar" },
  "renderer/ui/report/HeatmapView.tsx": { values: ["3", "3.5"], why: "a heatmap's cell, and the ring round it" },
};

const names = new Set([...blank(read(TOKENS)).matchAll(/(--radius-[\w-]+)\s*:/gu)].map((m) => m[1]));
/** A page's or a component's own name for a step: allowed, as what it is set to is checked like any corner. */
const OWN = /^--(?:settings-radius|code-radius|button-round)$/u;

/** Whether a radius is built only of the scale's names: one, some of its corners, or one less the gap to what is inside it. */
function onScale(value: string): boolean {
  const used = [...value.matchAll(/var\(\s*(--[\w-]+)/gu)].map((m) => m[1] ?? "");
  if (used.some((n) => (n.startsWith("--radius-") ? !names.has(n) : !OWN.test(n) && !/^--(?:space-\d+|smooth|island-capsule-h)$/u.test(n)))) return false;
  // Half a height is a capsule, half a box a circle, and none at all is square.
  if (/^(?:0|50%|inherit|calc\(var\(--island-capsule-h\) \/ 2\))$/u.test(value)) return true;
  const steps = value.match(/calc\(\s*var\(--radius-[\w-]+\) [-+] (?:\d+px|var\(--space-\d+\))(?: \* var\(--smooth\))?\s*\)|var\(--(?:radius-[\w-]+|settings-radius|code-radius|button-round)(?:, var\(--radius-[\w-]+\))?\)/gu) ?? [];
  const rest = steps.reduce((left, s) => left.replace(s, ""), value);
  return steps.length > 0 && /^[\s0]*$/u.test(rest);
}

function loose(file: string, text: string): string[] {
  const css = file.endsWith(".css");
  const found = css
    ? /(?<![\w-])(?:border(?:-[a-z]+)*-radius|rx|ry|--[\w-]*(?:radius|-round))\s*:\s*([^;}]+)/gu
    : /(?<![\w-])(?:border(?:Top|Bottom|Start|End)?(?:Left|Right|Start|End)?Radius\s*:\s*((?:[^,()}]|\([^()]*\))+)|rx=(?:\{([^}]+)\}|"([^"]+)"))/gu;
  return [...blank(text).matchAll(found)].flatMap((m) => {
    const value = (m[1] ?? m[2] ?? m[3] ?? "").trim().replace(/^["'`]|["'`]$/gu, "");
    if (onScale(value) || LOOSE[file]?.values.includes(value) === true) return [];
    return [`${file}:${String(text.slice(0, m.index).split("\n").length)} ${m[0].trim()}`];
  });
}

test("every corner comes from the scale", () => {
  const drawn = files.filter((f) => /\.(?:css|tsx?)$/u.test(f) && !/\.test\.tsx?$/u.test(f) && f !== TOKENS && !f.startsWith("main/"));
  expect(drawn.length).toBeGreaterThan(300);
  expect(drawn.flatMap((f) => loose(f, read(f))), "Use a --radius-* step by what the thing is (ui/tokens.css, DESIGN.md)").toEqual([]);
});

test("the exceptions are still there", () => {
  for (const [file, { values }] of Object.entries(LOOSE)) for (const v of values) expect(read(file), file).toContain(v);
});

test("a loose corner is refused", () => {
  const bad = ["8px", "999px", "0 8px 8px 0", "4px 4px", "var(--radius-huge)", "var(--radius-xs, 4px)", "calc(var(--radius-card) * 2)", "var(--my-corner)", "1em"];
  for (const value of bad) expect(loose("a.css", `.a {\n  border-radius: ${value};\n}`), value).toEqual([`a.css:2 border-radius: ${value}`]);
  expect(loose("a.css", ".a { --card-radius: 9px; border-top-left-radius: 3px }")).toHaveLength(2);
  expect(loose("a.tsx", `<i style={{ borderRadius: 7, color }} /><rect rx={4} /><rect rx="4" />`)).toHaveLength(3);
  const good = ["var(--radius-card)", "0", "50%", "inherit", "0 var(--radius-sm) var(--radius-sm) 0", "calc(var(--radius-card) - 1px)", "0 0 calc(var(--radius-md) - 1px) calc(var(--radius-md) - 1px)", "var(--code-radius, var(--radius-md))"];
  for (const value of good) expect(loose("a.css", `.a { border-radius: ${value}; }`), value).toEqual([]);
});

test("the smoother curve goes on exactly the steps sized for it", () => {
  const smooth = [...read(TOKENS).matchAll(/(--radius-[\w-]+): calc\(\d+px \* var\(--smooth\)\)/gu)].map((m) => m[1] ?? "");
  expect(smooth.length).toBeGreaterThan(5);
  for (const name of names) expect(curveOf(`var(${name ?? ""})`), name).toBe(smooth.includes(name ?? "") ? "var(--corner)" : "round");
  expect(curveOf("inherit")).toBe("inherit");
  expect(curveOf("50%")).toBe("round");
  expect(curveOf("0")).toBeUndefined();
});

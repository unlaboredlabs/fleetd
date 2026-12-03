// The rows' look that a DOM test can't see (happy-dom applies no CSS modules): every line in one quiet grey, whatever
// it says, and each section's chevron beside its name at rest.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(path.join(import.meta.dirname, "sidebar.module.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
/** Every rule whose selector names `part`, as [selector, body]. */
const rules = (part: RegExp) => [...css.matchAll(/([^{}]+)\{([^}]*)\}/gu)].map((m) => [m[1]?.trim() ?? "", m[2] ?? ""] as const).filter(([sel]) => part.test(sel));

describe("the sidebar's rows", () => {
  it("colours every line the same quiet grey: no warning for what waits, no full voice for what's new", () => {
    const lines = rules(/\.line\b/u).filter(([, body]) => /(?:^|[\s;])color:/u.test(body));
    expect(lines.map(([sel]) => sel)).toEqual([".line"]);
    expect(lines[0]?.[1]).toMatch(/color: var\(--row-line\)/u);
    expect(rules(/\.when\b/u).filter(([, body]) => /(?:^|[\s;])color:/u.test(body)).map(([sel, body]) => [sel, /color: ([^;]+);/u.exec(body)?.[1]])).toEqual([[".when,\n.jump", "var(--faint)"]]);
  });

  it("shows each section's chevron at rest, not only under the pointer", () => {
    expect(rules(/\.sectionHint\b/u).some(([, body]) => /opacity:\s*0\b/u.test(body))).toBe(false);
  });
});

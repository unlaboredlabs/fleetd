import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modulesIn, overBudget } from "./startBudget";

describe("the start budget", () => {
  it("counts the modules a Metro bundle defines", () => {
    expect(modulesIn("__d(function(g,r){},0,[]);__d(function(g,r){},1,[]);__r(0);")).toBe(2);
  });

  it("names what is over it, and nothing when the bundle fits", () => {
    const budget = { bytes: 100, modules: 10 };
    expect(overBudget({ bytes: 100, modules: 10 }, budget)).toEqual([]);
    expect(overBudget({ bytes: 101, modules: 11 }, budget)).toEqual(["the bundle is 101 bytes, over its 100", "it defines 11 modules, over its 10"]);
  });

  it("runs in CI's mobile job", () => {
    const ci = readFileSync(join(import.meta.dirname, "..", "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    const job = ci.slice(ci.indexOf("\n  mobile:\n"), ci.indexOf("\n  android:\n"));
    expect(job).toContain("- run: npm run start-budget");
  });
});

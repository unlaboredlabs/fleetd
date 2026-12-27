// Tests for startBudget.ts: verifies start reachability with inlineRequires, lazy-screen leak detection, and the
// distinction between start failures and whole-bundle total failures.
import { describe, expect, it } from "vitest";
import { measureStart, overBudget, type IndexedSourceMap, type StartBudgetConfig } from "./startBudget";

/** Builds a minimal Metro bundle and indexed sourcemap from module definitions (one line per module). */
const makeBundle = (
  defs: ReadonlyArray<{ readonly id: number; readonly source: string; readonly deps: readonly number[]; readonly body: string }>,
  roots: readonly number[],
): { readonly bundle: string; readonly map: IndexedSourceMap } => {
  const lines = defs.map((d) => `__d(function(g,r,i,a,m,e,d){${d.body}},${String(d.id)},[${d.deps.join(",")}]);`);
  const sections = defs.map((d, line) => ({ offset: { line }, map: { sources: [`/${d.source}`] } }));
  for (const root of roots) lines.push(`__r(${String(root)});`);
  return { bundle: lines.join("\n"), map: { sections } };
};

describe("measureStart", () => {
  it("excludes getComponent, lazyMount, setTimeout preloads, and unaccessed export getters from start", () => {
    const { bundle, map } = makeBundle(
      [
        {
          id: 0,
          source: "index.ts",
          deps: [1],
          body: "r(d[0]).App();",
        },
        {
          id: 1,
          source: "App.tsx",
          deps: [2, 3, 4, 5, 6],
          body: [
            "var screen = { getComponent: () => r(d[0]).Settings };",
            "var firstRun = (0, r(d[1]).lazyMount)(() => r(d[2]).FirstRun);",
            "setTimeout(() => { r(d[3]); }, 1200);",
            "e.App = () => r(d[4]).usedHelper();",
          ].join(""),
        },
        { id: 2, source: "src/screens/Settings.tsx", deps: [], body: "e.Settings = () => null;" },
        { id: 3, source: "src/ui/lazy.ts", deps: [], body: "e.lazyMount = (f) => f;" },
        { id: 4, source: "src/screens/FirstRun.tsx", deps: [], body: "e.FirstRun = () => null;" },
        { id: 5, source: "src/screens/Chat.tsx", deps: [], body: "e.Chat = () => null;" },
        {
          id: 6,
          source: "src/desktop.ts",
          deps: [7, 8],
          body: [
            'Object.defineProperty(e, "usedHelper", { enumerable: true, get: function() { return r(d[0]).usedHelper; } });',
            'Object.defineProperty(e, "unusedHelper", { enumerable: true, get: function() { return r(d[1]).unusedHelper; } });',
          ].join(""),
        },
        { id: 7, source: "desktop/used.ts", deps: [], body: "e.usedHelper = () => 1;" },
        { id: 8, source: "desktop/unused.ts", deps: [], body: "e.unusedHelper = () => 2;" },
      ],
      [0],
    );

    const report = measureStart(bundle, map);
    const inStart = report.startModules.map((m) => m.source).sort();
    expect(inStart).toEqual(["App.tsx", "desktop/used.ts", "index.ts", "src/desktop.ts", "src/ui/lazy.ts"]);
    expect(report.start.modules).toBe(5);
    expect(report.total.modules).toBe(9);
    expect(report.leakedLazy).toEqual([]);
  });

  it("fails and names the module when a lazy screen is imported eagerly", () => {
    const { bundle, map } = makeBundle(
      [
        { id: 0, source: "index.ts", deps: [1], body: "r(d[0]).App();" },
        {
          id: 1,
          source: "App.tsx",
          deps: [2, 3],
          // Settings is registered via getComponent, yet Chats eagerly imports it.
          body: "var s = { getComponent: () => r(d[0]).Settings }; e.App = () => r(d[1]).Chats();",
        },
        { id: 2, source: "src/screens/Settings.tsx", deps: [], body: "e.Settings = () => null;" },
        { id: 3, source: "src/screens/Chats.tsx", deps: [2, 4], body: "e.Chats = () => [r(d[0]).Settings, r(d[1]).NotifyAsk];" },
        { id: 4, source: "src/screens/NotifyAsk.tsx", deps: [], body: "e.NotifyAsk = () => null;" },
      ],
      [0],
    );

    const report = measureStart(bundle, map);
    const budget: StartBudgetConfig = {
      start: { bytes: 100000, modules: 100 },
      total: { bytes: 100000, modules: 100 },
      lazy: ["src/screens/NotifyAsk.tsx"],
    };
    const issues = overBudget(report, budget);
    expect(issues.some((m) => m.includes("src/screens/Settings.tsx") && m.includes("src/screens/Chats.tsx"))).toBe(true);
    expect(issues.some((m) => m.includes("src/screens/NotifyAsk.tsx") && m.includes("src/screens/Chats.tsx"))).toBe(true);
  });

  it("distinguishes whole-bundle total cap failures from start failures", () => {
    const { bundle, map } = makeBundle(
      [
        { id: 0, source: "index.ts", deps: [1], body: "var s = { getComponent: () => r(d[0]).BigLazy };" },
        { id: 1, source: "src/screens/BigLazy.tsx", deps: [], body: `e.BigLazy = "${"x".repeat(400)}";` },
      ],
      [0],
    );

    const report = measureStart(bundle, map);
    const budget: StartBudgetConfig = {
      start: { bytes: 500, modules: 5 },
      total: { bytes: 300, modules: 1 },
    };
    const issues = overBudget(report, budget);
    expect(issues).toEqual([
      expect.stringMatching(/^total bundle \(not start\) is \d+ bytes, over its 300$/u),
      "total bundle (not start) defines 2 modules, over its 1",
    ]);
  });
});

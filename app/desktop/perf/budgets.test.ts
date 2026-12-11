import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { regressionLimit, regressions, startTimes, type Results } from "./budgets.ts";

const base: Results = { firstPaintMs: 300, firstPaintRefMs: 200, firstPaintOverMs: 100, chatShownMs: 500, chatOverMs: 300, idleMemoryMb: 200, idleRssMb: 500, scrollFps: 60, streamFps: 60, keyP95Ms: 6, keyRefP50Ms: 2, keyOverMs: 4, chatOpenBlankFrames: 0, chatOpenMovedPx: 0, botSettingsShownMs: 100 };

describe("budgets", () => {

  it("reports only the gated metrics that got worse past their limit", () => {
    // A slow runner (both launches slower, the app's overhead the same; both key presses twice as slow) and summed RSS
    // doubling are not regressions.
    expect(
      regressions({ firstPaintMs: 900, firstPaintRefMs: 800, firstPaintOverMs: 100, chatShownMs: 1100, chatOverMs: 300, idleMemoryMb: 260, idleRssMb: 1000, scrollFps: 61, streamFps: 59, keyP95Ms: 12, keyRefP50Ms: 4, keyOverMs: 8, chatOpenBlankFrames: 0, chatOpenMovedPx: 0, botSettingsShownMs: 300 }, base),
    ).toEqual([{ metric: "idleMemoryMb", value: 260, limit: 230, base: 200 }]);
    expect(regressions({ ...base, firstPaintOverMs: 161, chatOverMs: 391, scrollFps: 50, streamFps: 20, keyP95Ms: 8.1, keyOverMs: 6.1 }, base).map((r) => r.metric)).toEqual([
      "firstPaintOverMs",
      "chatOverMs",
      "scrollFps",
      "streamFps",
      "keyOverMs",
    ]);
  });
});

describe("CI's runs against perf/baseline-linux.json", () => {
  const baseline = JSON.parse(readFileSync(new URL("./baseline-linux.json", import.meta.url), "utf8")) as Results;
  const rest = { idleMemoryMb: 370, idleRssMb: 600, scrollFps: 60, streamFps: 60, keyP95Ms: baseline.keyP95Ms, keyRefP50Ms: baseline.keyRefP50Ms, keyOverMs: baseline.keyOverMs, chatOpenBlankFrames: 0, chatOpenMovedPx: 0, botSettingsShownMs: 100 };
  // The warm launches the desktop-budgets job logged, ms.
  // Main at 6e93c42a7, re-run (Xeon 6975P): red, its runner slow for a few launches in a row.
  const noisy = { app: [368, 911, 717, 762, 377], chat: [478, 1027, 833, 879, 491], bare: [225, 366, 404, 207, 195] };
  // Main at 910b7d595, the same app on the same kind of runner, green.
  const green = { app: [528, 796, 720, 372, 389], chat: [630, 906, 833, 476, 498], bare: [441, 385, 364, 206, 196] };

  it("reads a noisy runner's start by its fastest launches, so the same app passes on both runs", () => {
    // Medians put the noisy run 492 ms over bare (limit 235 then) and the green one 163.
    expect(startTimes(noisy)).toMatchObject({ firstPaintOverMs: 173, chatOverMs: 283 });
    expect(startTimes(green)).toMatchObject({ firstPaintOverMs: 176, chatOverMs: 280 });
    expect(regressions({ ...rest, ...startTimes(noisy) }, baseline)).toEqual([]);
    expect(regressions({ ...rest, ...startTimes(green) }, baseline)).toEqual([]);
  });

  it("still fails a start every launch of which got slower, however noisy the runner", () => {
    const slower = (ms: number) => ({ app: noisy.app.map((t) => t + ms), chat: noisy.chat.map((t) => t + ms), bare: noisy.bare });
    expect(regressions({ ...rest, ...startTimes(slower(40)) }, baseline).map((r) => r.metric)).toEqual([]);
    expect(regressions({ ...rest, ...startTimes(slower(120)) }, baseline).map((r) => r.metric)).toEqual(["firstPaintOverMs", "chatOverMs"]);
  });

  // One commit's key presses on each of Nov 27's one-off runs, ms: the median over round pairs of the composer's p50
  // over the bare textarea's, and the textarea's own; then the same with #2250's :has() rule put back.
  const fixed = {
    xeon6975P: [[2.95, 1.5], [2.55, 1.25], [2.5, 1.2], [2.8, 1.5], [2.4, 1.2], [3.2, 1.6], [3.4, 1.8]],
    xeon8573C: [[3.2, 1.55]],
    epyc7763: [[4.05, 2]],
    epyc9V45: [[3.15, 1.75]],
    epyc9V74: [[3.5, 1.7], [3.6, 1.8]],
  };
  const slowed = {
    xeon6975P: [[4.9, 1.3], [5.85, 1.7], [5.4, 1.4], [5.6, 1.5], [5.9, 1.55]],
    xeon8573C: [[7, 2]],
    epyc7763: [[7.3, 1.9], [8.75, 2.3]],
    epyc9V74: [[6.5, 1.8], [7.4, 2]],
  };
  const keys = ([keyOverMs = 0, keyRefP50Ms = 0]: number[]) => ({ ...rest, ...startTimes(green), keyOverMs, keyRefP50Ms });
  const runs = (kinds: Record<string, number[][]>) => Object.values(kinds).flat();

  it("scales keypress to the runner's bare textarea, so every kind of runner passes the same code with room to spare", () => {
    for (const run of runs(fixed)) {
      expect(regressions(keys(run), baseline)).toEqual([]);
      // The fast 6975P sat at 91% of the p95 gate's limit, and failed PRs at it; none of these reads past 80%.
      const limit = regressionLimit("keyOverMs", ((run[1] ?? 0) * baseline.keyOverMs) / baseline.keyRefP50Ms) ?? 0;
      expect((run[0] ?? 0) / limit).toBeLessThan(0.8);
    }
  });

  it("fails #2250's slowdown, and a composer 40% slower, on every kind of runner", () => {
    for (const run of runs(slowed)) expect(regressions(keys(run), baseline).map((r) => r.metric)).toEqual(["keyOverMs"]);
    // Each fixed run's composer p50 (over plus the textarea) taking 40% longer.
    const slower = runs(fixed).map(([over = 0, ref = 0]) => [(over + ref) * 1.4 - ref, ref]);
    for (const run of slower) expect(regressions(keys(run), baseline).map((r) => r.metric)).toEqual(["keyOverMs"]);
  });
});

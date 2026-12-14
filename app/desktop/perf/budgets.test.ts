import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { keyTimes, regressions, startTimes, type Results } from "./budgets.ts";

const base: Results = { firstPaintMs: 300, firstPaintRefMs: 200, firstPaintOverMs: 100, chatShownMs: 500, chatOverMs: 300, idleMemoryMb: 200, idleRssMb: 500, scrollFps: 60, streamFps: 60, keyP95Ms: 6, keyRefP50Ms: 2, keyCpuPercent: 65, chatOpenBlankFrames: 0, chatOpenMovedPx: 0, botSettingsShownMs: 100 };

describe("budgets", () => {

  it("reports only the gated metrics that got worse past their limit", () => {
    // A slow runner (both launches slower, the app's overhead the same; both key presses twice as slow) and summed RSS
    // doubling are not regressions.
    expect(
      regressions({ firstPaintMs: 900, firstPaintRefMs: 800, firstPaintOverMs: 100, chatShownMs: 1100, chatOverMs: 300, idleMemoryMb: 260, idleRssMb: 1000, scrollFps: 61, streamFps: 59, keyP95Ms: 12, keyRefP50Ms: 4, keyCpuPercent: 65, chatOpenBlankFrames: 0, chatOpenMovedPx: 0, botSettingsShownMs: 300 }, base),
    ).toEqual([{ metric: "idleMemoryMb", value: 260, limit: 230, base: 200 }]);
    expect(regressions({ ...base, firstPaintOverMs: 161, chatOverMs: 391, scrollFps: 50, streamFps: 20, keyP95Ms: 8.1, keyCpuPercent: 100 }, base).map((r) => r.metric)).toEqual([
      "firstPaintOverMs",
      "chatOverMs",
      "scrollFps",
      "streamFps",
      "keyCpuPercent",
    ]);
  });
});

describe("CI's runs against perf/baseline-linux.json", () => {
  const baseline = JSON.parse(readFileSync(new URL("./baseline-linux.json", import.meta.url), "utf8")) as Results;
  const rest = { idleMemoryMb: 370, idleRssMb: 600, scrollFps: 60, streamFps: 60, keyP95Ms: baseline.keyP95Ms, keyRefP50Ms: baseline.keyRefP50Ms, keyCpuPercent: baseline.keyCpuPercent, chatOpenBlankFrames: 0, chatOpenMovedPx: 0, botSettingsShownMs: 100 };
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

  const round = (p50: number, work: number, thread: number) => ({ p50, p95: p50 * 2, slow: 0, work, thread });
  const keys = (extra: number) => ({
    ...rest,
    ...startTimes(green),
    ...keyTimes({
      rounds: [round(5.2, 0.78 + extra, 4), round(5.3, 0.8 + extra, 4), round(8.45, 1.4 + extra, 7)],
      bareRounds: [round(1.4, 0.1, 1.2), round(1.3, 0.1, 1.3), round(2.15, 0.2, 2.1)],
    }),
  });

  it("ignores presentation stalls that put the same composer 3.8, 4 and 6.3 ms over bare", () => {
    expect(keys(0).keyCpuPercent).toBeCloseTo(65);
    expect(regressions(keys(0), baseline)).toEqual([]);
  });

  it("fails a composer doing 2 ms more work per key", () => {
    expect(regressions(keys(2), baseline).map((result) => result.metric)).toEqual(["keyCpuPercent"]);
  });

  it("pairs the CPU samples before taking the median, so one busy round does not count", () => {
    const result = keyTimes({
      rounds: [round(5, 6, 8), round(5, 1, 4), round(10, 2, 8)],
      bareRounds: [round(1, 0.1, 1), round(2, 0.1, 2), round(4, 0.2, 4)],
    });
    expect(result.keyCpuPercent).toBe(50);
  });

  it("cannot pass without the paired renderer clock", () => {
    expect(() => keyTimes({ rounds: [round(5, 0.8, 4)], bareRounds: [round(1, 0.1, 0)] })).toThrow("missing keypress CPU");
  });
});

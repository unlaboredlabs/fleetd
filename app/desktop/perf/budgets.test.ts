import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { regressions, startTimes, type Results } from "./budgets.ts";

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

  it("passes both runs of main at 3d2ec3c and the restore, but catches another 120 ms before paint", () => {
    const launches = [
      {
        app: [566, 601, 615, 563, 578, 587, 589, 566, 574, 561],
        chat: [674, 705, 724, 665, 692, 691, 707, 670, 685, 667],
        bare: [261, 258, 274, 274, 277, 274, 407, 285, 284, 269],
      },
      {
        app: [602, 613, 599, 844, 618, 654, 635, 607, 635, 613],
        chat: [719, 732, 714, 974, 735, 777, 748, 722, 755, 732],
        bare: [294, 285, 277, 302, 294, 298, 291, 282, 272, 298],
      },
      {
        app: [618, 615, 608, 616, 608, 605, 606, 605, 607, 619],
        chat: [744, 730, 732, 734, 729, 725, 725, 725, 730, 739],
        bare: [300, 284, 277, 292, 294, 301, 299, 285, 287, 299],
      },
    ] as const;
    for (const { app, chat, bare } of launches) {
      const failures = (delay: number) => regressions({
        ...rest,
        ...startTimes({ app: app.map((ms) => ms + delay), chat: chat.map((ms) => ms + delay), bare }),
      }, baseline).map((failure) => failure.metric);
      expect(failures(0)).toEqual([]);
      expect(failures(120)).toContain("firstPaintOverMs");
    }
    expect(startTimes(launches[1])).toMatchObject({ firstPaintMs: 602, firstPaintRefMs: 277, chatShownMs: 719 });
  });
});

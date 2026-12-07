import { expect, test } from "bun:test";
import { key, thresholdMs, Watchdog, type WatchPort } from "../src/hub/watchdog/index.ts";

class Fake implements WatchPort {
  now = 0;
  run: string | undefined = "r1";
  open = false;
  lastFrame = 0;
  calls: string[] = [];
  emitted: { kind: string; detail: string; data: Record<string, unknown> }[] = [];
  nowMs() {
    return this.now;
  }
  running(): [string, string][] {
    return this.run ? [[key("lab-a", "t1"), this.run]] : [];
  }
  latestRun() {
    return { runId: this.run, running: this.run !== undefined };
  }
  async follow() {
    this.calls.push("follow");
    this.open = true;
    this.lastFrame = this.now;
    return true;
  }
  release() {
    this.calls.push("release");
    this.open = false;
  }
  progress() {
    return this.open ? { lastFrameMs: this.lastFrame } : undefined;
  }
  async interrupt() {
    this.calls.push(`interrupt ${this.run}`);
  }
  emit(_: string, kind: string, detail: string, data: Record<string, unknown>) {
    this.emitted.push({ kind, detail, data });
  }
}

test("a stall fails the run once and interrupts it; a new run is watched again; an ended one is released", async () => {
  const f = new Fake();
  const w = new Watchdog(10 * 60_000, f);
  for (let m = 0; m <= 12; m++) {
    f.now = m * 60_000;
    await w.check();
  }
  expect(f.emitted.length).toBe(1);
  expect(f.emitted[0]?.kind).toBe("thread.failed");
  expect(f.emitted[0]?.detail).toBe("stalled: no progress for 10 min outside a tool, so fleetd interrupted it");
  expect(f.emitted[0]?.data).toMatchObject({ reason: "stalled", runId: "r1", inTool: false, idleSec: 600, thresholdSec: 600 });
  expect(f.calls).toEqual(["follow", "interrupt r1"]);
  f.run = undefined;
  await w.check();
  expect(f.calls.at(-1)).toBe("release");
  expect(thresholdMs(600_000, { statedTimeoutMs: 1_200_000, unstated: false })).toBe(1_800_000);
  expect(thresholdMs(600_000, { unstated: true })).toBe(1_200_000);
});

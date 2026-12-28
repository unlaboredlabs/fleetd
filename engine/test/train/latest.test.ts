// The newest run of each check (./reruns.ts `latest`, the hub's train/github.ts `latest`): one
// per name, in first-seen order, and the same whatever order GitHub lists the runs in. A cancelled re-run listed after
// a passing run must not hide it, or the train would read a green head as red.
import { expect, test } from "bun:test";
import type { CheckRun } from "fleetd/hub/train/checks";
import { checks } from "fleetd/hub/train/rules";
import { latest } from "../../src/train/reruns.ts";

// The hub's counterexample: an older run still going, a newer one passed and a cancelled one after it read red listed
// one way and pending the other, where the passed one stands for the check.
test("cancelled and skipped reruns never stand in for the check that ran, whatever order they come in", () => {
  const job = (id: number, status: string, conclusion: string | null): CheckRun => ({ id, name: "ci", status, conclusion });
  const going = job(1, "in_progress", null);
  const passed = job(2, "completed", "success");
  const cancelled = job(3, "completed", "cancelled");
  const skipped = job(4, "completed", "skipped");
  for (const order of [
    [going, passed, cancelled, skipped],
    [passed, skipped, cancelled, going],
    [skipped, cancelled, passed, going],
  ]) {
    expect(latest(order)).toEqual([passed]);
    expect(checks(latest(order)).kind).toBe("green");
  }
});

// Machines that sleep: the jump in time asleep between two readings is a sleep, reported once; a short one isn't.
import { expect, test } from "bun:test";
import { inhibitWhy, sample, takeHold } from "../../src/node/power/index.ts";

// On a Mac only: a real IOPMAssertion, as `pmset -g assertions` lists it, and the mach clocks.
test.if(process.platform === "darwin")("macOS takes and releases a real power assertion, and reads time asleep", () => {
  const listed = () => Bun.spawnSync(["pmset", "-g", "assertions"]).stdout.toString();
  const hold = takeHold(inhibitWhy(2), () => {});
  expect(hold).toBeDefined();
  expect(listed()).toContain("fleetd: 2 agents running");
  hold!.release();
  expect(listed()).not.toContain("fleetd: 2 agents running");
  expect(sample()!.asleepMs).toBeGreaterThanOrEqual(0);
});

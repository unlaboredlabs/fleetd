import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { BENCH_JOB_RUNNER, JOB_RUNNER, OFFLINE_GRADER_VERSION } from "../../src/shared/jobs.ts";

test("only the Bench bundle carries the offline grader", () => {
  expect(OFFLINE_GRADER_VERSION).toBe(8);
  expect(BENCH_JOB_RUNNER).toContain("def supervise_grader(");
  expect(JOB_RUNNER).not.toContain("grader");
});

test.skipIf(process.platform !== "linux")("offline grader approval, archive, custody and closure", () => {
  const run = spawnSync("python3", ["-IB", join(import.meta.dir, "grader_cases.py")], { encoding: "utf8", timeout: 30000 });
  expect(run.stderr).not.toContain("FAILED");
  expect(run.status, run.stderr).toBe(0);
}, 35000);

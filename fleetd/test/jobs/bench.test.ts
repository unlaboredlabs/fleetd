import { expect, test } from "bun:test";
import { BENCH_JOB_RUNNER, JOB_RUNNER } from "../../src/shared/jobs.ts";

test.skipIf(process.platform !== "linux")("bench_journal.py checks durable gate coverage and fails closed on loss", () => {
  const run = Bun.spawnSync(["python3", "-B", "-m", "unittest", "discover", "-s", import.meta.dir, "-p", "test_bench_*.py"]);
  expect(run.stderr.toString()).toContain("\nOK");
  expect(run.exitCode).toBe(0);
}, 15000);

test("the ordinary runner contains no Bench service, cursor or cancellation path", () => {
  expect(BENCH_JOB_RUNNER).toEndWith(JOB_RUNNER);
  expect(BENCH_JOB_RUNNER).toContain("class Supervisor");
  expect(JOB_RUNNER).not.toContain("class Supervisor");
  expect(JOB_RUNNER).not.toContain("bench.stop");
  expect(JOB_RUNNER).not.toContain("bench.ack");
});

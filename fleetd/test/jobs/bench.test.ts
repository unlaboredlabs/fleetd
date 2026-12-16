import { expect, test } from "bun:test";
import { join } from "node:path";

test.skipIf(process.platform !== "linux")("bench_journal.py checks durable gate coverage and fails closed on loss", () => {
  const run = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "test_bench_journal.py")]);
  expect(run.stderr.toString()).toContain("\nOK");
  expect(run.exitCode).toBe(0);
}, 15000);

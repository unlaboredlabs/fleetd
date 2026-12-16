import { expect, test } from "bun:test";
import { basename, dirname, join } from "node:path";

test.skipIf(process.platform !== "linux")("bench_journal.py checks durable gate coverage and fails closed on loss", () => {
  for (const file of ["test_bench_journal.py", "../../../benchmark/ops/test_bench_gate.py"]) {
    const path = join(import.meta.dir, file);
    const run = Bun.spawnSync(["python3", "-B", "-m", "unittest", "discover", "-s", dirname(path), "-p", basename(path)]);
    expect(run.stderr.toString()).toContain("\nOK");
    expect(run.exitCode).toBe(0);
  }
}, 15000);

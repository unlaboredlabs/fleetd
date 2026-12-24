// How scripts/check.sh runs fleetd's tests before a push, on a computer that may be slower than its cores say.
//
//   bun scripts/run_tests.ts workers <stat>            how many files to run at once; <stat> is an earlier /proc/stat
//   bun scripts/run_tests.ts run <late> <argument>...  bun test <argument>..., and into <late> the files whose only
//                                                      failures are tests that ran past their time limit
//
// A test past its limit beside others may only have waited for the processor: `run` then exits 0 with the file in
// <late>, one a line, and whoever ran it must run each of those again by itself, where any failure counts. Every other
// failure (an assertion, an error, a file that doesn't load, a crash) exits 1 at once.
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

/** The free memory a file at a time asks for: a worker took up to 500 MB, and its tests' processes and temp files more. */
const WORKER_KB = 1_000_000;

/**
 * Files to run at once, 1 to 4: no more than the cores whose time this computer really got, and than fit in its free
 * memory. A computer that shares its processor is refused part of the time it asks for ("steal"), which shows only
 * while it works: <before> and <after> are /proc/stat around something busy. Without them (a Mac), the cores count.
 */
export function workers(cores: number, before = "", after = "", meminfo = ""): number {
  // user nice system idle iowait irq softirq steal, in ticks since the start.
  const ticks = (stat: string) => (/^cpu +(.*)$/m.exec(stat)?.[1] ?? "").split(" ").map(Number);
  const from = ticks(before);
  const spent = ticks(after).map((n, i) => n - (from[i] ?? 0));
  const [user = 0, nice = 0, system = 0, , , irq = 0, softirq = 0, steal = 0] = spent;
  const asked = user + nice + system + irq + softirq + steal;
  const got = asked > 0 ? 1 - steal / asked : 1;
  const free = Number(/^MemAvailable: +(\d+)/m.exec(meminfo)?.[1] ?? Infinity);
  return Math.max(1, Math.min(4, Math.round(cores * got), Math.floor(free / WORKER_KB)));
}

/**
 * The files of a failed `bun test` whose tests ran past their time limit, when nothing else failed; undefined when
 * anything did, or when the run's own count of failures isn't all accounted for. <report> is its JUnit report, where
 * only bun's own limit has this type and message with no text; an error outside a test is only in what it printed.
 */
export function late(code: number | null, printed: string, report: string): string[] | undefined {
  const end = printed.slice(printed.search(/^ *\d+ pass$(?![\s\S]*^ *\d+ pass$)/m));
  const failed = Number(/^ *(\d+) fail$/m.exec(end)?.[1] ?? 0);
  if (code !== 1 || failed === 0 || /^ *\d+ errors?$/m.test(end) || !/^Ran \d+ tests? across /m.test(end)) return;
  const files = [...report.matchAll(/<testcase [^>]*? file="([^"]+)"[^>]*>\s*<failure type="TimeoutError" message="test timed out" \/>/g)].map((m) => m[1]!);
  if (files.length !== failed || report.split("<failure").length - 1 !== failed) return;
  return [...new Set(files)];
}

async function run(into: string, args: string[]): Promise<number> {
  const report = join(tmpdir(), `run-tests-${process.pid}.xml`);
  const child = Bun.spawn(["bun", "test", "--reporter=junit", `--reporter-outfile=${report}`, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let tail = "";
  const pass = async (from: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
    const text = new TextDecoder();
    for await (const chunk of from) {
      to.write(chunk);
      tail = (tail + text.decode(chunk, { stream: true })).slice(-20_000);
    }
  };
  await Promise.all([pass(child.stdout, process.stdout), pass(child.stderr, process.stderr), child.exited]);
  if (child.exitCode === 0) return 0;
  const files = late(child.exitCode, Bun.stripANSI(tail), await Bun.file(report).text().catch(() => ""));
  if (!files) return child.exitCode || 1;
  writeFileSync(into, files.map((file) => `${file}\n`).join(""), { flag: "a" });
  console.log(`${files.length} test file${files.length === 1 ? "" : "s"} failed only on the time limit, beside others: each runs again by itself: ${files.join(" ")}`);
  return 0;
}

if (import.meta.main) {
  const [what, first, ...rest] = process.argv.slice(2);
  const read = (path = "") => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  if (what === "workers") {
    const before = read(first);
    console.log(workers(availableParallelism(), before, before && read("/proc/stat"), read("/proc/meminfo")));
  } else if (what === "run" && first && rest.length > 0) process.exit(await run(first, rest));
  else {
    console.error("bun scripts/run_tests.ts workers <stat> | run <late> <argument>...");
    process.exit(2);
  }
}

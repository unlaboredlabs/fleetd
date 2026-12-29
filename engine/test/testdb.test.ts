// A test run leaves no Postgres and no pooler behind, also when it is killed outright (scripts/testdb.ts `watch`), and
// one of more than a few files is known as such, to wait its turn on a busy machine (`testFiles`).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testFiles } from "../scripts/testdb.ts";
import { testEnv } from "./env.ts";

const dir = mkdtempSync(join(tmpdir(), "fleetd-testdb-"));
const testdb = join(import.meta.dir, "../scripts/testdb.ts");
const pids: number[] = [];
const sh = (script: string, ...args: string[]) => Bun.spawnSync(["sh", "-c", script, "sh", ...args], { env: testEnv() }).stdout.toString().trim();
const runs = (pid: number) => sh('ps -o args= -p "$1"', String(pid)).includes(dir);

afterAll(() => {
  for (const pid of pids) if (runs(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

/** A process that has `file` open and doesn't end by itself: stands for a server, or is someone reading along. */
function reader(file: string): number {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  const { pid } = Bun.spawn(["tail", "-f", file], { env: testEnv(), stdout: "ignore", stderr: "ignore" });
  pids.push(pid);
  return pid;
}

/** Stands for a pooler: a process with the command line test/harness.ts starts one with, which waits on its input. */
function pooler(config: string): number {
  const { pid } = Bun.spawn(["sh"], { argv0: `/usr/sbin/pgbouncer -d ${config}`, env: testEnv(), stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  pids.push(pid);
  return pid;
}

for (const next of ["", ", also when the next run clears its files at once"]) test(`a run killed outright: its one watcher, asleep until then, stops the server and the poolers it left, and nothing else${next}`, async () => {
  const kept = join(dir, next ? "cleared" : "left");
  const poolers = join(kept, "poolers");
  const data = join(kept, "data");
  const left = [reader(join(data, "postgresql.conf")), pooler(join(poolers, "one/pgbouncer.ini")), pooler(join(poolers, "two/pgbouncer.ini"))];
  const others = [pooler(join(kept, "poolers-of-another-run/one/pgbouncer.ini")), reader(join(poolers, "one/pgbouncer.ini"))];
  const script = `import { watch } from ${JSON.stringify(testdb)};
watch(${JSON.stringify(poolers)}, { pid: ${left[0]}, data: ${JSON.stringify(data)} });
console.log("up");
setInterval(() => {}, 1e6);`;
  const run = Bun.spawn([process.execPath, "-e", script], { env: testEnv(), stdout: "pipe", stderr: "inherit" });
  await run.stdout.getReader().read();

  const watchers = sh('pgrep -f "watch $1 "', poolers).split("\n").filter(Boolean);
  expect(watchers).toHaveLength(1);
  expect(sh('pgrep -P "$1"', watchers[0] as string)).toBe(""); // it runs nothing, such as a sleep, while it waits
  expect(left.map(runs)).toEqual([true, true, true]);

  if (next) rmSync(kept, { recursive: true });
  run.kill("SIGKILL");
  for (const end = Date.now() + 15_000; (left.some(runs) || existsSync(poolers)) && Date.now() < end; ) await Bun.sleep(50);
  expect(left.map(runs)).toEqual([false, false, false]);
  expect(existsSync(poolers)).toBe(false);
  expect(others.map(runs)).toEqual([true, true]);
}, 30_000);

test("a run asks for a place once, also where the machine hands out none and says nothing", () => {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const again = `import { queueFor } from ${JSON.stringify(testdb)}; console.log(queueFor(["bun", "test"]) ?? "it goes on");`;
  writeFileSync(join(bin, "fleetd-heavy"), `#!/bin/sh\necho "asked to run $3 $4"\nexec "$1" -e '${again}'\n`, { mode: 0o755 });
  const run = Bun.spawnSync([process.execPath, testdb, "bun", "test"], { env: { ...testEnv(), PATH: `${bin}:${testEnv().PATH}` } });
  expect(run.stdout.toString()).toBe("asked to run bun test\nit goes on\n");
});

test("how many files a test run has: the ones it names or filters, else all of them; another command has none", () => {
  const few = ["bun", "test", "--parallel=4", "--timeout", "20000", "./test/testdb.test.ts", "test/schema.test.ts"];
  expect(testFiles(few)).toBe(2);
  expect(testFiles(["bun", "test", "-t", "test", "test/schema.test.ts"])).toBe(1);
  const chat = testFiles(["bun", "test", "test/chat/"]);
  const all = testFiles(["bun", "test", "--parallel=4", "--shard=2/8"]);
  expect(chat).toBeGreaterThan(2);
  expect(all).toBeGreaterThan(chat);
  expect(testFiles(["bun", "scripts/sees.ts"])).toBe(0);
});

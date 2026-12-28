// A test run leaves no Postgres and no pooler behind, also when it is killed outright (scripts/testdb.ts `watch`), and
// one of more than a few files is known as such, to wait its turn on a busy machine (`testFiles`).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testFiles } from "../scripts/testdb.ts";
import { testEnv } from "./env.ts";

const dir = mkdtempSync(join(tmpdir(), "fleetd-testdb-"));
const pids: number[] = [];
const sh = (script: string, ...args: string[]) => Bun.spawnSync(["sh", "-c", script, "sh", ...args], { env: testEnv() }).stdout.toString().trim();
const runs = (pid: number) => sh('ps -o args= -p "$1"', String(pid)).includes(dir);

afterAll(() => {
  for (const pid of pids) if (runs(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

/** Stands for a server or a pooler: a process that names the file it was started on and doesn't end by itself. */
function daemon(file: string): number {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  const { pid } = Bun.spawn(["tail", "-f", file], { env: testEnv(), stdout: "ignore", stderr: "ignore" });
  pids.push(pid);
  return pid;
}

test("a run killed outright: its one watcher, asleep until then, stops the server and the poolers it left, and nothing else", async () => {
  const poolers = join(dir, "poolers");
  const data = join(dir, "data");
  const pooler = (name: string, config = join(poolers, name, "pgbouncer.ini")) => {
    const pid = daemon(config);
    mkdirSync(join(poolers, name), { recursive: true });
    writeFileSync(join(poolers, name, "pgbouncer.pid"), `${pid}\n`);
    return pid;
  };
  const left = [daemon(join(data, "postgresql.conf")), pooler("one"), pooler("two")];
  const another = pooler("ended", join(dir, "another program's")); // the pid of one that ended is another program's by now
  const script = `import { watch } from ${JSON.stringify(join(import.meta.dir, "../scripts/testdb.ts"))};
watch(${JSON.stringify(poolers)}, { pid: ${left[0]}, data: ${JSON.stringify(data)} });
console.log("up");
setInterval(() => {}, 1e6);`;
  const run = Bun.spawn([process.execPath, "-e", script], { env: testEnv(), stdout: "pipe", stderr: "inherit" });
  await run.stdout.getReader().read();

  const watchers = sh('pgrep -f "watch $1 "', poolers).split("\n").filter(Boolean);
  expect(watchers).toHaveLength(1);
  expect(sh('pgrep -P "$1"', watchers[0] as string)).toBe(""); // it runs nothing, such as a sleep, while it waits
  expect(left.map(runs)).toEqual([true, true, true]);

  run.kill("SIGKILL");
  for (const end = Date.now() + 15_000; (left.some(runs) || existsSync(poolers)) && Date.now() < end; ) await Bun.sleep(50);
  expect(left.map(runs)).toEqual([false, false, false]);
  expect(existsSync(poolers)).toBe(false);
  expect(runs(another)).toBe(true);
}, 30_000);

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

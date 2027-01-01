// CI's test jobs: runs the test files named in $TESTS, four at a time in their order, and keeps how each ended.
//
//   bun fleetd/scripts/reuse/tests.ts <results.gz>
//
// Each runs in a process of its own, traced (trace.ts), so what its result holds for is known. What a test prints is printed
// whole when it ends, as `bun test` prints it. Exits 1 when any failed, each named at the end.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inputs, Tree } from "./record.ts";
import { type Ran, traced } from "./run.ts";
import { Store } from "./store.ts";
import { type Test, testEnv, testsOf, where } from "./suites.ts";

/** The job whose lines in ci.yml these tests run by. */
export const JOB = "fleetd-tests";

/** Whether this computer's network leads anywhere: a default route, but the loopback's own. */
function leadsOut(): boolean {
  const lines = (file: string) => readFileSync(file, "utf8").split("\n").map((line) => line.trim().split(/\s+/));
  const v4 = lines("/proc/net/route").some(([, to, , , , , , mask]) => to === "00000000" && mask === "00000000");
  return v4 || lines("/proc/net/ipv6_route").some(([to, bits, ...rest]) => /^0+$/.test(to ?? "") && bits === "00" && rest.at(-1) !== "lo");
}

/** Adds to `kept` how `test` ended in `repo`, or says why that can't be kept. */
export function add(kept: Store, test: Pick<Test, "name" | "suite">, setting: string, ran: Ran, tree: Tree, repo: string): string | undefined {
  kept.took(test.name, ran.ms);
  const read = ran.reads ? inputs(ran.reads, tree, repo, test.suite.dir, test.suite.scratch) : { why: "its trace has no end" };
  if ("why" in read) {
    if (ran.code !== 0) kept.fail(test.name);
    return `${test.name}: ${read.why}`;
  }
  const all = [...new Set([...read.inputs, ...test.suite.also])];
  kept.add({ test: test.name, setting, passed: ran.code === 0, inputs: all, hash: tree.hash(all) }, Date.now());
  return undefined;
}

async function main(names: string[], out: string): Promise<number> {
  const repo = resolve(import.meta.dir, "../../..");
  const tree = await Tree.read(repo);
  const known = new Map(testsOf(tree).map((test) => [test.name, test]));
  const queue = names.map((name): Test => {
    const test = known.get(name);
    if (!test) throw new Error(`no such test: ${name}`);
    return test;
  });
  const setting = where(repo, JOB);
  const kept = Store.empty();
  const env = testEnv(process.env);
  // Outside the checkout: a git a test starts in an empty folder would find this repository's.
  const tmp = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "tests-"));
  env.TMPDIR = tmp;
  // A git that needs no repository looks for one all the same, and any commit changes what it would read of ours.
  env.GIT_CEILING_DIRECTORIES = repo;
  let stop: (() => void) | undefined;
  if (queue.some((test) => test.suite.dir === "engine")) {
    const { up } = await import("../../../engine/scripts/testdb.ts");
    const db = await up();
    stop = db.stop;
    Object.assign(env, { ...db.env, TMPDIR: tmp });
  }
  // Where sudo asks for a password no test can use it either.
  const sudo = queue.some((test) => test.how === "sudo") && Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0;
  const alone = !leadsOut();
  const failed: string[] = [];
  const notKept: string[] = [];
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, availableParallelism()) }, async () => {
        for (let test; (test = queue.shift()); ) {
          const ran = await traced(repo, test.suite.dir, test.file.slice(test.suite.dir.length + 1), { ...env, ...test.env }, tmp, test.suite.args, test.how === "sudo" && !sudo ? undefined : test.how);
          // Not process.stdout.write: what a slow reader hasn't taken of that yet is lost at process.exit.
          console.log(`${test.name}: ${ran.code === 0 ? "passed" : `failed (exit ${ran.code})`} in ${Math.round(ran.ms)} ms\n${ran.output}`);
          if (ran.reads?.sudo && test.how !== "sudo") {
            console.log(`${test.name} starts sudo, which does nothing under a trace: name it in SUDO (suites.ts)`);
            ran.code ||= 1;
          }
          if (ran.code !== 0) failed.push(test.name);
          // A look for another computer that finds none ends the same way each time.
          if (alone) ran.reads?.net.clear();
          const why = add(kept, test, setting, ran, tree, repo);
          if (why) notKept.push(why);
        }
      }),
    );
  } finally {
    stop?.();
    rmSync(tmp, { recursive: true, force: true });
  }

  for (const why of notKept) console.log(`not kept: ${why}`);
  // A test that changed the checkout may have changed what the others read.
  const changed = Bun.spawnSync(["git", "-C", repo, "status", "--porcelain", "--untracked-files=no"]).stdout.toString().trim();
  if (changed) console.log(`nothing kept: the tests changed the checkout:\n${changed}`);
  else writeFileSync(out, kept.bytes());
  console.log(`${names.length} test files, ${failed.length} failed`);
  for (const name of failed) console.log(`::error::${name} failed`);
  return failed.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  const [out] = process.argv.slice(2);
  const names = (process.env.TESTS ?? "").split(" ").filter(Boolean);
  if (!out || names.length === 0) throw new Error("TESTS='<names>' bun fleetd/scripts/reuse/tests.ts <results.gz>");
  process.exit(await main(names, out));
}

// scripts/check.sh on a slow computer (fleetd/scripts/run_tests.ts): a test past its time limit beside others gets one
// more run by itself, and nothing else does. check.sh itself runs, in a small repo whose plan names one test file.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { late, workers } from "../scripts/run_tests.ts";
import { tempHome } from "./helpers.ts";

const root = join(import.meta.dir, "../..");

describe("how check.sh ends", () => {
  const home = tempHome();
  afterAll(() => home.done());

  /** check.sh in a repo whose only fleetd test file has this body; `runs` counts how often it was loaded. */
  function check(name: string, body: string) {
    const repo = join(home.dir, name);
    const runs = join(home.dir, `${name}.runs`);
    const files: Record<string, string> = {
      "fleetd/scripts/check_scope.ts": 'console.log("needed=(fleetd) run_fleetd=1 fleetd_tests=(./test/a.test.ts)");\n',
      "fleetd/package.json": '{ "scripts": { "gen:check": "true" } }\n',
      "fleetd/bun.lock": "",
      "fleetd/scripts/old-sqlite-check.ts": "",
      "fleetd/test/timings.json": '{ "version": 1, "files": {} }\n',
      "fleetd/test/a.test.ts": `import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(runs)}, "x");
const run = readFileSync(${JSON.stringify(runs)}, "utf8").length;
const slow = () => Bun.sleep(3_000);
${body}`,
      ".github/migrations-check.mjs": "",
      ".github/personal-check.mjs": "",
      ".github/supplier-check.mjs": "",
      "scripts/settings-paths.test.ts": 'import { test } from "bun:test";\ntest("ok", () => {});\n',
      "scripts/reverts.sh": "#!/bin/sh\n",
      "fleetd/node_modules/.bin/tsc": "#!/bin/sh\n",
      "fleetd/node_modules/.bin/tsc-rs": "#!/bin/sh\n",
      "fleetd/node_modules/.bun-tag": "",
      ".gitignore": "node_modules\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
      if (text.startsWith("#!")) chmodSync(join(repo, path), 0o755);
    }
    // Written in one tick with the installed packages' mark, the lockfile isn't older than it, and check.sh installs.
    utimesSync(join(repo, "fleetd/bun.lock"), 1, 1);
    copyFileSync(join(root, "scripts/check.sh"), join(repo, "scripts/check.sh"));
    copyFileSync(join(root, "fleetd/scripts/run_tests.ts"), join(repo, "fleetd/scripts/run_tests.ts"));
    const git = (...args: string[]) => {
      const out = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
      if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
      return out.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "main");
    git("remote", "add", "origin", repo);
    // No slot of the machine's: this run is the check's own, or CI's.
    const out = spawnSync("scripts/check.sh", [], { cwd: repo, encoding: "utf8", env: { ...process.env, FLEETD_HEAVY_SLOT: "1" } });
    const marks = join(repo, ".git/fleetd-checked");
    const pushable = existsSync(marks) && readFileSync(marks, "utf8").split("\n").includes(git("rev-parse", "HEAD^{tree}"));
    return { code: out.status, last: out.stdout.trim().split("\n").at(-1), out: out.stdout, runs: readFileSync(runs, "utf8").length, pushable };
  }

  test("a test past its limit that passes alone: pushable, and the file is named", () => {
    const got = check("once", 'test("a", async () => { if (run === 1) await slow(); }, 500);');
    expect(got).toMatchObject({ code: 0, runs: 2, pushable: true, last: expect.stringMatching(/^check\.sh: pushable /) });
    expect(got.out).toContain("again alone: test/a.test.ts");
  }, 60_000);

  test("a test past its limit alone too: failed", () => {
    const got = check("twice", 'test("a", slow, 500);');
    expect(got).toMatchObject({ code: 1, runs: 2, pushable: false, last: expect.stringMatching(/^check\.sh: failed fleetd /) });
  }, 60_000);

  test("a failed assertion: failed, never run again, though another test ran past its limit and it would pass", () => {
    const got = check("wrong", 'test("a", () => expect(run).toBe(2));\ntest("b", slow, 500);');
    expect(got).toMatchObject({ code: 1, runs: 1, pushable: false, last: expect.stringMatching(/^check\.sh: failed fleetd /) });
  }, 60_000);
});

describe("only the time limit", () => {
  const limit = '<failure type="TimeoutError" message="test timed out" />';
  const report = (...failures: string[]) => failures.map((failure, i) => `<testcase name="t &gt; ${i}" time="5" file="test/${i}.test.ts" line="1">\n${failure}\n</testcase>`).join("\n");
  const printed = (fail: number, more = "") => `(fail) x\n\n 3 pass\n ${fail} fail\n${more} 9 expect() calls\nRan 5 tests across 2 files. [1.00s]\n`;

  test("names its files", () => expect(late(1, printed(2), report(limit, limit))).toEqual(["test/0.test.ts", "test/1.test.ts"]));
  test.each([
    ["an error thrown as a time limit's", 1, printed(1), report('<failure type="TimeoutError" message="test timed out">TimeoutError: test timed out</failure>')],
    ["a file that crashed", 1, printed(2), report(limit, '<failure type="Error" message="worker process crashed before reporting results" />')],
    ["an error between tests or a file that doesn't load", 1, printed(1, " 1 error\n"), report(limit)],
    ["a failure the report lacks", 1, printed(2), report(limit)],
    ["a run that was cut off", 1, "(fail) x\n", report(limit)],
    ["a run that was killed", null, printed(1), report(limit)],
  ])("%s isn't one", (_, code, out, xml) => expect(late(code, out, xml)).toBeUndefined());
});

test("as many files at once as the processor time and memory it gets", () => {
  // user nice system idle iowait irq softirq steal
  const before = "cpu  1000 0 1000 9000 0 0 0 5000 0 0\ncpu0 1 1 1 1\n";
  const after = (steal: number) => `cpu  ${1000 + 80 * (1 - steal)} 0 ${1000 + 20 * (1 - steal)} 9500 0 0 0 ${5000 + 100 * steal} 0 0\n`;
  const free = (gb: number) => `MemTotal: 8000000 kB\nMemAvailable: ${gb * 1_000_000} kB\n`;
  expect(workers(4, before, after(0.04), free(6))).toBe(4);
  expect(workers(4, before, after(0.55), free(6))).toBe(2);
  expect(workers(2, before, after(0.55), free(3))).toBe(1);
  expect(workers(4, before, after(0), free(2.5))).toBe(2);
  expect(workers(4, before, after(0.99), free(0.2))).toBe(1);
  expect(workers(16, before, after(0), free(60))).toBe(4);
  expect(workers(8)).toBe(4);
});

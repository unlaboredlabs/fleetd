// CI's plan (scripts/reuse/): whose results it takes, which tests it runs and in how many jobs. That a result holds only for
// the same inputs is shown on a real run in test/blackbox/reuse.test.ts.
import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { adopt, type Api } from "../scripts/reuse/adopt.ts";
import { keep } from "../scripts/reuse/keep.ts";
import { adopted, fixed, forks, from, parts } from "../scripts/reuse/plan.ts";
import { Tree } from "../scripts/reuse/record.ts";
import { on, Store } from "../scripts/reuse/store.ts";
import { SUITES, testsOf, UNTRACED, where } from "../scripts/reuse/suites.ts";
import { JOB } from "../scripts/reuse/tests.ts";

const tree = (files: Record<string, string>) => new Tree("t", Object.entries(files).map(([path, sha]) => `100644 blob ${sha}\t${path}\0`).join(""));
const result = (test: string, at: Tree, inputs: string[], passed = true) => ({ test, setting: "s", passed, inputs, hash: at.hash(inputs) });
const OWN = { repository_id: 1, head_repository_id: 1 };
const FORK = { repository_id: 1, head_repository_id: 2 };

/** GitHub with these artifacts: each its run, whose code that ran, and the store in it. A run began in the order of its number, and its first try passed unless `runs` says otherwise; a later try always did. `going`: main's that still go. */
function github(all: { id: number; name: string; run: number; of: typeof OWN; store?: Store; expired?: boolean }[], runs: Record<number, { conclusion?: string | null; path?: string }> = {}, going: number[] = []) {
  const read: number[] = [];
  const api: Api = async (path) => {
    const zip = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(path)?.[1];
    if (zip) {
      read.push(Number(zip));
      return new Response(all.find((a) => a.id === Number(zip))!.store!.bytes() as Uint8Array<ArrayBuffer>);
    }
    const latest = /^\/actions\/runs\/(\d+)$/.test(path);
    if (latest) return Response.json({ path: ".github/workflows/ci.yml", conclusion: "success", run_attempt: 2 });
    const asked = /^\/actions\/runs\/(\d+)\/attempts\/1$/.exec(path)?.[1];
    if (asked) return Response.json({ path: ".github/workflows/ci.yml", conclusion: going.includes(Number(asked)) ? null : "success", ...runs[Number(asked)] });
    if (path.startsWith("/actions/workflows/ci.yml/runs?branch=main&event=push&")) return Response.json({ workflow_runs: [...going.map((id) => ({ id, status: "in_progress" })), { id: 9, status: "completed" }] });
    const name = /[?&]name=([^&]+)/.exec(path)?.[1];
    const run = /^\/actions\/runs\/(\d+)\//.exec(path)?.[1];
    const found = all.filter((a) => (name ? a.name === name : a.run === Number(run)));
    return Response.json({ artifacts: found.map((a) => ({ id: a.id, name: a.name, expired: a.expired ?? false, created_at: new Date(Date.UTC(2026, 0, 1) + a.run * 60_000).toISOString(), workflow_run: { id: a.run, ...a.of } })) });
  };
  return { api, read };
}

test("a pull request's results are its newest run's, all its parts together", async () => {
  const now = tree({ a: "1", b: "1" });
  const [old, taken, ran] = [Store.empty(), Store.empty(), Store.empty()];
  taken.add(result("a.test.ts", now, ["a"]), 1);
  ran.add(result("b.test.ts", now, ["b"]), 1);
  const { api, read } = github([
    { id: 1, name: "passes-7-0", run: 10, of: OWN, store: old },
    { id: 2, name: "passes-7-0", run: 11, of: OWN, store: taken },
    { id: 3, name: "passes-7-1", run: 11, of: OWN, store: ran },
    { id: 4, name: "lab-factory-logs", run: 11, of: OWN },
  ]);
  const found = await adopt(api, 7);
  expect(found?.run).toBe(11);
  expect(["a.test.ts", "b.test.ts"].map((name) => found!.store.holds(name, "s", now))).toEqual([true, true]);
  expect(read.sort()).toEqual([2, 3]);
});

test("the newest run is the one that began last, not the one whose artifact has the highest number", async () => {
  const now = tree({ a: "1" });
  const store = Store.empty();
  store.add(result("a.test.ts", now, ["a"]), 1);
  const { api } = github([
    { id: 9, name: "passes-7-0", run: 10, of: OWN, store: Store.empty() },
    { id: 2, name: "passes-7-0", run: 11, of: OWN, store },
  ]);
  expect((await adopt(api, 7))?.run).toBe(11);
});

test("nothing is taken from a cancelled run, a later try of it passed or not, or another workflow's: the newest before it counts", async () => {
  const now = tree({ a: "1" });
  const store = Store.empty();
  store.add(result("a.test.ts", now, ["a"]), 1);
  const all = [
    { id: 1, name: "passes-7-0", run: 10, of: OWN, store: Store.empty() },
    { id: 2, name: "passes-7-0", run: 11, of: OWN, store },
    { id: 3, name: "passes-7-1", run: 11, of: OWN, store },
  ];
  for (const run of [{ conclusion: "cancelled" }, { conclusion: "timed_out" }, { path: ".github/workflows/other.yml" }]) {
    const { api, read } = github(all, { 11: run });
    const found = await adopt(api, 7);
    expect(found?.run).toBe(10);
    expect(found?.store.holds("a.test.ts", "s", now)).toBe(false);
    expect(read).toEqual([1]);
  }
  // A red run's own passes are passes: its red test runs again, the others don't. And a job that ended left its own in a run that hasn't.
  for (const conclusion of ["failure", null]) expect((await adopt(github(all, { 11: { conclusion } }).api, 7))?.store.holds("a.test.ts", "s", now)).toBe(true);
});

test("what a fork's pull request left is never read, whatever it is named and however new", async () => {
  const now = tree({ a: "1" });
  const forged = Store.empty();
  forged.add(result("a.test.ts", now, ["a"]), 1);
  const alone = github([{ id: 9, name: "passes-7-0", run: 20, of: FORK, store: forged }]);
  expect(await adopt(alone.api, 7)).toBeUndefined();
  expect(alone.read).toEqual([]);

  const beside = github([
    { id: 1, name: "passes-7-0", run: 10, of: OWN, store: Store.empty() },
    { id: 9, name: "passes-7-0", run: 20, of: FORK, store: forged },
    { id: 10, name: "passes-7-1", run: 10, of: FORK, store: forged },
  ]);
  const found = await adopt(beside.api, 7);
  expect(found?.run).toBe(10);
  expect(found?.store.holds("a.test.ts", "s", now)).toBe(false);
  expect(beside.read).toEqual([1]);
});

test("a pull request tested right after a merge takes what main's run of that merge has so far, and never a fork's", async () => {
  const now = tree({ a: "1", b: "1", c: "1" });
  const [took, ran, red, forged] = [Store.empty(), Store.empty(), Store.empty(), Store.empty()];
  took.add(result("a.test.ts", now, ["a"]), 1);
  ran.add(result("b.test.ts", now, ["b"]), 1);
  red.add(result("b.test.ts", now, ["b"], false), 1);
  forged.add(result("c.test.ts", now, ["c"]), 1);
  const all = [
    { id: 1, name: "passes-main-0", run: 10, of: OWN, store: took },
    { id: 2, name: "passes-main-3", run: 10, of: OWN, store: ran },
    { id: 3, name: "passes-main-0", run: 12, of: FORK, store: forged },
    { id: 4, name: "passes-main-0", run: 9, of: OWN, store: forged },
  ];
  const holds = async (gh: ReturnType<typeof github>, run = 20) => {
    const store = await adopted(gh.api, [7], run, false);
    return ["a.test.ts", "b.test.ts", "c.test.ts"].map((name) => store.holds(name, "s", now));
  };
  expect(await holds(github(all, {}, [10, 12]))).toEqual([true, true, false]);
  // Its own run is no other's, and one that ended is in what main keeps.
  expect(await holds(github(all, {}, [10]), 10)).toEqual([false, false, false]);
  expect(await holds(github(all))).toEqual([false, false, false]);
  // Nor one that was cancelled and begun again: it goes on as its second try, and what is there is the first's.
  expect(await holds(github(all, { 10: { conclusion: "cancelled" } }, [10]))).toEqual([false, false, false]);
  // What failed there fails here: the test runs, whatever else passed it.
  expect(await holds(github([...all, { id: 5, name: "passes-main-4", run: 10, of: OWN, store: red }], {}, [10]))).toEqual([true, false, false]);
});

test("a plan takes all main's runs that still go have, or plans as if they weren't there", async () => {
  const [now, before] = [tree({ a: "1", b: "1", c: "1" }), tree({ a: "2", b: "2", c: "2" })];
  const store = (...each: [string, boolean, Tree?][]) => {
    const one = Store.empty();
    for (const [name, passed, at = now] of each) one.add(result(name, at, [name[0]!], passed), 1);
    return one;
  };
  const main = (id: number, run: number, one: Store) => ({ id, name: `passes-main-${id}`, run, of: OWN, store: one });
  // The pull request passed a and failed b. Main's runs failed a, each on another version of it, and passed b and c.
  const pull = { id: 1, name: "passes-7-0", run: 8, of: OWN, store: store(["a.test.ts", true], ["b.test.ts", false]) };
  const theirs = [main(2, 11, store(["a.test.ts", false, before], ["c.test.ts", true])), main(3, 10, store(["a.test.ts", false], ["b.test.ts", true]))];
  const holds = async (going: number[], { answer = (_: string): Response | undefined => undefined, spare = undefined as number | undefined, all = [pull, ...theirs], runs = {}, kept = Store.empty() } = {}) => {
    const { api } = github(all, runs, going);
    const paths: string[] = [];
    const asked: Api = async (path) => {
      paths.push(path);
      const its = answer(path) ?? (await api(path));
      if (spare !== undefined) its.headers.set("x-ratelimit-remaining", `${spare}`);
      return its;
    };
    const found = kept.merge(await adopted(asked, [7], 20, false)).settle();
    return { holds: ["a.test.ts", "b.test.ts", "c.test.ts"].map((name) => found.holds(name, "s", now)), paths };
  };
  const log = spyOn(console, "log").mockImplementation(() => {});
  using _ = log;
  const without = [true, false, false];
  expect((await holds([])).holds).toEqual(without);
  expect((await holds([11, 10])).holds).toEqual([false, false, true]);
  expect((await holds([11, 10], { spare: 300 })).holds).toEqual([false, false, true]);
  expect(log).not.toHaveBeenCalled();

  const busy = (end: string) => ({ answer: (path: string) => (path.endsWith(end) ? new Response("", { status: 429 }) : undefined) });
  for (const end of ["/2/zip", "/3/zip", "/runs/11/attempts/1", "/runs/10/artifacts?per_page=100", "&event=push&per_page=100"]) expect((await holds([11, 10], busy(end))).holds).toEqual(without);
  expect((await holds([15, 14, 13, 12, 11, 10])).holds).toEqual(without);
  expect((await holds([14, 13, 12, 11, 10])).holds).toEqual([false, false, true]);
  expect((await holds([11, 10], { runs: { 11: { conclusion: "cancelled" } } })).holds).toEqual(without);
  log.mockClear();
  const few = await holds([11, 10], { spare: 299 });
  expect(few.holds).toEqual(without);
  expect(few.paths.filter((path) => !path.includes("passes-7-") && !path.includes("/runs/8/") && !path.endsWith("/1/zip"))).toEqual([]);
  expect(log.mock.calls).toEqual([["main's runs that still go: not read with 299 requests left this hour"]]);

  // Read after all of the pull request's own.
  const { paths } = await holds([11, 10]);
  expect(paths.findIndex((path) => path.includes("/workflows/"))).toBe(paths.findIndex((path) => path.endsWith("/1/zip")) + 1);

  // However many other failures they bring, one main kept on these inputs still counts.
  const kept = store(["a.test.ts", false], ...[2, 3, 4, 5].map((i): [string, boolean, Tree] => ["a.test.ts", false, tree({ a: `${i}` })]));
  const more = main(2, 11, store(...[6, 7, 8].map((i): [string, boolean, Tree] => ["a.test.ts", false, tree({ a: `${i}` })]), ["c.test.ts", true]));
  expect((await holds([11], { all: [pull, more], kept })).holds).toEqual([false, false, true]);
});

test("a push to main asks for the pull requests its commits' subjects name, a batch for the ones in it", () => {
  const commits = [{ message: "Two at once (#12)\n\nAs #3 did." }, { message: "batch: One (#13); Other (#14) (#15)" }];
  expect(from({ commits })).toEqual([12, 13, 14, 15]);
  const pull = (ref: string) => ({ pull_request: { number: 15, title: "batch: One (#13); Other (#14)", head: { ref, repo: { id: 1 } }, base: { repo: { id: 1 } } } });
  expect(from(pull("fleetd/train/batch"))).toEqual([15, 13, 14]);
  expect(from(pull("another"))).toEqual([15]);
});

test("a fork's pull request takes nothing kept, a deleted fork's neither", () => {
  const pull = (repo: { id: number } | null) => ({ pull_request: { number: 15, title: "", head: { ref: "a", repo }, base: { repo: { id: 1 } } } });
  expect([pull({ id: 2 }), pull(null), pull({ id: 1 }), { commits: [] }].map(forks)).toEqual([true, true, false, false]);
});

test("each test runs once, the slowest first, in no more jobs than its time needs", () => {
  const some = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}`, ms: 1000 + i, engine: i === 3 }));
  expect(parts([])).toEqual([]);
  const [one, ...none] = parts(some);
  expect(none).toEqual([]);
  expect(one!.engine).toBe(true);
  expect(one!.names.split(" ").slice(0, 2)).toEqual(["t39", "t38"]);
  const many = parts(some.map((each) => ({ ...each, ms: each.ms * 20 })));
  expect(many.length).toBeGreaterThan(2);
  expect(many.flatMap((part) => part.names.split(" ")).sort()).toEqual(some.map((each) => each.name).sort());
  // One long file sets the end: more jobs than reach it are no use.
  expect(parts([{ name: "long", ms: 200_000, engine: false }, ...some]).length).toBe(1);
  expect(parts(some.map((each) => ({ ...each, ms: 1_000_000 }))).length).toBeLessThanOrEqual(9);
});

test("on main a test file is always in the job of the same number, whatever runs beside it", () => {
  const some = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}`, ms: 1000 + i, engine: i === 3 }));
  const all = fixed(some);
  const at = (jobs: ReturnType<typeof fixed>, name: string) => jobs.find((job) => job.names.split(" ").includes(name))?.part;
  expect(all.flatMap((job) => job.names.split(" ")).sort()).toEqual(some.map((each) => each.name).sort());
  expect(all.every((job) => job.part >= 1 && job.part <= 9)).toBe(true);
  for (const { name } of some) expect(at(fixed([{ name, ms: 90_000, engine: false }]), name)).toBe(at(all, name)!);
  expect(all.filter((job) => job.engine).map((job) => job.part)).toEqual([at(all, "t3")!]);
  expect(fixed([])).toEqual([]);
});

test("a store survives being written and read, and a broken one is empty", () => {
  const now = tree({ a: "1", b: "1" });
  const store = Store.empty();
  store.add(result("a.test.ts", now, ["a", "b"]), 1);
  store.took("a.test.ts", 12.4);
  const again = Store.from(store.bytes());
  expect(again.holds("a.test.ts", "s", now)).toBe(true);
  expect(again.holds("a.test.ts", "another", now)).toBe(false);
  expect(again.holds("a.test.ts", "s", tree({ a: "1", b: "2" }))).toBe(false);
  expect(again.ms("a.test.ts")).toBe(12);
  expect(Store.from(new Uint8Array([1, 2, 3])).size).toBe(0);
  expect(Store.from(undefined).size).toBe(0);
  expect(again.tidy(2, () => false).size).toBe(0);
  expect(again.tidy(15 * 24 * 60 * 60_000, () => true).size).toBe(0);
  expect(again.tidy(2, () => true).holds("a.test.ts", "s", now)).toBe(true);
});

test("a failure on the same inputs keeps a test running, however many passes follow", () => {
  const now = tree({ a: "1" });
  const store = Store.empty();
  store.add(result("a.test.ts", now, ["a"], false), 1);
  for (let i = 0; i < 9; i++) store.add(result("a.test.ts", tree({ a: `${i}` }), ["a"]), 1);
  expect(store.holds("a.test.ts", "s", tree({ a: "8" }))).toBe(true);
  expect(store.holds("a.test.ts", "s", now)).toBe(false);
  // Other failures don't push it out either, until main drops all but the newest five.
  for (const i of [11, 12, 13, 14, 15]) store.add(result("a.test.ts", tree({ a: `${i}` }), ["a"], false), 1);
  store.add(result("a.test.ts", now, ["a"]), 1);
  expect(store.holds("a.test.ts", "s", now)).toBe(false);
  expect([store.size, store.tidy(2, () => true).size]).toEqual([4 + 6, 4 + 5]);
});

test("a pass on a newer runner image counts on an older one, never the other way round, and a failure on either counts on both", () => {
  const now = tree({ a: "1" });
  const [old, mid, late] = ["20261207.648", "20261216.650", "20261216.650.1"];
  // Each image the test ran on and how it ended, then on which of the three it needs no run.
  const held = (ran: Record<string, boolean>, at = now) => {
    const store = Store.empty();
    for (const [version, passed] of Object.entries(ran)) store.add({ ...result("a.test.ts", now, ["a"], passed), setting: on("s", version) }, 1);
    return [old, mid, late].map((version) => Store.from(store.bytes()).holds("a.test.ts", on("s", version), at));
  };
  expect(held({ [old]: true })).toEqual([true, false, false]);
  expect(held({ [mid]: true })).toEqual([true, true, false]);
  expect(held({ [late]: true })).toEqual([true, true, true]);
  expect(held({ [late]: true }, tree({ a: "2" }))).toEqual([false, false, false]);
  expect(held({ [old]: false, [late]: true })).toEqual([false, false, false]);
  expect(held({ [old]: true, [late]: false })).toEqual([false, false, false]);
  // By number, not by letter, and a version that has none is like itself alone.
  expect(held({ "20261216.1000": true })).toEqual([true, true, true]);
  expect(held({ "20261216.99": true })).toEqual([true, false, false]);
  expect([held({ "": true }), held({ next: true })]).toEqual([[false, false, false], [false, false, false]]);

  // All else that a result hangs on stays as strict.
  const repo = join(import.meta.dir, "../..");
  const at = (env: Record<string, string>, bun?: string, job = JOB) => where(repo, job, { ImageOS: "ubuntu24", ImageVersion: old, ...env }, bun);
  const store = Store.empty();
  store.add({ ...result("a.test.ts", now, ["a"]), setting: at({ ImageVersion: mid }) }, 1);
  expect([at({}), at({ ImageOS: "ubuntu26" }), at({}, "9.9.9 x"), at({}, undefined, "fleetd-build")].map((setting) => store.holds("a.test.ts", setting, now))).toEqual([true, false, false, false]);
});

test("main keeps no pass when a part of its run's results can't be read: it may be the one with a failure", async () => {
  const now = tree({ a: "1" });
  const store = () => {
    const kept = Store.empty();
    kept.add(result("a.test.ts", now, ["a"]), 1);
    kept.add(result("b.test.ts", now, ["a"], false), 1);
    kept.ended("a job", true, 1);
    return kept;
  };
  const all = [{ id: 1, name: "passes-main-1", run: 10, of: OWN, store: Store.empty() }, { id: 2, name: "passes-main-2", run: 10, of: OWN, store: Store.empty() }];
  const { api } = github(all);
  expect((await keep(store(), api, 10, [1, 2])).holds("a.test.ts", "s", now)).toBe(true);
  const broken: Api[] = [
    async (path) => (path.endsWith("/2/zip") ? new Response("bad gateway", { status: 502 }) : api(path)),
    async (path) => (path.endsWith("/2/zip") ? Promise.reject(new Error("timeout")) : api(path)),
    async (path) => (path.endsWith("/2/zip") ? new Response("<html>") : api(path)),
    async () => new Response("", { status: 503 }),
  ];
  // Its warning would show on CI's page.
  using _ = spyOn(console, "log").mockImplementation(() => {});
  // A job that died left none, and nothing says so but the plan.
  for (const [each, planned] of [...broken.map((each) => [each, [1, 2]] as const), [api, [1, 2, 3]] as const]) {
    const kept = await keep(store(), each, 10, [...planned]);
    expect(kept.holds("a.test.ts", "s", now) || kept.passed("a job")).toBe(false);
    // What failed before is still known: a pass on the same inputs doesn't undo it.
    expect(kept.merge(store()).holds("b.test.ts", "s", now)).toBe(false);
    expect(kept.size).toBe(2);
  }
});

test("main keeps no pass of a test that failed with nothing to show what on, and keeps the others'", async () => {
  const now = tree({ a: "1" });
  const [store, part] = [Store.empty(), Store.empty()];
  for (const name of ["a.test.ts", "b.test.ts"]) store.add(result(name, now, ["a"]), 1);
  part.fail("a.test.ts");
  const { api } = github([{ id: 1, name: "passes-main-1", run: 10, of: OWN, store: part }]);
  const kept = await keep(store, api, 10, [1]);
  expect(["a.test.ts", "b.test.ts"].map((name) => kept.holds(name, "s", now))).toEqual([false, true]);
  const passed = Store.empty();
  passed.add(result("a.test.ts", now, ["a"]), 2);
  const next = github([{ id: 1, name: "passes-main-1", run: 11, of: OWN, store: passed }]);
  expect((await keep(Store.from(kept.bytes()), next.api, 11, [1])).holds("a.test.ts", "s", now)).toBe(true);
});

test("the two long tests of agents' files run without a trace, though they start sudo", () => {
  const files = ["fleetd/test/managed_hands_ends.test.ts", "fleetd/test/managed_hands_wake.test.ts"];
  expect(testsOf(tree(Object.fromEntries(files.map((file) => [file, "1"])))).map((each) => each.how)).toEqual(["untraced", "untraced"]);
});

test("every test named to run without a trace is there and does, one that starts sudo too", () => {
  const files = [...UNTRACED];
  expect(files.filter((file) => !existsSync(join(import.meta.dir, "../..", file)))).toEqual([]);
  expect(testsOf(tree(Object.fromEntries(files.map((file) => [file, "1"])))).filter((each) => each.how !== "untraced").map((each) => each.name)).toEqual([]);
});

test("the plan knows every test file CI's suites have, and the job they run in", async () => {
  const repo = join(import.meta.dir, "../..");
  const here = new Tree("t", (await Array.fromAsync(new Bun.Glob("{fleetd,engine}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}").scan(repo))).filter((path) => !path.includes("node_modules")).map((path) => `100644 blob 1\t${path}\0`).join(""));
  const names = testsOf(here).map((each) => each.name);
  for (const suite of SUITES) expect(names.filter((name) => name.startsWith(`${suite.dir}/`)).length).toBeGreaterThan(100);
  // What `bun test` in fleetd/ runs that isn't the plan's is the binary's own tests, which fleetd-binary runs.
  const bun = [...new Bun.Glob("{fleetd,engine}/{src,scripts,test}/**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}").scanSync(repo)].filter((path) => !path.startsWith("fleetd/test/blackbox/")).flatMap((path) => (path.startsWith("engine/") ? [`${path}#1`, `${path}#2`] : [path]));
  expect(bun.filter((path) => !names.includes(path))).toEqual([]);
  expect(readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8")).toContain(`\n  ${JOB}:\n`);
});

test("a test file is whatever Bun takes for one, whatever its ending", () => {
  const endings = ["a.test.ts", "a_test.ts", "a.spec.ts", "a_spec.tsx", "a.test.js", "a.spec.mts"];
  const named = (dir: string, names: string[]) => testsOf(tree(Object.fromEntries(names.map((name) => [`${dir}/${name}`, "1"])))).map((each) => each.file.slice(dir.length + 1));
  expect(named("fleetd/src/x", [...endings, "a.ts", "atest.ts", "a.test.json"])).toEqual(endings);
  expect([...new Set(named("engine/test/x", [...endings, "a.ts"]))]).toEqual(endings);
  expect(named("fleetd/test", ["blackbox/a.test.ts", "BlackBox/a.test.ts"])).toEqual(["BlackBox/a.test.ts"]);
  // Bun finds these too, but not by the name a job would start them by.
  for (const file of ["a.TEST.TS", "a.Spec.ts", "a_Test.ts", "a\nb.test.ts"]) for (const dir of ["fleetd/src", "engine/test"]) expect(() => named(dir, [file])).toThrow(`${dir}/${file}: no job would run this test`);
});

test("every result hangs on the lockfile the job installs its packages by, though the test opened none", () => {
  const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: { run?: string; "working-directory"?: string }[] }> };
  const installs = workflow.jobs[JOB]!.steps.filter((step) => step.run?.includes("bun install"));
  expect(installs.length).toBe(1);
  for (const suite of SUITES) for (const step of installs) expect(suite.also).toContain(`${step["working-directory"]}/bun.lock`);
});

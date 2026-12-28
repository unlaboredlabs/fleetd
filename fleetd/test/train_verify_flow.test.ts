import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mayRepeat } from "../src/hub/train/main_ci.ts";
import { commitHas, gitOut, Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(60_000);

const BEFORE = "2026-10-17T09:00:00Z";

/** A kit whose bot merges, then verifies, with one required check `ci`, red where `red` says. */
function kit(red: (sha: string) => boolean): Kit {
  const k = new Kit();
  kits.push(k);
  k.host.mode = "verify_after";
  k.gh.upToDate = false;
  k.gh.required = ["ci"];
  // Each commit's run its own job, so a re-run of one is that commit's.
  const ids = new Map<string, number>();
  k.gh.runs = (sha) => {
    const head = headSha(k, sha);
    let id = ids.get(head);
    if (id === undefined) {
      id = 10 + ids.size;
      ids.set(head, id);
    }
    return [
      {
        id,
        name: "ci",
        status: "completed",
        conclusion: red(head) ? "failure" : "success",
        started_at: BEFORE,
        completed_at: BEFORE,
        html_url: `https://github.com/${REPO}/actions/runs/${id}/job/${id}`,
      },
    ];
  };
  return k;
}

/** A run's head as a full sha: one already is (no git process for each of the train's polls), else git resolves it. */
const headSha = (k: Kit, sha: string) => (/^[0-9a-f]{40}$/.test(sha) ? sha : (gitOut(k.origin, ["rev-parse", sha]) ?? sha));

/** Whether commit `sha` holds `path`. */
const has = (k: Kit, sha: string, path: string) => commitHas(k.origin, sha, path);

/** Passes of the train, each waiting for the PRs it took side by side, until nothing moves. */
async function drain(k: Kit, passes = 12): Promise<void> {
  for (let i = 0; i < passes; i++) {
    k.clock.ms += 61_000;
    const took = await k.train.step(REPO);
    await k.train.lanes.idle();
    if (!took && !k.train.lanes.any(REPO)) {
      k.clock.ms += 6 * 60_000;
      await k.train.step(REPO);
      await k.train.lanes.idle();
    }
  }
}

test("two PRs green alone but red together: the base is bisected, the second reverted first, and its writer told", async () => {
  // `ci` fails only on a tree with both files.
  const k = kit((sha) => has(k, sha, "a.txt") && has(k, sha, "b.txt"));
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  k.pr(2, "fleetd/T2-b", { "b.txt": "b\n" });
  await k.enqueue(1);
  await k.enqueue(2);
  await drain(k, 20);
  expect(k.change(1).state).toBe("merged");
  expect(k.change(2).state).toBe("merged");
  // The merge that broke it is the one whose tree has both: the train re-ran it once, then reverted it.
  const culprit = has(k, k.change(1).mergedSha!, "b.txt") ? 1 : 2;
  expect(k.gh.reverted).toEqual([culprit]);
  const revert = [...k.gh.pulls].find(([, p]) => p.branch.startsWith(`revert-${culprit}-`))!;
  expect(revert[1].body).toContain(`Reverts #${culprit}`);
  // The revert landed before any other PR, and main is green again with the other PR's work on it.
  expect(revert[1].merged).toBe(true);
  const main = gitOut(k.origin, ["rev-parse", "main"])!;
  expect(has(k, main, "a.txt") && has(k, main, "b.txt")).toBe(false);
  // Its writer hears it was reverted; the lead hears it once; no fix order opens.
  const told = k.host.sends.filter(([task]) => task === `T${culprit}`).map(([, text]) => text);
  expect(told.some((t) => t.includes("reverted it in"))).toBe(true);
  expect(k.host.wakes.filter((w) => w.includes("reverted:"))).toHaveLength(1);
  expect(k.host.orders).toEqual([]);
  // Bisecting read what each merge's own CI had already run: one re-run, of the red commit's failed jobs, and no other.
  expect(k.gh.failedReruns).toHaveLength(1);
});

/**
 * A kit whose `ci` is red on main's merged commit, its job's log naming the failing tests `first`, and red again on the
 * train's re-run of that job, naming `again` (each its log's whole text when a string; green on it for `pass`). Green
 * before it. With `other`, a second job of the same workflow run is red on both runs, its log naming no test, listed first:
 * `gate` reports `ci`'s result, so it starts once `ci` finished; `lint` fails on its own, beside `ci`.
 */
function rerunKit(first: string[] | string, again: string[] | string, other?: "gate" | "lint"): Kit {
  const k = kit(() => false);
  const runs = k.gh.runs!;
  const bun = (tests: string[]) => tests.map((n) => `(fail) ${n} [5132.00ms]`).join("\n");
  const name = other === "gate" ? "check" : "lint";
  const [ciDone, gateStarts] = ["2026-10-17T09:06:00Z", "2026-10-17T09:06:04Z"];
  k.gh.runs = (sha) => {
    const [r] = runs(sha) as Record<string, unknown>[];
    const id = r!.id as number;
    const job = (j: number, name = "ci", conclusion = "failure") => ({ ...r, id: j, name, conclusion, html_url: `https://github.com/${REPO}/actions/runs/${id}/job/${j}` });
    const ci = (j: number, conclusion = "failure") => ({ ...job(j, "ci", conclusion), completed_at: ciDone });
    const others = (j: number, conclusion = "failure") => (other === undefined ? [] : [{ ...job(j, name, conclusion), started_at: other === "gate" ? gateStarts : BEFORE }]);
    const onMain = gitOut(k.origin, ["rev-parse", "main"]) === gitOut(k.origin, ["rev-parse", sha]);
    if (!onMain || !has(k, sha, "a.txt")) return [...others(id + 300, "success"), r!];
    k.gh.jobLogs.set(id, `##[group]Run bun test\n${typeof first === "string" ? first : bun(first)}\n##[error]Process completed with exit code 1.`);
    if (again !== "pass") k.gh.jobLogs.set(id + 700, typeof again === "string" ? again : `${bun(again)}\n##[error]Process completed with exit code 1.`);
    const own = other === "gate" ? "##[error]a part of ci failed" : "src/a.ts(3,1): error TS2304: Cannot find name 'x'.";
    for (const g of [id + 300, id + 800]) k.gh.jobLogs.set(g, `${own}\n##[error]Process completed with exit code 1.`);
    if (!k.gh.failedReruns.includes(id)) return [...others(id + 300), ci(id)];
    const green = again === "pass" ? "success" : "failure";
    return [...others(id + 300), ...others(id + 800, other === "gate" ? green : "failure"), ci(id), ci(id + 700, green)];
  };
  return k;
}

/** Merges one PR onto main through `k`, and returns what the train logged meanwhile. */
async function mergeOne(k: Kit): Promise<string[]> {
  const logged: string[] = [];
  const info = spyOn(console, "info").mockImplementation((...a: unknown[]) => void logged.push(a.join(" ")));
  try {
    k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
    await k.enqueue(1);
    await drain(k, 12);
  } finally {
    info.mockRestore();
  }
  expect(k.change(1).state).toBe("merged");
  // The train re-ran main's red job once, and read both runs' failures.
  expect(k.gh.failedReruns).toHaveLength(1);
  return logged;
}

test("a lint job red on both runs beside a test job that flaked once is a real failure: reverted", async () => {
  const k = rerunKit(["breaker_follow > three agents dying on a machine"], "pass", "lint");
  const logged = await mergeOne(k);
  expect(k.gh.reverted).toEqual([1]);
  expect(logged.some((l) => l.includes("lint on") && l.includes("flaky"))).toBe(false);
});

test("two different tests failing are a flake, though both logs hold the same line with a cross a program printed", async () => {
  const log = (failed: string) => `\u001b[31m✗\u001b[0m  Installing the tool curl: (6) Could not resolve host: example.com. Fix: run it again\n(fail) ${failed} [5205.46ms]`;
  const k = rerunKit(log("sign-in > comes back to the page it left"), log("server > picks a free port"));
  const logged = await mergeOne(k);
  expect(k.gh.reverted).toEqual([]);
  expect(logged.some((l) => l.includes("is flaky, not reverted: sign-in > comes back to the page it left failed, then server > picks a free port on its re-run"))).toBe(true);
});

for (const [n, took, again, tookAgain] of [[15, "13.8s", 8, "9.7s"], [15, "1.1m", 8, "1.3m"]] as const) {
  test(`the same Playwright test failing on the re-run is a failure, whatever its number and time: ${took}, then ${tookAgain}`, async () => {
    const log = (number: number, time: string) => `  ✘  ${number} [screens] › qa/screens.spec.ts:36:3 › settings · narrow window (${time})`;
    const k = rerunKit(log(n, took), log(again, tookAgain));
    await mergeOne(k);
    expect(k.gh.reverted).toEqual([1]);
  });
}

test("a revert still in review when main went green again by itself is dropped: its PR closed with one line, main kept", async () => {
  // `ci` fails on a tree with both files, until a later push to main makes it pass with them.
  const k = kit((sha) => has(k, sha, "a.txt") && has(k, sha, "b.txt") && !has(k, sha, "fix.txt"));
  // The train's revert waits in review meanwhile, as a reviewer takes its time.
  let held = true;
  const review = k.gate.review.bind(k.gate);
  k.gate.review = async (change) => (held && k.train.records.isRevert(REPO, change.prNumber) ? { kind: "pending" } : review(change));
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  k.pr(2, "fleetd/T2-b", { "b.txt": "b\n" });
  await k.enqueue(1);
  await k.enqueue(2);
  for (let i = 0; i < 30 && k.gh.reverted.length === 0; i++) await drain(k, 1);
  expect(k.gh.reverted).toHaveLength(1);
  const [n, revert] = [...k.gh.pulls].find(([, p]) => p.branch.startsWith("revert-"))!;
  expect(revert.state).toBe("open");
  // A later merge made `ci` green again on main's head: the revert would break it again.
  k.commitMain({ "fix.txt": "fix\n" });
  held = false;
  await drain(k, 6);
  expect(revert.merged).toBe(false);
  expect(revert.state).toBe("closed");
  expect(revert.comments.filter((c) => c.includes("`ci` is green again on main"))).toHaveLength(1);
  expect(k.change(n).state).toBe("abandoned");
  const main = gitOut(k.origin, ["rev-parse", "main"])!;
  expect(has(k, main, "a.txt") && has(k, main, "b.txt") && has(k, main, "fix.txt")).toBe(true);
});

type End = "cut" | "stopped" | "failure" | "success";

/** GitHub fails `k`'s first `times` calls whose path has `path`, while `when` holds; how many it failed so far. */
function failing(k: Kit, path: string, times: number, when = () => true): () => number {
  const run = k.gh.run.bind(k.gh);
  let failed = 0;
  k.gh.run = async (args) => {
    if (failed >= times || !args.some((a) => a.includes(path)) || !when()) return run(args);
    failed++;
    return { exitCode: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" };
  };
  return () => failed;
}

/**
 * A kit whose main has, on its merged commit, the job `desktop-packaged` of its CI, its runs ending as `ends` says one
 * after another (`cut`: cut off at its time limit; `stopped`: cancelled by someone), and `edge`, another workflow's
 * check that only repeats what CI ended as when it ran. `ci` itself is green. The job is cut off 15 minutes into its CI,
 * whose `mobile` ends at 32, as the merge is seen; `lint`: beside it a `lint` too, red at minute 2 and, re-run, at that one.
 */
function cutKit(ends: End[], lint?: number): Kit {
  const k = kit(() => false);
  const runs = k.gh.runs!;
  // The minute each run of the job ends; every run here takes one.
  const ENDS = [15, 34, 40];
  const edge: [string, number][] = [];
  let merged: string | undefined;
  let seen = 0;
  const iso = (minute: number) => new Date(seen + (minute - 32) * 60_000).toISOString();
  k.gh.runs = (sha) => {
    const [r] = runs(sha) as Record<string, unknown>[];
    const id = r!.id as number;
    const at = (name: string, run: number, job: number, conclusion: string, minute = 32) => ({ ...r, id: job, name, conclusion, started_at: iso(minute - 1), completed_at: iso(minute), html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${job}` });
    const again = (run: number) => k.gh.failedReruns.filter((x) => x === run).length + k.gh.reruns.filter((j) => Math.floor(j / 1000) === run).length;
    const head = gitOut(k.origin, ["rev-parse", sha]);
    if (merged === undefined && has(k, "main", "a.txt")) {
      merged = gitOut(k.origin, ["rev-parse", "main"]);
      seen = k.clock.ms;
    }
    const [ci, repeats] = [id + 100, id + 200];
    if (head !== merged) return [r!, at("desktop-packaged", ci, ci * 1000, "success"), at("lint", ci, ci * 1000 + 200, "success"), at("edge", repeats, repeats * 1000, "success")];
    const packaged = ends.slice(0, again(ci) + 1).map((end, i) => {
      if (end === "cut") k.gh.cutOff.add(ci * 1000 + i);
      return at("desktop-packaged", ci, ci * 1000 + i, end === "cut" || end === "stopped" ? "cancelled" : end, ENDS[i]);
    });
    const lints = lint === undefined ? [] : [2, ...k.gh.failedReruns.filter((x) => x === ci).map(() => lint)];
    while (edge.length <= again(repeats)) edge.push([packaged.at(-1)!.conclusion === "success" ? "success" : "failure", edge.length === 0 ? 32 : ENDS[packaged.length - 1]! + 2]);
    const all = [at("mobile", ci, ci * 1000 + 100, "success"), ...packaged, ...lints.map((minute, i) => at("lint", ci, ci * 1000 + 200 + i, "failure", minute)), ...edge.map(([end, minute], i) => at("edge", repeats, repeats * 1000 + i, end, minute))];
    for (const x of all) if (x.conclusion === "failure") k.gh.jobLogs.set(x.id, "##[error]Process completed with exit code 1.");
    return [r!, ...all];
  };
  return k;
}

/**
 * What the train does as one PR merges onto main through `k`, and a second after it when `newer`: how often it ran the
 * job again, the PRs it reverted and the checks it opened a fix order for.
 */
async function decided(k: Kit, newer = false): Promise<[number, number[], string[]]> {
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  await k.enqueue(1);
  await drain(k, newer ? 1 : 14);
  expect(k.change(1).state).toBe("merged");
  if (newer) {
    k.pr(2, "fleetd/T2-b", { "b.txt": "b\n" });
    await k.enqueue(2);
    await drain(k, 14);
    expect(k.change(2).state).toBe("merged");
  }
  const runs = k.gh.runs!(k.change(1).mergedSha!) as { name: string }[];
  const orders = k.host.orders.map((o) => /`(desktop-packaged|edge|lint)`/.exec(JSON.stringify(o))![1]!);
  return [runs.filter((r) => r.name === "desktop-packaged").length - 1, k.gh.reverted, orders.sort()];
}

const BOTH = ["desktop-packaged", "edge"];

// The whole decision: how the job's runs end, one after another, then how often the train ran it again, the PRs reverted
// and the fix orders. The merge is blamed only for a failure of the job's own that repeats; whatever else stays red gets
// a fix order. A third run after two cut-offs or a stop is somebody's own (see below); `newer`: a green merge came after.
test.each([
  { ends: ["cut", "success"], did: [1, [], []] },
  { ends: ["cut", "cut", "success"], did: [1, [], BOTH] },
  { ends: ["cut", "stopped"], did: [1, [], ["edge"]] },
  { ends: ["cut", "failure", "success"], did: [2, [], []] },
  { ends: ["cut", "failure", "cut"], did: [2, [], BOTH] },
  { ends: ["cut", "failure", "failure"], did: [2, [1], []] },
  { ends: ["failure", "success"], did: [1, [], []] },
  { ends: ["failure", "failure"], did: [1, [1], []] },
  { ends: ["failure", "cut", "success"], did: [2, [], []] },
  { ends: ["failure", "cut", "cut"], did: [2, [], BOTH] },
  { ends: ["failure", "cut", "stopped"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "failure"], did: [2, [1], []] },
  { ends: ["cut", "success"], newer: true, did: [1, [], []] },
  { ends: ["cut", "cut"], newer: true, did: [1, [], []] },
  { ends: ["stopped", "success"], newer: true, did: [0, [], []] },
] as { ends: End[]; newer?: boolean; did: [number, number[], string[]] }[])("a job on main and the check that only repeats it: $ends, newer merge: $newer", async ({ ends, newer, did }) => {
  expect(await decided(cutKit(ends), newer)).toEqual(did);
});

/**
 * A kit whose main has, on its merged commit, a CI with the job `tests`, red at minute 6, and `engine`, cut off at its time
 * limit at 15; and `edge`, another workflow's check that repeats what CI ended as when it ran, first in GitHub's list.
 * Running `engine` again alone makes a new attempt of the CI, into which GitHub carries `tests` over: a new id, the same
 * times, not run. `again`: the test `tests` fails on when it does run again, none when it passes.
 */
function carriedKit(again?: string): Kit {
  const k = kit(() => false);
  const runs = k.gh.runs!;
  let merged: string | undefined;
  let seen = 0;
  k.gh.runs = (sha) => {
    const [r] = runs(sha) as Record<string, unknown>[];
    const [ci, repeats] = [(r!.id as number) + 100, (r!.id as number) + 200];
    const at = (name: string, run: number, n: number, conclusion: string, minute: number) => {
      const [job, iso] = [run * 1000 + n, (m: number) => new Date(seen + (m - 16) * 60_000).toISOString()];
      return { ...r, id: job, name, conclusion, started_at: iso(minute - 1), completed_at: iso(minute), html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${job}` };
    };
    if (merged === undefined && has(k, "main", "a.txt")) {
      merged = gitOut(k.origin, ["rev-parse", "main"]);
      seen = k.clock.ms;
    }
    if (gitOut(k.origin, ["rev-parse", sha]) !== merged) return [at("edge", repeats, 0, "success", 1), r!, at("engine", ci, 0, "success", 1), at("tests", ci, 20, "success", 1)];
    const engine = [at("engine", ci, 0, "cancelled", 15)];
    const tests = [at("tests", ci, 20, "failure", 6)];
    const edge = [at("edge", repeats, 0, "failure", 16)];
    k.gh.cutOff.add(ci * 1000);
    k.gh.jobLogs.set(repeats * 1000, "CI ended failure");
    for (const id of [20, 21]) k.gh.jobLogs.set(ci * 1000 + id, "(fail) guard > counts the commits [5028.00ms]");
    for (const line of k.gh.log) {
      if (line === `rerun ${ci * 1000}`) {
        engine.push(at("engine", ci, 1, "success", 20));
        tests.push(at("tests", ci, 21, "failure", 6));
      } else if (line === `rerun failed jobs of run ${ci}`) {
        tests.push(at("tests", ci, 22, again === undefined ? "success" : "failure", 24));
        if (again !== undefined) k.gh.jobLogs.set(ci * 1000 + 22, `(fail) ${again} [5028.00ms]`);
      } else if (line === `rerun failed jobs of run ${repeats}`) {
        const id = edge.push(at("edge", repeats, edge.length, tests.at(-1)!.conclusion as string, 26)) - 1;
        k.gh.jobLogs.set(repeats * 1000 + id, "CI ended failure");
      }
    }
    return [...edge.reverse(), r!, ...engine, ...tests];
  };
  return k;
}

// On 2026-12-28 the re-run of `edge / ci` read the failure of a job that had not run again, and a sound merge got a revert.
test.each([
  { what: "passes", did: [[], []] },
  { what: "fails again", again: "guard > counts the commits", did: [[1], []] },
  // Which of the two kept `edge` red isn't known: its lead looks.
  { what: "fails on another test", again: "breaker > follows", did: [[], ["edge"]] },
] as { what: string; again?: string; did: [number[], string[]] }[])("a red job runs again itself before the check of another workflow that repeats it, and $what", async ({ again, did }) => {
  const k = carriedKit(again);
  const [, reverted, orders] = await decided(k);
  expect([reverted, orders]).toEqual(did);
  // `tests` ran again once, and `edge` once after it.
  const asked = k.gh.log.filter((l) => l.startsWith("rerun failed jobs"));
  expect(asked).toHaveLength(2);
  expect(asked.map((l) => Number(l.split(" ").at(-1)!) % 1000 >= 200)).toEqual([false, true]);
});

test("a red check waits only for one of another run that ended before it and that the watch isn't done with", () => {
  const at = (name: string, run: number, minute: number, status = "completed") => ({ id: run * 10, name, run_id: run, status, conclusion: status === "completed" ? "failure" : null, completed_at: new Date(minute * 60_000).toISOString() });
  const [tests, edge] = [at("tests", 1, 6), at("edge", 2, 16)];
  const waits = (check: typeof edge, runs: (typeof edge)[], seen: [string, string, number?][] = [], ordered: string[] = []) =>
    mayRepeat(check, runs, runs.filter((r) => r.conclusion === "failure"), seen.map(([name, did, runId]) => ({ name, did, runId: runId ?? 0 })), new Set(ordered))?.name;
  expect(waits(edge, [edge, tests])).toBe("tests");
  // Never both ways, so no two wait for each other: not the earlier one, nor either of two that ended together.
  expect(waits(tests, [edge, tests])).toBeUndefined();
  expect(waits(edge, [edge, at("tests", 1, 16)])).toBeUndefined();
  // Its own workflow run's are run again with it.
  expect(waits(edge, [edge, at("tests", 2, 6)])).toBeUndefined();
  // Asked for again, it is waited for until that run is judged; one somebody else runs again isn't.
  const running = at("tests", 1, 6, "in_progress");
  expect(waits(edge, [edge, tests], [["tests", "reran", 10]])).toBe("tests");
  expect(waits(edge, [edge, running], [["tests", "reran", 9]])).toBe("tests");
  expect(waits(edge, [edge, running])).toBeUndefined();
  // Each of what the watch ends on for a check ends the wait, and a check run again once waits no more.
  for (const did of ["recovered", "flaky", "reverted", "fixing", "skipped", "told"]) expect(waits(edge, [edge, tests], [["tests", "reran", 9], ["tests", did]])).toBeUndefined();
  expect(waits(edge, [edge, tests], [["tests", "manual", 10]])).toBeUndefined();
  expect(waits(edge, [edge, tests], [], ["tests"])).toBeUndefined();
  expect(waits(edge, [edge, tests], [["edge", "reran", 20]])).toBeUndefined();
});

test("a job someone stopped is not run again", async () => {
  expect((await decided(cutKit(["stopped", "success"])))[0]).toBe(0);
});

test("a job cut off twice that somebody re-runs green before the check that repeated it is judged blames no merge", async () => {
  const k = cutKit(["cut", "cut", "success"]);
  // The bisect of `edge`, red twice by now, can't read main's commits for a pass (three tries); the job passes meanwhile.
  const failed = failing(k, "/commits?sha=", 3, () => {
    const cut = k.gh.reruns.find((j) => k.gh.cutOff.has(j + 1));
    if (cut === undefined || k.gh.failedReruns.length === 0) return false;
    if (!k.gh.reruns.includes(cut + 1)) k.gh.reruns.push(cut + 1);
    return true;
  });
  expect(await decided(k)).toEqual([2, [], BOTH]);
  expect(failed()).toBe(3);
});

// A check that fails for a reason of its own, naming no test, at minute 2 and again at `minute`; the job is cut off at 15.
test.each([
  { when: "before the cut-off", ends: ["cut", "failure", "success"], minute: 14, reverted: [1] },
  { when: "once the job had run again", ends: ["cut", "failure", "success"], minute: 36, reverted: [1] },
  // It may as well repeat the cut-off: a fix order.
  { when: "beside a second cut-off", ends: ["cut", "cut"], minute: 36, reverted: [] },
] as { when: string; ends: End[]; minute: number; reverted: number[] }[])("a check red on its own, and again $when", async ({ ends, minute, reverted }) => {
  const [, did, orders] = await decided(cutKit(ends, minute));
  expect(did).toEqual(reverted);
  expect(orders.includes("lint")).toBe(reverted.length === 0);
});

// Seventeen minutes after the cut-off, as its CI ends. Each read is tried three times by itself.
test.each([
  { what: "its re-run", path: "000/rerun", times: 2, did: [1, [], []] },
  { what: "why it was cancelled", path: "/annotations", times: 6, did: [1, [], []] },
  { what: "its re-run", path: "000/rerun", times: Infinity, did: [0, [], BOTH] },
  { what: "why it was cancelled", path: "/annotations", times: Infinity, did: [0, [], BOTH] },
] as { what: string; path: string; times: number; did: [number, number[], string[]] }[])("GitHub refusing $what for a job cut off, $times times", async ({ path, times, did }) => {
  const k = cutKit(["cut", "success"]);
  const failed = failing(k, path, times);
  expect(await decided(k)).toEqual(did);
  expect(failed()).toBeGreaterThanOrEqual(Math.min(times, 3));
});

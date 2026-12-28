import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { linkedRuns, repeats } from "../src/hub/train/main_ci.ts";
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
      if (!k.gh.jobLogs.has(id)) k.gh.jobLogs.set(id, "");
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
  { ends: ["failure", "cut", "success"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "cut"], did: [2, [], BOTH] },
  { ends: ["failure", "cut", "stopped"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "failure"], did: [2, [1], []] },
  { ends: ["cut", "success"], newer: true, did: [1, [], []] },
  { ends: ["cut", "cut"], newer: true, did: [1, [], []] },
  { ends: ["stopped", "success"], newer: true, did: [0, [], []] },
] as { ends: End[]; newer?: boolean; did: [number, number[], string[]] }[])("a job on main and the check that only repeats it: $ends, newer merge: $newer", async ({ ends, newer, did }) => {
  expect(await decided(cutKit(ends), newer)).toEqual(did);
});

/** How a job's runs on the merged commit end, one after another: `ok`, `cut` off at its time limit, or red with this in its log. */
type Ends = string[];
const TEST = "(fail) guard > counts the commits [5028.00ms]";
const OTHER = "(fail) breaker > follows [12.00ms]";
/** What `edge` prints as it reports CI's red run: with its link in the error, in plain output before it, or nowhere. */
const EXIT = "##[error]Process completed with exit code 1.";
const PLAIN = `CI ended failure on 0123456789ab (https://github.com/${REPO}/actions/runs/1111)\n${EXIT}`;
const LINKED = `##[error]${PLAIN}`;
const UNLINKED = `##[error]CI ended failure on 0123456789ab\n${EXIT}`;

/**
 * A kit whose main has, on its newest merged commit, a CI with the job `tests` (red at minute 6, as a rule) beside `edge`,
 * a job of another workflow that waits for CI, first in GitHub's list: red at minute 16 with an error that links CI's run,
 * as .github/release/wait-ci.sh prints it, while CI isn't green. `cli` is a job of `edge`'s workflow; `engine`, cut off, one of CI's: running
 * it again alone makes a new attempt of CI, into which GitHub carries `tests` over: a new id, its old times, not run.
 * `compile` is of a workflow of its own; `nightly`, of a scheduled one whose other job goes on for ever. A run takes 2 minutes.
 */
function reportedKit({ tests = [TEST, "ok"], edge = [], says = LINKED, cli, compile, engine, nightly, before }: { tests?: Ends; edge?: Ends; says?: string; cli?: Ends; compile?: Ends; engine?: Ends; nightly?: true; before?: Ends } = {}): Kit {
  const k = kit(() => false);
  const runs = k.gh.runs!;
  const [CI, EDGE, COMPILE, NIGHTLY] = [1111, 2222, 3333, 4444];
  type Job = { name: string; run: number; ends: Ends; n: number; shown: Record<string, unknown>[] };
  let jobs: Job[] = [];
  let seen = 0;
  let read = 0;
  const show = (j: Job, id: number, startMs: number, endMs: number, end: string) => {
    const conclusion = end === "ok" ? "success" : end === "cut" ? "cancelled" : "failure";
    if (end === "cut") k.gh.cutOff.add(id);
    k.gh.jobLogs.set(id, conclusion === "failure" ? end : "");
    j.shown.push({ id, name: j.name, status: "completed", conclusion, started_at: new Date(startMs).toISOString(), completed_at: new Date(endMs).toISOString(), html_url: `https://github.com/${REPO}/actions/runs/${j.run}/job/${id}` });
  };
  const ended = (run: Record<string, unknown>) => Date.parse(run.completed_at as string) <= k.clock.ms;
  /** What `j`'s next run ends as: what is written for it, else what it reads of CI. */
  const next = (j: Job) => {
    if (j.name !== "edge" || j.n < j.ends.length) return j.ends[Math.min(j.n++, j.ends.length - 1)]!;
    const red = jobs.some((x) => x.run === CI && (x.shown.at(-1)!.conclusion !== "success" || !ended(x.shown.at(-1)!)));
    return red ? says : "ok";
  };
  const again = (j: Job) => show(j, (j.shown.at(-1)!.id as number) + 1, k.clock.ms, k.clock.ms + 2 * 60_000, next(j));
  let merged: string | undefined;
  const last = before ? "b.txt" : "a.txt";
  k.gh.runs = (sha) => {
    const [ci] = runs(sha) as Record<string, unknown>[];
    const head = headSha(k, sha);
    if (merged === undefined && has(k, "main", last)) merged = gitOut(k.origin, ["rev-parse", "main"]);
    if (head !== merged) {
      // `before`: `tests` on the merge before, stopped as this one was pushed; run again, it ends so. `edge` skipped it.
      const stopped = before && merged !== undefined && has(k, head, "a.txt") && !has(k, head, last);
      const at = (name: string, id: number, conclusion: string) => ({ ...ci, id, name, conclusion, html_url: `https://github.com/${REPO}/actions/runs/${ci!.id as number}/job/${id}` });
      if (stopped) return [ci!, k.gh.reruns.includes(90) ? at("tests", 91, before[0] === "ok" ? "success" : "failure") : at("tests", 90, "cancelled")];
      return [ci!, ...["tests", "engine", "edge", "cli", "compile"].map((name, i) => at(name, (ci!.id as number) * 100 + i, "success"))];
    }
    if (jobs.length === 0) {
      seen = k.clock.ms - 16 * 60_000;
      const add = (name: string, run: number, id: number, minute: number, ends: Ends | undefined) => {
        if (!ends) return;
        const j: Job = { name, run, ends, n: 0, shown: [] };
        jobs.push(j);
        show(j, id, seen + (minute - 1) * 60_000, seen + minute * 60_000, next(j));
      };
      add("engine", CI, 1000, 15, engine);
      add("tests", CI, 2000, 6, tests);
      add("compile", COMPILE, 3000, 9, compile);
      add("cli", EDGE, 4000, 3, cli);
      add("edge", EDGE, 5000, 16, edge);
      jobs = [...jobs].reverse();
    }
    for (const line of k.gh.log.slice(read)) {
      const [, what] = /^rerun (?:failed jobs of run )?(\d+)$/.exec(line) ?? [];
      const of = jobs.find((j) => j.shown.some((r) => String(r.id) === what));
      if (of) {
        again(of);
        for (const j of jobs.filter((x) => x !== of && x.run === of.run)) j.shown.push({ ...j.shown.at(-1)!, id: (j.shown.at(-1)!.id as number) + 1 }), k.gh.jobLogs.set(j.shown.at(-1)!.id as number, k.gh.jobLogs.get(j.shown.at(-2)!.id as number)!);
      } else for (const j of jobs.filter((x) => String(x.run) === what && x.shown.at(-1)!.conclusion !== "success")) again(j);
    }
    read = k.gh.log.length;
    const extra = nightly ? [["fast", 6000, "failure"], ["slow", 6001, null]].map(([name, id, conclusion]) => ({ id, name, status: conclusion ? "completed" : "in_progress", conclusion, started_at: new Date(seen).toISOString(), completed_at: conclusion ? new Date(seen + 60_000).toISOString() : null, html_url: `https://github.com/${REPO}/actions/runs/${NIGHTLY}/job/${id}` })) : [];
    return [...extra, ...jobs.flatMap((j) => j.shown.map((r) => (ended(r) ? r : { ...r, status: "in_progress", conclusion: null, completed_at: null }))), ci!];
  };
  if (nightly) k.gh.runEvents.push([NIGHTLY, "schedule"]);
  return k;
}

// On 2026-12-28 the re-run of `edge / ci` read the failure of a job that had not run again, and a sound merge got a revert:
// a check whose error links another workflow run is run again only once that one passed, and never blames a merge itself.
test.each([
  { what: "passes when run again", kit: { engine: ["cut", "ok"] }, did: [[], []], asked: [1000, 1111, 2222] },
  { what: "fails again", kit: { engine: ["cut", "ok"], tests: [TEST, TEST] }, did: [[1], []], asked: [1000, 1111] },
  { what: "fails on another test", kit: { tests: [TEST, OTHER] }, did: [[], []], asked: [1111] },
  { what: "isn't run again, as GitHub refuses", refused: true, kit: {}, did: [[], ["tests"]], asked: [] },
  { what: "passes, a job beside the check red first", kit: { cli: ["##[error]no space left", "ok"] }, did: [[], []], asked: [1111, 2222] },
  { what: "passes, the check itself cut off first", kit: { edge: ["cut"] }, did: [[], []], asked: [5000, 1111, 2222] },
  // `edge` goes red on its own once CI is green: its merge's failure.
  { what: "passes, and the check then fails by itself", kit: { edge: [`##[error]CI ended failure (https://github.com/${REPO}/actions/runs/1111)`, "##[error]no space left"] }, did: [[1], []], asked: [1111, 2222] },
  // Nothing else on the commit keeps a real failure from its revert.
  { what: "fails again, a nightly there still going", kit: { nightly: true, tests: [TEST, TEST] }, did: [[1], []], asked: [1111] },
  { what: "is flaky, a build broken beside it", kit: { tests: [TEST, OTHER], compile: ["error TS2304", "error TS2304"] }, did: [[1], []], asked: [3333, 1111] },
  // The merge before has yet to be bisected as the job is red again.
  { what: "fails again since the merge before", kit: { tests: [TEST, TEST], before: [TEST] }, did: [[1], []], asked: [1111, 90] },
  { what: "fails on another test, the merge before green", kit: { tests: [TEST, OTHER], before: ["ok"] }, did: [[], []], asked: [1111, 90] },
  { what: "passes, the link in plain output", kit: { says: PLAIN }, did: [[], []], asked: [1111, 2222] },
  // Nothing tells a report that names no run from a failure of its own: judged as one, the merge is taken back.
  { what: "passes, the check linking no run", kit: { says: UNLINKED }, did: [[1], []], asked: [2222, 1111] },
  // A log GitHub doesn't give settles nothing: its job goes again once, then waits, unjudged, until it is read or the watch ends.
  { what: "passes, the check's log not to be had at first", unread: 6, kit: {}, did: [[], []], asked: [2222, 1111] },
  { what: "fails on another test, the check's log never to be had", unread: Infinity, held: true, kit: { tests: [TEST, OTHER] }, did: [[], []], asked: [2222, 1111] },
  { what: "fails again, the check's log never to be had", unread: Infinity, kit: { tests: [TEST, TEST] }, did: [[1], []], asked: [2222, 1111] },
  // Nor does one hold back the job that really failed, or that job itself: CI and the check would wait for each other.
  { what: "fails again, the log of a job beside it never to be had", unread: Infinity, of: 100, kit: { tests: [TEST, TEST], engine: ["##[error]lost runner", "ok"] }, did: [[1], []], asked: [1111] },
  { what: "passes, its own log never to be had", unread: Infinity, of: 200, kit: {}, did: [[], []], asked: [1111, 2222] },
  { what: "fails again, its first log never to be had, a build beside the check broken", unread: Infinity, of: 2000, kit: { tests: [TEST, TEST], cli: ["error TS2304", "error TS2304"] }, did: [[1], []], asked: [1111, 2222] },
  // And no merge is taken back on one: the job's first and second log are both read before it counts as failed again.
  { what: "fails on another test, its first log not to be had at first", unread: 6, of: 2000, kit: { tests: [TEST, OTHER] }, did: [[], []], asked: [1111] },
  { what: "fails again, its first log not to be had at first", unread: 6, of: 2000, kit: { tests: [TEST, TEST] }, did: [[1], []], asked: [1111] },
  { what: "fails again, its first log never to be had", unread: Infinity, of: 2000, held: true, kit: { tests: [TEST, TEST] }, did: [[], []], asked: [1111] },
  { what: "fails on another test, its second log not to be had at first", unread: 6, of: 2001, kit: { tests: [TEST, OTHER], edge: ["ok"] }, did: [[], []], asked: [1111] },
] as { what: string; refused?: true; unread?: number; of?: number; held?: true; kit: Parameters<typeof reportedKit>[0] & { before?: Ends }; did: [number[], string[]]; asked: number[] }[])("a check that reports another workflow's run, whose red job $what", async ({ refused, unread, of = 500, held, kit: given, did, asked }) => {
  const k = reportedKit(given);
  if (unread) failing(k, `jobs/${of}`, unread);
  if (refused) failing(k, "runs/1111/rerun-failed-jobs", Infinity);
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  await k.enqueue(1);
  await drain(k, given!.before ? 1 : 14);
  if (given!.before) {
    k.pr(2, "fleetd/T2-b", { "b.txt": "b\n" });
    await k.enqueue(2);
    await drain(k, 14);
  }
  const orders = k.host.orders.map((o) => /`(tests|engine|edge|cli|compile)`/.exec(JSON.stringify(o))![1]!);
  expect([k.gh.reverted, orders]).toEqual(did);
  expect(k.gh.log.flatMap((l) => /^rerun (?:failed jobs of run )?(\d+)$/.exec(l)?.[1] ?? []).map(Number)).toEqual(asked);
  if (!held) return;
  // The watch's six hours end the wait.
  expect(k.train.records.watches(REPO)).not.toEqual([]);
  k.clock.ms += 6 * 60 * 60_000;
  await drain(k, 1);
  expect([k.train.records.watches(REPO), k.gh.reverted, k.host.orders]).toEqual([[], [], []]);
});

// The same test fails on two merges, and the one whose CI ends first has no readable log: only that one is left unjudged,
// and the first merge is taken back on the other's.
test.each([[2000, [2000, 1000]], [1000, [1000, 2000]]])("a log not to be had on one merge (job %i) holds back no other merge's failure", async (unread, asked) => {
  const k = kit(() => false);
  const runs = k.gh.runs!;
  let done = unread === 1000;
  const merges = new Map<string, number>();
  k.gh.runs = (sha) => {
    const [r] = runs(sha) as Record<string, unknown>[];
    const head = headSha(k, sha);
    if (!merges.has(head) && head === gitOut(k.origin, ["rev-parse", "main"]) && has(k, head, "a.txt")) merges.set(head, has(k, head, "b.txt") ? 2000 : 1000);
    const run = merges.get(head);
    if (!run) return [r!];
    const at = (id: number) => ({ ...r, id, conclusion: "failure", html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${id}` });
    if (run === 1000 && !done) return [{ ...at(run), status: "in_progress", conclusion: null, completed_at: null }];
    for (const id of [run, run + 1]) k.gh.jobLogs.set(id, TEST);
    return [at(run), ...(k.gh.failedReruns.includes(run) ? [at(run + 1)] : [])];
  };
  failing(k, `jobs/${unread}/logs`, Infinity);
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  await k.enqueue(1);
  await drain(k, 3);
  k.pr(2, "fleetd/T2-b", { "b.txt": "b\n" });
  await k.enqueue(2);
  await drain(k, 4);
  expect(k.change(2).state).toBe("merged");
  done = true;
  await drain(k, 14);
  expect([k.gh.failedReruns, k.gh.reverted, k.host.orders]).toEqual([asked, [1], []]);
});

test("a check that reports another run waits for it only while the watch has something to do there", () => {
  const at = (name: string, run: number, conclusion: string | null, start = 1, end = 6) => ({ id: run * 10, name, status: conclusion ? "completed" : "in_progress", conclusion, started_at: new Date(start * 60_000).toISOString(), completed_at: new Date(end * 60_000).toISOString(), html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${run * 10}` });
  const edge = at("edge", 2, "failure", 16, 17);
  const comes = (ci: typeof edge, { linked = [1], reran = false, failed = [ci].filter((r) => r.conclusion === "failure"), event = "push", seen = [] as [string, string][], ordered = [] as string[] } = {}) =>
    repeats(linked, edge, reran, [edge, ci], failed, [[1, event], [2, "push"]], seen.map(([name, did]) => ({ name, did })), new Set(ordered));
  const red = at("tests", 1, "failure");
  expect(comes(red)).toBe("waits");
  expect(comes(at("tests", 1, null))).toBe("waits");
  // Run again and red again, it isn't settled yet: it may still be bisected.
  expect(comes(red, { seen: [["tests", "reran"]] })).toBe("waits");
  expect(comes(red, { linked: [] })).toBeUndefined();
  expect(comes(red, { linked: [2, 9] })).toBeUndefined();
  expect(comes(at("tests", 1, null), { event: "schedule" })).toBeUndefined();
  // Each way the watch ends on the red job ends the wait, as does one it doesn't judge.
  for (const did of ["flaky", "reverted", "fixing", "skipped", "told"]) expect(comes(red, { seen: [["tests", did]] })).toBe("left");
  expect(comes(red, { ordered: ["tests"] })).toBe("left");
  expect(comes(red, { failed: [] })).toBe("left");
  // Green: run again, and a failure since is its own; one that began before that never read it.
  expect(comes(at("tests", 1, "success"))).toBeUndefined();
  expect(comes(at("tests", 1, "success"), { reran: true })).toBeUndefined();
  expect(comes(at("tests", 1, "success", 15, 30), { reran: true })).toBe("left");
});

test("only a job's error lines, and the last its failing step says before its exit, name the run it reports", () => {
  const url = `https://github.com/${REPO}/actions/runs`;
  expect(linkedRuns(`2026-12-28T15:01:00.1798996Z ##[error]CI ended failure on 0123456789ab (${url}/52317578811): this build publishes nothing`)).toEqual([52317578811]);
  expect(linkedRuns(`Waiting for CI\nCI ended failure (${url}/1)\nNothing to publish\n${EXIT}\nSee ${url}/2`)).toEqual([1]);
  // A link further up in the step, in an earlier step or in the step's own script is no reason.
  expect(linkedRuns(`CI: ${url}/1\n${"compiling\n".repeat(5)}${EXIT}`)).toEqual([]);
  expect(linkedRuns(`CI: ${url}/1\n##[group]Run make # ${url}/2\nmake # ${url}/3\n##[endgroup]\nmake: no rule\n${EXIT}`)).toEqual([]);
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

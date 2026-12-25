import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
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
 * train's re-run of that job, naming `again` (its log's whole text when a string; green on it for `pass`). Green before
 * it. With `other`, a second job of the same workflow run is red on both runs, its log naming no test, listed first:
 * `gate` reports `ci`'s result, so it starts once `ci` finished; `lint` fails on its own, beside `ci`.
 */
function rerunKit(first: string[], again: string[] | string, other?: "gate" | "lint"): Kit {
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
    k.gh.jobLogs.set(id, `##[group]Run bun test\n${bun(first)}\n##[error]Process completed with exit code 1.`);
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

/**
 * A kit whose main has, on its merged commit, the job `desktop-packaged` of its CI, its runs ending as `ends` says one
 * after another (`cut`: cut off at its time limit; `stopped`: cancelled by someone), and `edge`, another workflow's
 * check that only repeats what CI ended as when it ran. `ci` itself is green. The job is cut off 15 minutes into its CI,
 * whose `mobile` ends at 32, as the merge is seen; `lint`: beside it a `lint` too, red at minute 2 and, re-run, at that one.
 */
function cutKit(ends: ("cut" | "stopped" | "failure" | "success")[], lint?: number): Kit {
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

/** Merges one PR onto main through `k`; how often each check of its CI ran again there, by name. */
async function rerunsAfter(k: Kit): Promise<{ packaged: number; edge: number }> {
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  await k.enqueue(1);
  await drain(k, 14);
  expect(k.change(1).state).toBe("merged");
  const runs = k.gh.runs!(k.change(1).mergedSha!) as { name: string }[];
  const again = (name: string) => runs.filter((r) => r.name === name).length - 1;
  return { packaged: again("desktop-packaged"), edge: again("edge") };
}

test("a job cut off at its time limit on main runs again once, before the check that only repeats it: green, and nothing is reverted", async () => {
  const k = cutKit(["cut", "success"]);
  const reruns = await rerunsAfter(k);
  expect(k.gh.reverted).toEqual([]);
  expect(reruns).toEqual({ packaged: 1, edge: 1 });
  expect(k.host.orders).toEqual([]);
});

test("a job cut off that fails on its re-run, and again on the usual one, still has its merge reverted", async () => {
  const k = cutKit(["cut", "failure", "failure"]);
  expect((await rerunsAfter(k)).packaged).toBe(2);
  expect(k.gh.reverted).toEqual([1]);
});

test("a job cut off again on its re-run opens fix orders and blames no merge, and never runs a third time", async () => {
  const k = cutKit(["cut", "cut", "success"]);
  expect((await rerunsAfter(k)).packaged).toBe(1);
  expect(k.gh.reverted).toEqual([]);
  expect(k.host.orders.map((o) => JSON.stringify(o)).filter((o) => o.includes("`desktop-packaged` on main: it was cut off at its time limit"))).toHaveLength(1);
});

test("a job cut off twice that somebody re-runs green before the check that repeated it is judged blames no merge", async () => {
  const k = cutKit(["cut", "cut", "success"]);
  const run = k.gh.run.bind(k.gh);
  let failed = 0;
  k.gh.run = async (args) => {
    // The bisect of `edge`, red twice by now, can't read main's commits for a pass (three tries); the job passes meanwhile.
    const cut = k.gh.reruns.find((j) => k.gh.cutOff.has(j + 1));
    if (failed < 3 && cut !== undefined && k.gh.failedReruns.length > 0 && args.some((a) => a.includes("/commits?sha="))) {
      if (failed++ === 0) k.gh.reruns.push(cut + 1);
      return { exitCode: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" };
    }
    return run(args);
  };
  expect(await rerunsAfter(k)).toEqual({ packaged: 2, edge: 1 });
  expect(failed).toBe(3);
  expect(k.gh.reverted).toEqual([]);
});

test.each([
  ["then passes", ["failure", "cut", "success"], []],
  ["is cut off again", ["failure", "cut", "cut"], []],
  // Its own failure, not a repeat of the cut-off.
  ["then fails again", ["failure", "cut", "failure"], [1]],
] as const)("a job that fails, is cut off on its re-run and %s: only a failure of its own that repeats has the merge reverted", async (_, ends, reverted) => {
  const k = cutKit([...ends]);
  await rerunsAfter(k);
  expect(k.gh.reverted).toEqual([...reverted]);
});

test("a job someone or a newer push stopped is not run again", async () => {
  expect((await rerunsAfter(cutKit(["stopped", "success"]))).packaged).toBe(0);
});

test.each([
  ["before that", 14],
  ["once that job had run again", 36],
])("a check red before the job beside it was cut off, and again %s, has its merge reverted", async (_, minute) => {
  const k = cutKit(["cut", "failure", "success"], minute);
  await rerunsAfter(k);
  expect(k.gh.reverted).toEqual([1]);
});

test.each([
  ["its re-run", "/rerun", 2],
  // Each read is tried three times by itself.
  ["why it was cancelled", "/annotations", 6],
] as const)("GitHub refusing %s at first, long after the job was cut off but as its CI ended, has it asked again: green, and nothing is reverted", async (_, path, times) => {
  const k = cutKit(["cut", "success"]);
  const run = k.gh.run.bind(k.gh);
  let refused = 0;
  k.gh.run = async (args) => {
    if (refused < times && args.some((a) => a.includes(path))) {
      refused++;
      return { exitCode: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" };
    }
    return run(args);
  };
  expect(await rerunsAfter(k)).toEqual({ packaged: 1, edge: 1 });
  expect(refused).toBe(times);
  expect(k.gh.reverted).toEqual([]);
  expect(k.host.orders).toEqual([]);
});

// "Merge, then verify" over the fake GitHub of train_kit.ts: each ready PR merges on its own green CI on a fresh
// rebase, side by side and never in a batch; a base turned red by two PRs that pass alone is bisected, the culprit
// reverted first and sent back to its writer; a flake on the base reverts nothing, nor does a failure its re-run doesn't
// repeat test for test; a base that requires branches up to
// date makes a PR go again, never fail. Counts, not milliseconds, measure what the line saves.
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
function kit(red: (sha: string) => boolean, upToDate = false): Kit {
  const k = new Kit();
  kits.push(k);
  k.host.mode = "verify_after";
  k.gh.upToDate = upToDate;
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

test("a check red on the base that passes its one re-run is a flake: nothing is reverted, no order opens", async () => {
  const k = kit(() => false);
  const flaked = true;
  const runs = k.gh.runs!;
  k.gh.runs = (sha) => {
    const [r] = runs(sha) as Record<string, unknown>[];
    const onMain = gitOut(k.origin, ["rev-parse", "main"]) === gitOut(k.origin, ["rev-parse", sha]);
    if (!onMain || !flaked) return [r!];
    // Red on the merged commit, green on the train's re-run of it.
    const id = r!.id as number;
    return k.gh.failedReruns.includes(id) ? [{ ...r, conclusion: "failure" }, { ...r, id: id + 500, conclusion: "success" }] : [{ ...r, conclusion: "failure" }];
  };
  k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  await k.enqueue(1);
  await drain(k, 10);
  expect(k.change(1).state).toBe("merged");
  expect(k.gh.failedReruns).toHaveLength(1);
  expect(k.gh.reverted).toEqual([]);
  expect(k.host.orders).toEqual([]);
  expect(k.host.wakes.filter((w) => w.includes("reverted:"))).toEqual([]);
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

test("a different test failing on each run of the base is flaky: nothing reverted, no order", async () => {
  const k = rerunKit(["breaker_follow > three agents dying on a machine"], ["browser > screen measures"]);
  const logged = await mergeOne(k);
  expect(k.gh.reverted).toEqual([]);
  expect(k.host.orders).toEqual([]);
  const flaky = logged.filter((l) => l.includes("is flaky, not reverted"));
  expect(flaky).toHaveLength(1);
  expect(flaky[0]).toContain("then browser > screen measures on its re-run");
});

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

// The train's waits as the Rust hub has them since #1303, #1327, #1334, #1345 and #1300 (crates/fleetd/src/hub/train/
// tests.rs, tests/restarts.rs, tests/regen.rs): a check the train re-ran is waited for until its re-run is done; a
// check red on main after a merge is re-run once, then gets one fix order; the train's waits on a Change survive a
// restart; a removed project's PRs leave the train once; repeating warnings log at most hourly.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { type Train } from "../src/hub/train/service.ts";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const kit = () => {
  const k = new Kit();
  kits.push(k);
  return k;
};

const MINUTE = 60_000;
const BEFORE = "2026-10-17T09:00:00Z";

/** A job `id` of workflow run `run`, done with `conclusion`. */
const job = (id: number, run: number, name: string, conclusion: string) => ({
  id,
  name,
  status: "completed",
  conclusion,
  started_at: BEFORE,
  completed_at: BEFORE,
  html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${id}`,
});

/** A check `id` of its own run, running while `conclusion` is undefined. */
const run = (id: number, name: string, conclusion?: string) => ({
  id,
  name,
  status: conclusion !== undefined ? "completed" : "in_progress",
  conclusion: conclusion ?? null,
  started_at: BEFORE,
  html_url: `https://github.com/${REPO}/actions/runs/${id}/job/${id}`,
});

const step = async (k: Kit, train: Train = k.train, by = 61_000) => {
  k.clock.ms += by;
  return train.step(REPO);
};

// --- #1334: a check the train re-ran for failing is waited for until its re-run is done ---

/**
 * `bun (experimental)`, outside the fast set, fails on the PR's own head while the required `build` passes. The train
 * re-runs it, and its re-run stays queued, then runs, for a few reads before it is done with `conclusion`. Returns how
 * often the re-run was read done.
 */
function nonFastReRun(k: Kit, conclusion: string): { done: number } {
  const seen = { done: 0 };
  let reads = 0;
  k.gh.required = ["build"];
  k.gh.runs = () => {
    const runs: Record<string, unknown>[] = [job(5, 1, "build", "success"), job(10, 2, "bun (experimental)", "failure")];
    if (k.gh.reruns.length > 0) {
      const rerun: Record<string, unknown> = job(11, 2, "bun (experimental)", conclusion);
      const n = reads++;
      if (n >= 4) {
        seen.done++;
        return [...runs, rerun];
      }
      runs.push({ ...rerun, status: n === 0 ? "queued" : "in_progress", conclusion: null });
    }
    return runs;
  };
  return seen;
}

test("a failed check outside the fast set is waited for on its re-run, and failing again goes back to its author", async () => {
  const k = kit();
  const seen = nonFastReRun(k, "failure");
  k.pr(7, "fleetd/T7-docs", { "docs.md": "docs\n" });
  await k.enqueue(7);
  await k.settle();
  expect(seen.done).toBeGreaterThan(0);
  expect(k.change(7).state).toBe("ci_failed");
  expect(k.gh.reruns).toEqual([10]);
  expect(k.gh.log.some((l) => l.startsWith("merge "))).toBe(false);
  expect(k.host.sends.some(([, m]) => m.includes("flaky"))).toBe(false);
  expect(k.host.sends.at(-1)![1]).toContain("bun (experimental) (failure)");
  expect(k.host.wakes.some((w) => w.includes("flaky CI on"))).toBe(false);
});

// --- #1303: a check failing on main after a merge is re-run once before one fix order; manual runs ignored ---

/**
 * A kit whose `unit` gates merges and whose `ios sessions` runs only after them, as job 50 of workflow run `wfRun`:
 * `ios` says how it is done from the workflow runs whose failed jobs the train re-ran so far.
 */
function kitWithLateIos(wfRun: number, ios: (reruns: number[]) => Record<string, unknown>[]): Kit {
  const k = kit();
  k.gh.required = ["unit"];
  k.trainFile([]);
  k.gh.runs = () => [
    job(1, 1, "unit", "success"),
    ...ios(k.gh.failedReruns).map((r) => ({ ...r, html_url: `https://github.com/${REPO}/actions/runs/${wfRun}/job/${r.id === 50 ? 50 : 51}` })),
  ];
  return k;
}

/** PR 7 merged, alone. */
async function merged(k: Kit): Promise<void> {
  k.pr(7, "fleetd/T7-a", { "a1.txt": "a\n" });
  await k.enqueue(7);
  expect(await step(k)).toBe(true);
  expect(k.change(7).state).toBe("merged");
}

test("a check that fails on main and passes its one re-run opens nothing, and the status says it is re-run", async () => {
  let failed = false;
  let rerunDone = false;
  const k = kitWithLateIos(40, (reruns) => {
    const runs = [run(50, "ios sessions", failed ? "failure" : undefined)];
    if (reruns.length > 0) runs.push(run(51, "ios sessions", rerunDone ? "success" : undefined));
    return runs;
  });
  await merged(k);

  failed = true;
  await step(k);
  expect(k.gh.failedReruns).toEqual([40]);
  // The re-run goes: main waits for it, and the status says why.
  await step(k);
  expect(k.train.mainCiNote(REPO)).toBe("`ios sessions` failed on main after the merge, re-running once");

  rerunDone = true;
  await step(k);
  expect(k.train.mainCiNote(REPO)).toBeUndefined();
  await step(k, k.train, 6 * MINUTE);
  expect(k.host.orders).toEqual([]);
  expect(k.gh.failedReruns.length).toBe(1);
  expect(k.train.records.watches(REPO)).toEqual([]);
});

test("a check that fails on main and on its re-run opens one fix order, and is never re-run again", async () => {
  let failed = false;
  // GitHub's re-run of job 50 fails again (`failingAgain`).
  const k = kitWithLateIos(40, () => [run(50, "ios sessions", failed ? "failure" : undefined)]);
  await merged(k);

  failed = true;
  await step(k);
  expect(k.gh.failedReruns).toEqual([40]);
  expect(k.host.orders).toEqual([]);
  expect(k.train.mainCiNote(REPO)).toBe("`ios sessions` is red on main, re-running once");
  for (let i = 0; i < 3; i++) await step(k);
  expect(k.host.orders.length).toBe(1);
  expect(k.host.orders[0]![1]).toContain("and again when the train re-ran it once.");
  expect(k.gh.failedReruns).toEqual([40]);
  expect(k.train.mainCiNote(REPO)).toBe("`ios sessions` is red on main, fix in progress");
});

// --- #1345: the train's waits survive a hub restart ---



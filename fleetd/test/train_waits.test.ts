import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Train } from "../src/hub/train/service.ts";
import { watchMerge } from "../src/hub/train/watch.ts";
import { git, Kit, PROJECT, REPO } from "./train_kit.ts";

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

// --- Stacked PRs merged into another open PR's branch open no fix order; they tell that PR's writer instead ---

function watchEarlierMerge(k: Kit, number: number, base: string): string {
  pushTo(k, base, { "sub.txt": "sub\n" });
  const sha = k.gh.headOf(base)!;
  k.train.records.ensureTrain(REPO, PROJECT, k.clock.ms);
  watchMerge(k.train, REPO, base, sha, `https://github.com/${REPO}/pull/${number}`);
  return sha;
}

/** Pushes one more commit onto `branch` in origin (branching from `from` when it doesn't exist yet). */
function pushTo(k: Kit, branch: string, files: Record<string, string>, from = branch): void {
  git(k.clone, ["fetch", "-q", "origin"]);
  git(k.clone, ["checkout", "-q", "-B", branch, `origin/${from}`]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(k.clone, path, ".."), { recursive: true });
    writeFileSync(join(k.clone, path), text);
  }
  git(k.clone, ["add", "-A"]);
  git(k.clone, ["commit", "-q", "-m", `more on ${branch}`]);
  git(k.clone, ["push", "-q", "origin", `${branch}:${branch}`]);
}

test("multiple red checks on a base PR's branch (not yet on the train) coalesce into one message to its writer and open no order", async () => {
  let failed = false;
  const k = kit();
  k.gh.required = ["unit"];
  k.trainFile([]);
  k.gh.runs = () => [
    job(1, 1, "unit", "success"),
    ...(failed
      ? [
          { ...run(60, "fleetd", "failure"), html_url: `https://github.com/${REPO}/actions/runs/41/job/60` },
          { ...run(61, "fleetd build", "failure"), html_url: `https://github.com/${REPO}/actions/runs/41/job/61` },
        ]
      : []),
  ];
  k.pr(20, "fleetd/T20-base", { "base.txt": "base\n" }, { draft: true });
  k.host.branches.set("T20", "fleetd/T20-base");
  watchEarlierMerge(k, 21, "fleetd/T20-base");
  await step(k);

  failed = true;
  await step(k);
  expect(k.gh.failedReruns).toEqual([41]);
  for (let i = 0; i < 4; i++) await step(k);
  expect(k.host.orders).toEqual([]);
  const toBaseWriter = k.host.sends.filter(([id]) => id === "T20");
  expect(toBaseWriter).toHaveLength(1);
  expect(toBaseWriter[0]![1]).toContain("`fleetd`");
  expect(toBaseWriter[0]![1]).toContain("`fleetd build`");
  expect(toBaseWriter[0]![1]).toContain(`https://github.com/${REPO}/actions/runs/41/job/`);
});

// --- #1345: the train's waits survive a hub restart ---

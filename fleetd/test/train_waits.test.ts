import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Train } from "../src/hub/train/service.ts";
import { watchMerge } from "../src/hub/train/watch.ts";
import { git, job as trainJob, Kit, PROJECT, REPO } from "./train_kit.ts";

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

const job = (id: number, run: number, name: string, conclusion: string) => trainJob(id, run, name, conclusion, BEFORE);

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

test("the scheduled workflow owns repeat failures across restarts and changing jobs, until a green night", async () => {
  const k = kit();
  const sha = k.gh.headOf("main")!;
  const runs: Awaited<ReturnType<Train["github"]["scheduledRuns"]>> = [];
  const night = async (id: number, conclusion: string, workflow_id = 42) => {
    const train = k.restarted();
    train.records.ensureTrain(REPO, PROJECT, k.clock.ms);
    const html_url = `https://github.com/${REPO}/actions/runs/${id}`;
    if (runs[0]?.id !== id) runs.unshift({ id, workflow_id, conclusion, head_sha: sha, updated_at: new Date(k.clock.ms).toISOString(), html_url });
    train.github.scheduledRuns = async () => runs;
    train.github.runJobs = async () => [{ name: id === 1 ? "one" : "two", conclusion }];
    await step(k, train);
    return html_url;
  };
  await night(1, "failure");
  const link = await night(2, "failure");
  await night(2, "failure");
  expect(k.host.orders).toHaveLength(1);
  expect(k.host.wakes.filter(line => line.includes(link) && line.includes("two"))).toHaveLength(1);
  await night(3, "success");
  expect(k.host.closedOrders.size).toBe(0);
  await night(4, "failure");
  expect(k.host.orders).toHaveLength(2);
  await night(5, "failure", 43);
  expect(k.host.orders).toHaveLength(3);
});

// --- Stacked PRs merged into another open PR's branch open no fix order; they tell that PR's writer instead ---

function watchEarlierMerge(k: Kit, number: number, base: string): string {
  pushTo(k, base, { "sub.txt": `sub ${number}\n` });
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

// --- No fix order for an older commit once a newer commit on main already passed the check ---

test("a late failure on older commits opens no fix order once a newer commit on main already passed the check", async () => {
  const k = kit();
  k.gh.required = ["unit"];
  k.trainFile([]);
  const bySha = new Map<string, Record<string, unknown>[]>();
  k.gh.runs = (ref) => bySha.get(k.gh.headOf(ref) ?? ref) ?? [job(1, 1, "unit", "success")];

  const old1 = watchEarlierMerge(k, 101, "main");
  bySha.set(old1, [job(10, 40, "unit", "success"), job(101, 40, "pin", "failure")]);
  await step(k);
  expect(k.gh.failedReruns).toEqual([40]);

  const old2 = watchEarlierMerge(k, 102, "main");
  bySha.set(old1, [job(10, 40, "unit", "success"), { ...run(1101, "pin"), html_url: `https://github.com/${REPO}/actions/runs/40/job/1101` }]);
  bySha.set(old2, [job(11, 41, "unit", "success"), job(102, 41, "pin", "failure")]);
  await step(k);
  expect(k.gh.failedReruns).toEqual([40]);

  // A newer commit passes `pin` on main while the older rerun is still running; then an even newer commit has `pin` running.
  k.commitMain({ "fix.txt": "fixed\n" });
  const newer = k.gh.headOf("main")!;
  bySha.set(newer, [job(12, 42, "unit", "success"), job(103, 42, "pin", "success")]);
  await step(k);

  k.commitMain({ "more.txt": "more\n" });
  const newest = k.gh.headOf("main")!;
  bySha.set(newest, [job(13, 43, "unit", "success"), { ...run(104, "pin"), html_url: `https://github.com/${REPO}/actions/runs/43/job/104` }]);

  // Now the rerun of `old1` finishes failing while `old2` is still failed.
  bySha.set(old1, [job(10, 40, "unit", "success"), job(1101, 40, "pin", "failure")]);
  await step(k, k.train, 6 * 60_000);
  await step(k);
  expect(k.host.orders).toEqual([]);
  expect(k.train.records.watches(REPO)).toEqual([]);
});

test("a newer commit where the check is still running waits to decide without opening or skipping early", async () => {
  const runCase = async (newerConclusion: "success" | "failure") => {
    const k = kit();
    k.gh.required = ["unit"];
    k.trainFile([]);
    const bySha = new Map<string, Record<string, unknown>[]>();
    k.gh.runs = (ref) => bySha.get(k.gh.headOf(ref) ?? ref) ?? [job(1, 1, "unit", "success")];

    const older = watchEarlierMerge(k, 201, "main");
    bySha.set(older, [job(10, 50, "unit", "success"), job(501, 50, "pin", "failure")]);
    await step(k);
    expect(k.gh.failedReruns).toEqual([50]);

    // Older rerun fails while a newer commit on main still has `pin` running.
    k.commitMain({ "next.txt": "next\n" });
    const newer = k.gh.headOf("main")!;
    bySha.set(older, [job(10, 50, "unit", "success"), job(1501, 50, "pin", "failure")]);
    bySha.set(newer, [job(11, 51, "unit", "success"), { ...run(503, "pin"), html_url: `https://github.com/${REPO}/actions/runs/51/job/503` }]);
    await step(k, k.train, 6 * 60_000);
    expect(k.host.orders).toEqual([]);
    expect(k.train.records.watches(REPO).map((w) => w.sha)).toEqual([older]);

    // Now the newer commit finishes `pin`.
    bySha.set(newer, [job(11, 51, "unit", "success"), job(503, 51, "pin", newerConclusion)]);
    await step(k);
    await step(k);
    return k;
  };

  const passed = await runCase("success");
  expect(passed.host.orders).toEqual([]);
  expect(passed.train.records.watches(REPO)).toEqual([]);

  const failed = await runCase("failure");
  expect(failed.host.orders).toHaveLength(1);
});

test("red on the newest commit opens one order, and passing on a newer commit closes an idle order or notifies a busy one once", async () => {
  const setup = async (busy: boolean) => {
    const k = kit();
    k.gh.required = ["unit"];
    k.trainFile([]);
    const bySha = new Map<string, Record<string, unknown>[]>();
    k.gh.runs = (ref) => bySha.get(k.gh.headOf(ref) ?? ref) ?? [job(1, 1, "unit", "success")];

    const bad = watchEarlierMerge(k, 301, "main");
    bySha.set(bad, [job(10, 60, "unit", "success"), job(601, 60, "pin", "failure")]);
    await step(k);
    bySha.set(bad, [job(10, 60, "unit", "success"), job(1601, 60, "pin", "failure")]);
    await step(k);
    await step(k);
    expect(k.host.orders).toHaveLength(1);

    const orderId = "W100";
    if (busy) {
      k.host.tasks.set("T99", { taskId: "T99", projectRef: PROJECT, workstreamId: orderId, kind: "write", state: "running" });
    }
    const wakesBefore = k.host.wakes.length;

    k.commitMain({ "good.txt": "good\n" });
    const good = k.gh.headOf("main")!;
    bySha.set(good, [job(11, 61, "unit", "success"), job(603, 61, "pin", "success")]);
    await step(k);
    return { k, orderId, good, wakesBefore };
  };

  const idle = await setup(false);
  expect(idle.k.host.closedOrders.get(idle.orderId)).toContain("`pin` passed on main");
  expect(idle.k.host.closedOrders.get(idle.orderId)).toContain(idle.good.slice(0, 12));

  const busy = await setup(true);
  expect(busy.k.host.closedOrders.has(busy.orderId)).toBe(false);
  const wakes = busy.k.host.wakes.slice(busy.wakesBefore);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain("`pin` passed on main");
  expect(wakes[0]).toContain(busy.good.slice(0, 12));
  expect(wakes[0]).toContain(busy.orderId);

  // Another pass does not wake the lead a second time.
  await step(busy.k);
  expect(busy.k.host.wakes.slice(busy.wakesBefore)).toHaveLength(1);
});

test("steady merges faster than a red check still re-run and open one fix order", async () => {
  const runSteady = async (everyMin: number, takesMin: number) => {
    const k = kit();
    k.gh.required = ["unit"];
    k.trainFile([]);
    k.train.records.ensureTrain(REPO, PROJECT, k.clock.ms);
    const startMs = k.clock.ms;
    const commits = new Map<string, { atMs: number; runId: number; jobId: number; rerunJobId: number; rerunAtMs?: number }>();
    let seq = 0;

    k.gh.runs = (ref) => {
      const sha = k.gh.headOf(ref) ?? ref;
      const c = commits.get(sha);
      if (!c) return [job(1, 1, "unit", "success")];
      const now = k.clock.ms;
      const done = now - c.atMs >= takesMin * 60_000;
      const runs: Record<string, unknown>[] = [
        job(c.jobId - 1, c.runId, "unit", "success"),
        done
          ? job(c.jobId, c.runId, "pin", "failure")
          : { ...run(c.jobId, "pin"), html_url: `https://github.com/${REPO}/actions/runs/${c.runId}/job/${c.jobId}` },
      ];
      if (k.gh.failedReruns.includes(c.runId)) {
        c.rerunAtMs ??= now;
        const rerunDone = now - c.rerunAtMs >= takesMin * 60_000;
        runs.push(
          rerunDone
            ? job(c.rerunJobId, c.runId, "pin", "failure")
            : { ...run(c.rerunJobId, "pin"), html_url: `https://github.com/${REPO}/actions/runs/${c.runId}/job/${c.rerunJobId}` },
        );
      }
      return runs;
    };

    const mergeOne = () => {
      seq++;
      k.commitMain({ [`steady-${seq}.txt`]: `${seq}\n` });
      const sha = k.gh.headOf("main")!;
      commits.set(sha, { atMs: k.clock.ms, runId: 100 + seq, jobId: 1000 + seq * 10, rerunJobId: 2000 + seq * 10 });
      watchMerge(k.train, REPO, "main", sha, `https://github.com/${REPO}/pull/${400 + seq}`);
    };

    mergeOne();
    let nextMergeMin = everyMin;
    let firstOrderMin: number | undefined;
    for (let min = 2; min <= 120; min += 2) {
      k.clock.ms = startMs + min * 60_000;
      if (min >= nextMergeMin) {
        mergeOne();
        nextMergeMin += everyMin;
      }
      await k.train.step(REPO);
      if (firstOrderMin === undefined && k.host.orders.length > 0) {
        firstOrderMin = min;
        break;
      }
    }
    return { orders: k.host.orders.length, reruns: k.gh.failedReruns.length, firstOrderMin };
  };

  const fast = await runSteady(6, 10);
  expect(fast.orders).toBe(1);
  expect(fast.reruns).toBeGreaterThanOrEqual(1);
  expect(fast.firstOrderMin).toBeLessThanOrEqual(40);

  const medium = await runSteady(10, 12);
  expect(medium.orders).toBe(1);
  expect(medium.reruns).toBeGreaterThanOrEqual(1);
  expect(medium.firstOrderMin).toBeLessThanOrEqual(50);
});

test("passing a dependent check on a commit merged before the fix order opened still closes the idle order", async () => {
  for (const gapMs of [30_000, 61_000]) {
    const k = kit();
    k.gh.required = ["unit"];
    k.trainFile([]);
    const bySha = new Map<string, Record<string, unknown>[]>();
    k.gh.runs = (ref) => bySha.get(k.gh.headOf(ref) ?? ref) ?? [job(1, 1, "unit", "success")];

    const oldSha = watchEarlierMerge(k, 501, "main");
    bySha.set(oldSha, [job(10, 70, "unit", "success"), job(701, 70, "gate", "failure")]);
    await step(k, k.train, 61_000);
    expect(k.gh.failedReruns).toEqual([70]);

    k.clock.ms += 1_000;
    const nextSha = watchEarlierMerge(k, 502, "main");
    bySha.set(nextSha, [{ ...run(702, "unit"), html_url: `https://github.com/${REPO}/actions/runs/71/job/702` }]);
    bySha.set(oldSha, [job(10, 70, "unit", "success"), job(1701, 70, "gate", "failure")]);
    await step(k, k.train, 61_000);
    expect(k.host.orders).toHaveLength(1);

    bySha.set(nextSha, [job(702, 71, "unit", "success"), job(703, 71, "gate", "success")]);
    await step(k, k.train, gapMs);
    for (let i = 0; i < 5 && k.host.closedOrders.size === 0; i++) await step(k, k.train, 61_000);
    expect(k.host.closedOrders.size).toBe(1);
  }
});

test("a newer commit's passing check survives a hub restart even when main's head skips that check", async () => {
  const k = kit();
  k.gh.required = ["unit"];
  k.trainFile([]);
  const bySha = new Map<string, Record<string, unknown>[]>();
  k.gh.runs = (ref) => bySha.get(k.gh.headOf(ref) ?? ref) ?? [job(1, 1, "unit", "success")];

  const oldSha = watchEarlierMerge(k, 601, "main");
  bySha.set(oldSha, [job(10, 80, "unit", "success"), job(801, 80, "pin", "failure")]);
  await step(k);
  expect(k.gh.failedReruns).toEqual([80]);

  bySha.set(oldSha, [job(10, 80, "unit", "success"), { ...run(1801, "pin"), html_url: `https://github.com/${REPO}/actions/runs/80/job/1801` }]);
  const goodSha = watchEarlierMerge(k, 602, "main");
  bySha.set(goodSha, [job(11, 81, "unit", "success"), job(802, 81, "pin", "success")]);
  await step(k);
  await step(k, k.train, 6 * 60_000);
  expect(k.train.records.watches(REPO).map((w) => w.sha)).toEqual([oldSha]);

  const headSha = watchEarlierMerge(k, 603, "main");
  bySha.set(headSha, [job(12, 82, "unit", "success"), job(803, 82, "pin", "skipped")]);
  await step(k);

  const restarted = k.restarted();
  await step(k, restarted);

  bySha.set(oldSha, [job(10, 80, "unit", "success"), job(1801, 80, "pin", "failure")]);
  await step(k, restarted);
  await step(k, restarted);
  expect(k.host.orders).toEqual([]);
});

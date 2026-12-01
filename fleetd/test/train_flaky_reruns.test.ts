// A job that fails on a PR's own head gets one re-run, however often the workspace restarts (2026-12-01): #2374's
// Desktop QA shard `qa (ubuntu-latest, 4/4)` failed six times on one head, because each hub restart (an update every
// 10 to 20 minutes) forgot the train had re-run it, and the train held every PR behind it for two hours.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { jobAttempts } from "../src/hub/train/checks.ts";
import type { Train, TrainOptions } from "../src/hub/train/service.ts";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const BEFORE = "2026-10-17T09:00:00Z";
const QA = "qa (ubuntu-latest, 4/4)";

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

/**
 * A Kit whose workspace restarts each time the train has asked GitHub for a re-run: the wait after it stops the train,
 * as an update's restart does. `restarts` counts them.
 */
function restartingKit(): { k: Kit; restarts: () => number } {
  const box: { k?: Kit; asked: number; restarts: number } = { asked: 0, restarts: 0 };
  const sleep: TrainOptions["sleep"] = async (ms) => {
    const k = box.k!;
    k.clock.ms += ms;
    await Bun.sleep(0);
    if (k.gh.reruns.length > box.asked) {
      box.asked = k.gh.reruns.length;
      box.restarts++;
      throw new Error("the workspace restarted");
    }
  };
  const k = new Kit({ sleep });
  box.k = k;
  kits.push(k);
  return { k, restarts: () => box.restarts };
}

/**
 * PR 7's head: `build` passes and `QA` (job 10 of workflow run 2) fails; each re-run of an attempt of it (job id) is a
 * newer attempt (id + 1000) done with `again`. Every other head is green.
 */
function qaOn(k: Kit, again: string): void {
  k.gh.runs = (sha) => {
    if (sha !== k.gh.headOf("fleetd/T7-qa")) return [job(5, 1, "build", "success"), job(6, 1, QA, "success")];
    const attempts = [job(10, 2, QA, "failure")];
    for (const id of k.gh.reruns) attempts.push(job(id + 1000, 2, QA, again));
    return [job(5, 1, "build", "success"), ...attempts];
  };
}

/** Steps the train, restarting it as the workspace does whenever a step dies of a restart, until `done`. */
async function run(k: Kit, done: () => boolean): Promise<Train> {
  let train = k.train;
  for (let i = 0; i < 40 && !done(); i++) {
    k.clock.ms += 61_000;
    try {
      await train.step(REPO);
    } catch {
      train = k.restarted();
    }
  }
  return train;
}

test("a job that fails again after its one re-run goes back to its writer across restarts, and the next PR merges", async () => {
  const { k, restarts } = restartingKit();
  k.gh.required = ["build"];
  qaOn(k, "failure");
  k.pr(7, "fleetd/T7-qa", { "qa.md": "qa\n" });
  await k.enqueue(7);
  await run(k, () => k.change(7).state === "ci_failed");
  // One re-run, then the restart: the train after it reads that the job failed twice on this head, and stops there.
  expect(restarts()).toBe(1);
  expect(k.gh.reruns).toEqual([10]);
  const back = k.change(7);
  expect(back.state).toBe("ci_failed");
  expect(back.lastError).toContain(`CI failed on ${back.headSha.slice(0, 12)}: ${QA} (failure)`);
  const [to, text] = k.host.sends.at(-1)!;
  expect(to).toBe("T7");
  expect(text).toContain("the merge train did not merge it: CI failed");
  expect(k.host.sends.some(([, m]) => m.includes("flaky"))).toBe(false);
  // The line moves on: the next PR merges.
  k.pr(8, "fleetd/T8-docs", { "docs.md": "docs\n" });
  await k.enqueue(8);
  await run(k, () => k.change(8).state === "merged");
  expect(k.change(8).state).toBe("merged");
  expect(k.gh.reruns).toEqual([10]);
});

test("a job that fails once and passes its re-run still merges across a restart, its writer not told to fix it", async () => {
  const { k, restarts } = restartingKit();
  k.gh.required = ["build"];
  qaOn(k, "success");
  k.pr(7, "fleetd/T7-qa", { "qa.md": "qa\n" });
  await k.enqueue(7);
  await run(k, () => k.change(7).state === "merged");
  expect(restarts()).toBe(1);
  expect(k.change(7).state).toBe("merged");
  expect(k.gh.reruns).toEqual([10]);
  expect(k.host.sends.some(([, m]) => m.includes("did not merge it"))).toBe(false);
});

test("a job's attempts on its head: failures counted in its own workflow run, cancelled ones not, and a newer one seen", () => {
  const failed = job(1010, 2, QA, "failure");
  const attempts = [job(10, 2, QA, "failure"), job(500, 2, QA, "cancelled"), failed, job(30, 3, QA, "failure"), job(11, 2, "build", "failure")];
  expect(jobAttempts(failed, attempts)).toEqual({ failed: 2, newer: false });
  expect(jobAttempts(job(10, 2, QA, "failure"), [job(10, 2, QA, "failure")])).toEqual({ failed: 1, newer: false });
  // GitHub listing nothing yet still counts the failed run itself.
  expect(jobAttempts(failed, [])).toEqual({ failed: 1, newer: false });
  expect(jobAttempts(job(10, 2, QA, "failure"), [job(10, 2, QA, "failure"), { ...job(1010, 2, QA, "failure"), status: "queued", conclusion: null }])).toEqual({ failed: 1, newer: true });
});

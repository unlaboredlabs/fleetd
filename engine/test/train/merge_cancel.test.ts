import { expect } from "bun:test";
import { setup, ciOf, unfinished, batchPr, change, db, draft, hold, hubOf, ownTest, readyTogether, run, settle, sha, squashes } from "./merge_kit.ts";

setup();

// ---- The CI runs of a batch given up are cancelled (../../src/train/batch_runs.ts), and no others.

const green = (t: string, n: number) => void hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [run("check", "success")]);
/** Each way a batch of #32, #33 and #34 (its PR `n`) is given up: `green`, seen once its required check passed, other runs of it still going. */
const GIVEN_UP: [string, (t: string, n: number) => void][] = [
  ["its CI is red", (t, n) => void hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [run("check", "failure")])],
  ["its base moved", (t, n) => {
    hubOf(t).stale.add(n);
    green(t, n);
  }],
  ["a PR of it is held", (t) => hold(t, 33)],
  ["a PR of it is a draft again", (t, n) => {
    draft(t, 33);
    green(t, n);
  }],
  ["a PR of it was pushed to", (t, n) => {
    const h = hubOf(t);
    h.heads.set(sha("f", 33), 33);
    h.pulls.set(33, { ...h.pulls.get(33)!, head: { ...h.pulls.get(33)!.head, sha: sha("f", 33) } });
    green(t, n);
  }],
  ["a PR of it was closed", (t, n) => {
    hubOf(t).pulls.set(33, { ...hubOf(t).pulls.get(33)!, state: "closed" });
    green(t, n);
  }],
  ["a person merged a PR of it", (t, n) => {
    hubOf(t).pulls.set(33, { ...hubOf(t).pulls.get(33)!, state: "closed", merged: true, merge_commit_sha: sha("c", 33) });
    green(t, n);
  }],
  ["GitHub refuses its merge", (t, n) => {
    hubOf(t).refuse.set(n, "Pull Request is not mergeable");
    green(t, n);
  }],
];
for (const [why, giveUp] of GIVEN_UP)
  ownTest(`a batch given up as ${why} has its queued and running CI runs cancelled, and no other run is`, async ({ a, time }) => {
    const h = hubOf(a);
    squashes(a);
    h.ciOf = ciOf;
    // Each PR's own CI still runs on its own head, one from a branch named as the batch's is.
    for (const n of [32, 33, 34]) h.headRuns.set(sha("a", n), [{ id: n, status: "in_progress", head_branch: n === 34 ? "fleetd/train/batch" : `b${n}` }]);
    h.headRuns.set("b".repeat(40), [{ id: 9, status: "in_progress", head_branch: "main" }]);
    await readyTogether(a, [32, 33, 34]);
    await settle(a);
    const first = batchPr(h);
    expect(h.batch).toEqual([32, 33, 34]);
    time.ms += 5 * 60_000;
    await settle(a);
    expect(h.cancels).toEqual([]);
    giveUp(a, first);
    await settle(a);
    expect(h.pulls.get(first)!.state).toBe("closed");
    expect(h.cancels.sort()).toEqual(unfinished(first));
    // Nothing of it is left to look at; the batch formed since, if one was, keeps its runs.
    expect((await db.admin<{ head: string }[]>`select head from train_waits where team_id = ${a} and kind = 'batch_runs'`).filter((r) => r.head.startsWith(`${first}@`))).toEqual([]);
  });

ownTest("a batch built on another: given up, only its own runs are cancelled; landing both, it keeps its runs and the one it replaced loses its own", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [74, 75, 76]);
  await settle(a);
  const dropped = batchPr(h);
  expect(dropped).not.toBe(lead);
  time.ms += 60_000;
  hold(a, 75);
  await settle(a);
  const follower = batchPr(h);
  expect(h.pulls.get(dropped)!.state).toBe("closed");
  expect([lead, dropped]).not.toContain(follower);
  expect(h.cancels.sort()).toEqual(unfinished(dropped));
  time.ms += 5 * 60_000;
  for (const n of [lead, follower]) h.runs.set(h.pulls.get(n)!.head.sha, [run("check", "success")]);
  await settle(a);
  await settle(a);
  expect(await change(a, behind[0]!)).toMatchObject({ state: "merged", mergedSha: sha("c", follower) });
  expect(h.cancels.sort()).toEqual([...unfinished(lead), ...unfinished(dropped)].sort());
});

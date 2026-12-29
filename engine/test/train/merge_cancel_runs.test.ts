import { expect } from "bun:test";
import type { CheckRun } from "fleetd/hub/train/checks";
import { GithubError } from "../../src/github/index.ts";
import { GithubUnavailable } from "../../src/train/host.ts";
import { setup, ciOf, unfinished, batchPr, change, db, hold, hubOf, jobRun, linux, moves, ownTest, readyTogether, run, settle, sha, squashes, timed } from "./merge_kit.ts";

setup();

ownTest("a batch that merged keeps its runs, also when GitHub's answer to the merge never came", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    h.ciOf = ciOf;
    const ids = await readyTogether(t, [32, 33]);
    await settle(t);
    const opened = batchPr(h);
    time.ms += 5 * 60_000;
    if (t === b) h.unanswered.add(opened);
    h.runs.set(h.pulls.get(opened)!.head.sha, [run("check", "success")]);
    for (let i = 0; i < 3; i++) await settle(t);
    for (const id of ids) expect(await change(t, id)).toMatchObject({ state: "merged", mergedSha: sha("c", opened) });
    expect(h.cancels).toEqual([]);
    expect((await db.admin`select 1 from train_waits where team_id = ${t} and kind = 'batch_runs'`).length).toBe(0);
  }
});

ownTest("a batch given up on the commit the next one has too: that commit's runs are the live batch's, and go on", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  h.batchHead = sha("e", 1);
  await readyTogether(a, [32, 33, 34]);
  await settle(a);
  const first = batchPr(h);
  time.ms += 5 * 60_000;
  // GitHub answers no cancel until the next batch is in CI.
  h.cancelFails = new GithubUnavailable("GitHub didn't answer (502)");
  hold(a, 34);
  await settle(a);
  const live = batchPr(h);
  expect(live).not.toBe(first);
  expect(h.pulls.get(first)!.state).toBe("closed");
  expect(h.pulls.get(live)!).toMatchObject({ state: "open", head: { sha: h.batchHead } });
  expect(h.cancels).not.toContain(live * 10 + 1);
  delete h.cancelFails;
  h.cancels = [];
  await settle(a);
  expect(h.cancels).toEqual([]);
});

ownTest("GitHub refusing a cancel, or not answering it, doesn't hold up the train: refused is asked once, unanswered again", async ({ a, b, time }) => {
  for (const [t, error] of [[a, new GithubError("GitHub refused (403): Resource not accessible by integration", 403)], [b, new GithubUnavailable("GitHub didn't answer (502)")]] as const) {
    const h = hubOf(t);
    squashes(t);
    h.ciOf = ciOf;
    h.cancelFails = error;
    const ids = await readyTogether(t, [32, 33, 34]);
    await settle(t);
    const first = batchPr(h);
    time.ms += 5 * 60_000;
    hold(t, 33);
    await settle(t);
    // The others are in the next batch's CI all the same.
    for (const id of [ids[0]!, ids[2]!]) expect((await change(t, id)).state).toBe("ci");
    if (t === a) expect(h.cancels.sort()).toEqual(unfinished(first));
    else expect(h.cancels.length).toBeGreaterThan(2);
    delete h.cancelFails;
    h.cancels = [];
    await settle(t);
    expect(h.cancels.sort()).toEqual(t === a ? [] : unfinished(first));
    const next = batchPr(h);
    h.runs.set(h.pulls.get(next)!.head.sha, [run("check", "success")]);
    for (let i = 0; i < 2; i++) await settle(t);
    for (const id of [ids[0]!, ids[2]!]) expect((await change(t, id)).state).toBe("merged");
  }
});

ownTest("a batch given up at once: its runs GitHub lists a moment later are cancelled too, not the one its closing started", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  await readyTogether(a, [32, 33]);
  await settle(a);
  const first = batchPr(h);
  hold(a, 33);
  await settle(a);
  expect(h.pulls.get(first)!.state).toBe("closed");
  const [queued] = ciOf(first, h.pulls.get(first)!.head.ref);
  h.headRuns.set(h.pulls.get(first)!.head.sha, [queued!, { ...queued!, id: 7, created_at: new Date(time.ms + 1000).toISOString() }]);
  time.ms += 20_000;
  await settle(a);
  expect(h.cancels).toEqual([first * 10 + 1]);
  // A minute after it was made, it isn't looked at again.
  time.ms += 60_000;
  await settle(a);
  expect((await db.admin`select 1 from train_waits where team_id = ${a} and kind = 'batch_runs'`).length).toBe(0);
  expect(h.cancels).toEqual([first * 10 + 1]);
});

ownTest("a batch that runs out of time alone cancels its queued and running CI runs, leaving other PRs and main alone", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  for (const n of [32, 33, 34]) h.headRuns.set(sha("a", n), [{ id: n, status: "in_progress", head_branch: n === 34 ? "fleetd/train/batch" : `b${n}` }]);
  h.headRuns.set("b".repeat(40), [{ id: 9, status: "in_progress", head_branch: "main" }]);
  const ids = await readyTogether(a, [32, 33, 34]);
  await settle(a);
  const first = batchPr(h);
  const t0 = time.ms;
  h.runs.set(h.pulls.get(first)!.head.sha, [...linux(t0), timed(t0, "mac 1/3", 5)]);
  time.ms = t0 + 50 * 60_000;
  await settle(a);
  expect(h.pulls.get(first)!.state).toBe("closed");
  expect((await moves(a, ids[0]!)).some((m) => m.includes(`batch #${first}'s CI timed out: mac 1/3 ran for 45 min without finishing`))).toBe(true);
  expect(h.cancels.sort()).toEqual(unfinished(first));
});

ownTest("a batch out of time with another built on it cancels its own CI runs at once, doesn't re-run them, and leaves the live batch's, other PRs' and main's runs alone", async ({ a, b, time }) => {
  const stage: Record<string, { ids: string[]; lead: number; follower: number }> = {};
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    h.ciOf = ciOf;
    for (const n of [72, 73, 74, 75]) h.headRuns.set(sha("a", n), [{ id: n, status: "in_progress", head_branch: `b${n}` }]);
    h.headRuns.set("b".repeat(40), [{ id: 9, status: "in_progress", head_branch: "main" }]);
    const ahead = await readyTogether(t, [72, 73]);
    await settle(t);
    const lead = batchPr(h);
    const behind = await readyTogether(t, [74, 75]);
    await settle(t);
    stage[t] = { ids: [...ahead, ...behind], lead, follower: batchPr(h) };
    expect(stage[t]!.follower).not.toBe(lead);
  }
  const t0 = time.ms;
  const checks = (t: string, n: number, macs: CheckRun[]) => hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [...linux(t0), ...macs]);
  const states = async (t: string) => await Promise.all(stage[t]!.ids.map(async (id) => (await change(t, id)).state));
  for (const t of [a, b]) {
    checks(t, stage[t]!.lead, [timed(t0, "mac 1/3", 5)]);
    checks(t, stage[t]!.follower, [timed(t0, "mac 1/3", 40)]);
  }
  // Lead hangs: its runs are cancelled right away while follower still runs.
  time.ms = t0 + 52 * 60_000;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(await states(t)).toEqual(["ci", "ci", "ci", "ci"]);
    expect(hubOf(t).pulls.get(stage[t]!.follower)!.state).toBe("open");
    expect(hubOf(t).cancels.sort()).toEqual(unfinished(stage[t]!.lead));
    // GitHub now shows the cancelled lead job as cancelled: the next step never reads or re-runs it.
    checks(t, stage[t]!.lead, [jobRun(91, "mac 1/3", "cancelled", 900, 901)]);
  }
  time.ms = t0 + 53 * 60_000;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(hubOf(t).reruns).toEqual([]);
    expect(await states(t)).toEqual(["ci", "ci", "ci", "ci"]);
    expect(hubOf(t).cancels.sort()).toEqual(unfinished(stage[t]!.lead));
  }
  // Team a: follower passes and lands both, keeping its own runs.
  checks(a, stage[a]!.follower, [timed(t0, "mac 1/3", 40, 54)]);
  time.ms = t0 + 55 * 60_000;
  await settle(a);
  expect(await states(a)).toEqual(["merged", "merged", "merged", "merged"]);
  expect(hubOf(a).cancels.sort()).toEqual(unfinished(stage[a]!.lead));
  // Team b: follower also times out; both close with their timeout reasons and follower's runs are cancelled too.
  time.ms = t0 + 86 * 60_000;
  await settle(b);
  for (const [i, n] of [[0, stage[b]!.lead], [2, stage[b]!.follower]] as const) {
    expect(hubOf(b).pulls.get(n)).toMatchObject({ state: "closed", merged: false });
    expect((await moves(b, stage[b]!.ids[i]!)).some((m) => m.includes(`batch #${n}'s CI timed out: mac 1/3 ran for 45 min without finishing; each of its PRs goes alone`))).toBe(true);
  }
  expect(hubOf(b).cancels.sort()).toEqual([...unfinished(stage[b]!.lead), ...unfinished(stage[b]!.follower)].sort());
});

ownTest("a batch out of time on the same commit as the batch built on it leaves that commit's runs for the live batch", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  h.batchHead = sha("e", 1);
  const t0 = time.ms;
  await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  // Follower starts later, so at t0 + 52 lead is out of time while follower is still within its own 45 min.
  time.ms = t0 + 30 * 60_000;
  await readyTogether(a, [74, 75]);
  await settle(a);
  const follower = batchPr(h);
  expect(follower).not.toBe(lead);
  h.runs.set(h.batchHead, [...linux(t0), timed(t0, "mac 1/3", 5)]);
  time.ms = t0 + 52 * 60_000;
  await settle(a);
  expect(h.pulls.get(follower)!.state).toBe("open");
  expect(h.cancels).toEqual([]);
});

import { expect } from "bun:test";
import type { CheckRun } from "fleetd/hub/train/checks";
import { setup, BATCH_SKIP_WORKFLOW, batchPr, change, hubOf, jobRun, linux, moves, ownTest, pr, readyTogether, reviewed, settle, sha, squashes, timed } from "./merge_kit.ts";

setup();

ownTest("a batch out of time doesn't take down the one built on it: that one lands both once green, or goes with it once out of time too", async ({ a, b, time }) => {
  const stage: Record<string, { ids: string[]; lead: number; follower: number }> = {};
  for (const t of [a, b]) {
    squashes(t);
    const ahead = await readyTogether(t, [72, 73]);
    await settle(t);
    const lead = batchPr(hubOf(t));
    const behind = await readyTogether(t, [74, 75]);
    await settle(t);
    stage[t] = { ids: [...ahead, ...behind], lead, follower: batchPr(hubOf(t)) };
    expect(stage[t]!.follower).not.toBe(lead);
  }
  const t0 = time.ms;
  const checks = (t: string, n: number, macs: CheckRun[]) => hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [...linux(t0), ...macs]);
  const states = async (t: string) => await Promise.all(stage[t]!.ids.map(async (id) => (await change(t, id)).state));
  for (const t of [a, b]) {
    checks(t, stage[t]!.lead, [timed(t0, "mac 1/3", 5)]);
    checks(t, stage[t]!.follower, [timed(t0, "mac 1/3", 40)]);
  }
  // The first batch's job hangs, and the second's still runs in its own time.
  time.ms = t0 + 52 * 60_000;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(await states(t)).toEqual(["ci", "ci", "ci", "ci"]);
    expect(hubOf(t).pulls.get(stage[t]!.follower)!.state).toBe("open");
  }
  checks(a, stage[a]!.follower, [timed(t0, "mac 1/3", 40, 54)]);
  time.ms = t0 + 55 * 60_000;
  await settle(a);
  expect(await states(a)).toEqual(["merged", "merged", "merged", "merged"]);
  expect(hubOf(a).merges).toEqual([expect.stringContaining(`#${stage[a]!.follower} at `)]);
  time.ms = t0 + 86 * 60_000;
  await settle(b);
  for (const [i, n] of [[0, stage[b]!.lead], [2, stage[b]!.follower]] as const) {
    expect(hubOf(b).pulls.get(n)).toMatchObject({ state: "closed", merged: false });
    expect((await moves(b, stage[b]!.ids[i]!)).some((m) => m.includes(`batch #${n}'s CI timed out: mac 1/3 ran for 45 min without finishing; each of its PRs goes alone`))).toBe(true);
  }
});

ownTest("a PR alone out of time never lands with the batch behind it on a check that batch skips", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.workflowFiles = [[".github/workflows/ci.yml", BATCH_SKIP_WORKFLOW]];
  // Past the 10 minutes the train keeps a repo's workflows: it reads them again.
  time.ms += 11 * 60_000;
  pr(a, 42);
  const t0 = time.ms;
  const [unit, e2e] = [timed(t0, "unit", 0, 1), timed(t0, "e2e", 0, 1)];
  h.runs.set(sha("a", 42), [unit, timed(t0, "e2e", 1)]);
  const alone = await reviewed(a, 42);
  await settle(a);
  const behind = await readyTogether(a, [74, 75]);
  for (const n of [74, 75]) h.runs.set(sha("a", n), [unit, e2e]);
  await settle(a);
  const follower = batchPr(h);
  h.runs.set(h.pulls.get(follower)!.head.sha, [unit, { ...e2e, conclusion: "skipped" }]);
  time.ms = t0 + 47 * 60_000;
  await settle(a);
  expect(h.pulls.get(follower)).toMatchObject({ state: "closed", merged: false });
  expect(await change(a, alone)).toMatchObject({ state: "ci_failed", lastError: expect.stringContaining("e2e ran for 45 min without finishing") });
  expect((await moves(a, behind[0]!)).some((m) => m.includes(`batch #${follower} doesn't run e2e, which #42 ahead still needs`))).toBe(true);
  expect(h.merges.filter((m) => m.startsWith("#42") || m.startsWith(`#${follower} `))).toEqual([]);
});

ownTest("a PR alone out of time on a required check that never reported doesn't land with a batch that skipped it", async ({ a, b, time }) => {
  // Team a: other checks finished and the required check never came. Team b: one required check hung while another never came.
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    h.required = ["unit", "e2e"];
    pr(t, 42);
    const t0 = time.ms;
    const [unit, e2e] = [timed(t0, "unit", 0, 1), timed(t0, "e2e", 0, 1)];
    h.runs.set(sha("a", 42), [t === a ? unit : timed(t0, "unit", 1)]);
    const alone = await reviewed(t, 42);
    await settle(t);
    const behind = await readyTogether(t, [74, 75]);
    for (const n of [74, 75]) h.runs.set(sha("a", n), [unit, e2e]);
    await settle(t);
    const follower = batchPr(h);
    h.runs.set(h.pulls.get(follower)!.head.sha, [unit, { ...e2e, conclusion: "skipped" }]);
    time.ms = t0 + 47 * 60_000;
    await settle(t);
    expect(h.pulls.get(follower)).toMatchObject({ state: "closed", merged: false });
    expect(await change(t, alone)).toMatchObject({
      state: "ci_failed",
      lastError: expect.stringContaining(t === a ? "the required check e2e never reported" : "unit ran for 45 min without finishing"),
    });
    expect((await moves(t, behind[0]!)).some((m) => m.includes(`batch #${follower} doesn't run e2e, which #42 ahead still needs`))).toBe(true);
    expect(h.merges.filter((m) => m.startsWith("#42") || m.startsWith(`#${follower} `))).toEqual([]);
  }
});

ownTest("a PR alone out of time on another CI provider's status lands with the batch behind it that has it green", async ({ a, b, time }) => {
  // Team a: base rules readable and require the commit status. Team b: base rules unreadable so every status counts.
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    if (t === a) h.required = ["unit", "circle/e2e"];
    else h.protectionUnread = true;
    pr(t, 42);
    const t0 = time.ms;
    const unit = timed(t0, "unit", 0, 1);
    h.runs.set(sha("a", 42), [unit]);
    h.others.set(sha("a", 42), [{ context: "circle/e2e", state: "pending" }]);
    const alone = await reviewed(t, 42);
    await settle(t);
    const behind = await readyTogether(t, [74, 75]);
    for (const n of [74, 75]) {
      h.runs.set(sha("a", n), [unit]);
      h.others.set(sha("a", n), [{ context: "circle/e2e", state: "success" }]);
    }
    await settle(t);
    const follower = batchPr(h);
    h.runs.set(h.pulls.get(follower)!.head.sha, [timed(t0, "unit", 20, 48)]);
    h.others.set(h.pulls.get(follower)!.head.sha, [{ context: "circle/e2e", state: "success" }]);
    time.ms = t0 + 49 * 60_000;
    await settle(t);
    expect(h.pulls.get(follower)).toMatchObject({ merged: true });
    for (const id of [alone, ...behind]) expect((await change(t, id)).state).toBe("merged");
  }
});

ownTest("a job the train re-runs in the batch behind one out of time gets its own time, at the next steps too", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [74, 75]);
  await settle(a);
  const follower = batchPr(h);
  const t0 = time.ms;
  const head = h.pulls.get(follower)!.head.sha;
  h.runs.set(h.pulls.get(lead)!.head.sha, [timed(t0, "mac 1/3", 1)]);
  h.runs.set(head, [{ ...jobRun(91, "mac 1/3", "cancelled", 900, 901), started_at: new Date(t0).toISOString(), completed_at: new Date(t0 + 4 * 60_000).toISOString() }]);
  time.ms = t0 + 50 * 60_000;
  await settle(a);
  expect(h.reruns).toEqual(["job 901"]);
  // GitHub doesn't list the new run yet.
  time.ms += 60_000;
  await settle(a);
  expect(h.pulls.get(follower)!.state).toBe("open");
  h.runs.set(head, [jobRun(92, "mac 1/3", "success", 900, 902)]);
  await settle(a);
  for (const id of behind) expect((await change(a, id)).state).toBe("merged");
  expect(h.merges).toEqual([expect.stringContaining(`#${follower} at `)]);
});

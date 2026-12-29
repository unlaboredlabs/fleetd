import { expect } from "bun:test";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { BATCH_SKIP_WORKFLOW, at, batchPr, calls, change, db, hubOf, jobRun, linux, moves, one, ownTest, pr, priority, readyTogether, reviewed, run, settle, sha, squashes, timed, two } from "./merge_kit.ts";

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

ownTest("a PR alone whose rebase changed its patch lands with the batch behind it only once its re-review is clean", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  // Behind its base, and its rebase changes its patch: in CI at the new head, its re-review riding along.
  pr(a, 84, { mergeable_state: "behind" });
  h.patchMoves.add(84);
  h.runs.set(sha("a", 84), [run("check", "success")]);
  const lead = await reviewed(a, 84);
  await settle(a);
  expect(await change(a, lead)).toMatchObject({ state: "ci", headSha: sha("b", 84) });
  // Ready PRs behind it go in a batch built on its head.
  const behind = await readyTogether(a, [85, 86]);
  await settle(a);
  const follower = batchPr(h);
  expect(h.batch).toEqual([85, 86]);
  time.ms += 5 * 60_000;
  h.runs.set(sha("b", 84), [run("check", "success")]);
  h.runs.set(h.pulls.get(follower)!.head.sha, [run("check", "success")]);
  await settle(a);
  // Both green, but its re-review hasn't spoken: nothing lands.
  expect(h.merges.filter((m) => m.startsWith(`#${follower}`) || m.startsWith("#84"))).toEqual([]);
  expect((await change(a, lead)).state).toBe("ci");
  // Its re-review is clean: the batch behind lands both, one squash.
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${lead} order by task_id desc`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  await settle(a);
  expect(h.merges.filter((m) => m.startsWith(`#${follower}`))).toHaveLength(1);
  for (const id of [lead, ...behind]) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", follower) });
});

const reviewersAt = async (teamId: string, id: string, head: string) =>
  (await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${id} and head_sha = ${head} and role = 'reviewer' order by substr(task_id, 2)::int`).map((r) => r.task_id);
/** PRs in line together, the last one pushed to with a new patch since its approval: its re-review is at work. */
async function readyWithRereview(teamId: string, numbers: number[]): Promise<{ ids: string[]; id: string; reviewer: string }> {
  const h = hubOf(teamId);
  const ids = await readyTogether(teamId, numbers);
  const n = numbers.at(-1)!;
  const id = ids.at(-1)!;
  const label = (labels: { name: string }[]) => numbers.forEach((x) => h.pulls.set(x, { ...h.pulls.get(x)!, labels }));
  label([{ name: "hold" }]);
  const head = sha("d", n);
  h.heads.set(head, n + 2000);
  h.runs.set(head, [run("check", "success")]);
  h.pulls.set(n, { ...h.pulls.get(n)!, head: { ...h.pulls.get(n)!.head, sha: head } });
  await settle(teamId);
  expect(await change(teamId, id)).toMatchObject({ state: "reviewing", headSha: head });
  label([]);
  return { ids, id, reviewer: (await reviewersAt(teamId, id, head))[0]! };
}

for (const [state, place] of [["cancelled", "the batch in CI"], ["failed", "the batch in CI"], ["done", "the batch behind it"]] as const) {
  ownTest(`a reviewer ${state} without a verdict while its PR is in ${place}: the lead is asked while CI runs, and its answer counts`, async ({ a }) => {
    const h = hubOf(a);
    squashes(a);
    const behind = place === "the batch behind it";
    if (behind) {
      await readyTogether(a, [70, 71]);
      await settle(a);
    }
    const { ids, id, reviewer } = await readyWithRereview(a, [72, 73]);
    // Only an urgent PR goes in a batch behind another with its re-review at work.
    if (behind) for (const n of [72, 73]) await priority(a, n);
    await settle(a);
    const batch = batchPr(h);
    for (const x of ids) expect((await change(a, x)).state).toBe("ci");
    // Its reviewer is in line for a computer: nothing to ask.
    const asked = async () => (await db.admin<{ state: string }[]>`select state from train_waits where team_id = ${a} and change_id = ${id} and kind = 'review_decision'`).map((r) => r.state);
    expect(await asked()).toEqual([]);
    await db.admin`update tasks set state = ${state}, data = data || ${{ state }}::jsonb where team_id = ${a} and n = ${Number(reviewer.slice(1))}`;
    await settle(a);
    expect(await asked()).toEqual([expect.stringContaining(`Review ${state} without a verdict`)]);
    const lead: LeadCaller = { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "lead" } };
    const { prs } = (await calls.review_read!(one.service, a, lead, { pr: "73" })) as { prs: { decision?: { kind: string; request: string; why: string } }[] };
    expect(prs[0]!.decision).toMatchObject({ kind: "failure", why: expect.stringContaining(`Review ${state} without a verdict`) });
    // The lead asks for another: it starts while CI runs, and the batch goes on.
    await calls.review_plan!(two.service, a, lead, { repo: "acme/web", number: 73, headSha: sha("d", 73), action: "retry", request: prs[0]!.decision!.request });
    await settle(a);
    const again = (await reviewersAt(a, id, sha("d", 73))).at(-1)!;
    expect(again).not.toBe(reviewer);
    expect(h.pulls.get(batch)!.state).toBe("open");
    for (const x of ids) expect((await change(a, x)).state).toBe("ci");
    // Its clean verdict and green CI land the batch.
    await calls.review_verdict!(two.service, a, { ...lead, agent: { kind: "task", taskId: again } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
    for (const p of h.pulls.values()) if (p.number >= 100) h.runs.set(p.head.sha, [run("check", "success")]);
    for (let i = 0; i < 3; i++) await settle(a);
    for (const x of ids) expect((await change(a, x)).state).toBe("merged");
  });
}

import { expect } from "bun:test";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { setup, at, batchPr, calls, change, db, hubOf, one, ownTest, pr, priority, readyTogether, reviewed, run, settle, sha, squashes, two } from "./merge_kit.ts";

setup();

ownTest("a PR alone whose rebase changed its patch lands with the batch behind it only once its re-review is clean", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  // Behind its base once reviewed, and its rebase changes its patch: in CI at the new head, its re-review riding along.
  pr(a, 84);
  h.patchMoves.add(84);
  h.runs.set(sha("a", 84), [run("check", "success")]);
  const lead = await reviewed(a, 84);
  h.pulls.get(84)!.mergeable_state = "behind";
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

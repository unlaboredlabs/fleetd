import { expect } from "bun:test";
import { HELD } from "fleetd/hub/train/notes";
import { DRAFT } from "fleetd/hub/train/states";
import { leadCalls as orderCalls } from "../../src/orders/lead_calls.ts";
import { SOURCES } from "../../src/orders/sources.ts";
import { enqueue } from "../../src/train/changes.ts";
import { listRounds } from "../../src/train/council_store.ts";
import { runOf } from "../../src/train/plan.ts";
import { GithubUnavailable, type TrainGithub } from "../../src/train/host.ts";
import { drain } from "./standin.ts";
import { setup, NOW, at, batchPr, calls, change, db, deploysOnly, deps, diffOf, draft, github, hold, hubOf, iso, messages, moves, one, ownTest, pr, pushed, readyTogether, reviewed, run, settle, sha, squashes, two } from "./merge_kit.ts";

setup();

/** PR `n` on the writer's branch `fleetd/w-<n>`, based on `base`: a stacked PR when that is another PR's branch. */
function stacked(teamId: string, n: number, base: string): void {
  pr(teamId, n, { head: { ref: `fleetd/w-${n}`, sha: sha("a", n), repo: { full_name: "acme/web" } }, base: { ref: base } });
}

ownTest("a green stacked PR waits for its open parent to land, then is pointed at main and merges there", async ({ a, time }) => {
  const h = hubOf(a);
  stacked(a, 18, "main");
  stacked(a, 21, "fleetd/w-18");
  const id = await reviewed(a, 21);
  h.runs.set(sha("a", 21), [run("check", "success")]);
  await settle(a);
  expect(h.mergedInto).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: "held: its base is fleetd/w-18; waiting for the PR to target main" });
  h.pulls.get(21)!.mergeable_state = "dirty";
  time.ms += 2 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("ready");
  h.pulls.get(21)!.mergeable_state = "clean";
  h.pulls.set(18, { ...h.pulls.get(18)!, state: "closed", merged: true, merged_at: iso(NOW) });
  await settle(a);
  expect(h.retargets).toEqual(["#21 main"]);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("b", 21) });
  h.runs.set(sha("b", 21), [run("check", "success")]);
  await settle(a);
  expect(h.mergedInto).toEqual(["#21 into main"]);
});

ownTest("a manual retarget at the same head with a no-op push during review reviews the new patch and keeps a blocker on newly included code", async ({ a }) => {
  const hub = hubOf(a);
  stacked(a, 18, "main");
  stacked(a, 21, "fleetd/w-18");
  hub.diffOnMain = diffOf(84);
  const id = await reviewed(a, 21);
  const initial = await change(a, id);
  expect(initial.state).toBe("ready");
  hub.pulls.get(21)!.base.ref = "main";
  hub.runs.set(initial.headSha, [run("check", "success")]);
  await settle(a);
  expect(hub.mergedInto).toEqual([]);
  const current = await change(a, id);
  expect(current.headSha).toBe(initial.headSha);
  expect(current.patchId).not.toBe(initial.patchId);
  pushed(a, 21);
  hub.runs.set(sha("b", 21), [run("check", "success")]);
  await settle(a);
  expect((await change(a, id)).headSha).toBe(sha("b", 21));
  expect(await reviewers(a, id)).toBe(3);
  const [review] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${id} and patch_id = ${current.patchId!} and role = 'reviewer'`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: review!.task_id } }, {
    summary: "The retarget includes the parent's broken total.",
    findings: [{ severity: "blocking", claim: "Wrong total.", path: "f84.ts", line: 1, repro: { command: "bun test", output: "expected 1, got 2" } }],
  });
  await settle(a);
  const rounds = await two.service.db.transaction(a, (tx) => listRounds(tx, id));
  expect(rounds.at(-1)?.findings).toMatchObject([{ bucket: "must", claim: "Wrong total." }]);
  expect((await change(a, id)).state).toBe("reviewing");
  expect(hub.mergedInto).toEqual([]);
});

ownTest("a manual retarget with a byte-identical patch needs full review after a delta review", async ({ a }) => {
  const hub = hubOf(a);
  stacked(a, 21, "release");
  const id = await reviewed(a, 21);
  pushed(a, 21);
  hub.heads.set(sha("b", 21), 1021);
  await settle(a);
  const plan = () => two.service.db.transaction(a, (tx) => runOf(tx, id));
  const delta = (await plan())!;
  expect(delta.previous).toBe(sha("a", 21));
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: delta.slots[0]!.taskId! } }, {
    summary: "Checked the delta and the tests since the first round.", findings: [],
  });
  expect((await change(a, id)).state).toBe("ready");
  hub.pulls.get(21)!.base.ref = "main";
  hub.runs.set(delta.headSha, [run("check", "success")]);
  await settle(a);
  const full = (await plan())!;
  expect(full.patchId).toBe(delta.patchId);
  expect(full.previous).toBeUndefined();
  expect(await reviewers(a, id)).toBe(3);
  expect(hub.mergedInto).toEqual([]);
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: full.slots[0]!.taskId! } }, {
    summary: "Checked the complete diff against the new base and its tests.", findings: [],
  });
  await settle(a);
  expect(hub.mergedInto).toEqual(["#21 into main"]);
});

ownTest("a PR retargeted while posting green status waits instead of merging into the new base", async ({ a }) => {
  const hub = hubOf(a);
  pr(a, 21);
  const id = await reviewed(a, 21);
  hub.onSuccess = () => {
    hub.pulls.get(21)!.base.ref = "release";
  };
  hub.runs.set(sha("a", 21), [run("check", "success")]);
  await settle(a);
  expect(hub.mergedInto).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: "held: its base is release; waiting for the PR to target main" });
});

ownTest("a stacked PR whose base's PR was closed without merging is held, and merges nowhere", async ({ a }) => {
  const h = hubOf(a);
  stacked(a, 18, "main");
  stacked(a, 21, "fleetd/w-18");
  h.pulls.set(18, { ...h.pulls.get(18)!, state: "closed" });
  const id = await reviewed(a, 21);
  h.runs.set(sha("a", 21), [run("check", "success")]);
  await settle(a);
  await settle(a);
  expect(h.merges).toEqual([]);
  expect(h.retargets).toEqual([]);
  expect((await change(a, id)).lastError).toBe("held: its base fleetd/w-18 is the branch of #18, closed without merging; point the PR at the branch it should land on, or close it");
});
/** The review tasks the gate started for a Change. */
const reviewers = async (teamId: string, changeId: string) => (await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${changeId}`).length;

ownTest("close never counts an unread or merged queued PR as closed without merging", async ({ a }) => {
  const { author, projectRef, workstreamId } = at[a]!;
  pr(a, 7, { draft: true });
  const x = await enqueue(deps, one.service, a, projectRef, { prUrl: "https://github.com/acme/web/pull/7", taskId: author });
  const close = (pull: TrainGithub["pull"]) => orderCalls(SOURCES, { pull }).close!(two.service, a,
    { projectRef, by: "lead:m1/p1", agent: { kind: "lead" } }, { workstreamId, why: "done" });
  await expect(close(async () => { throw new GithubUnavailable("502"); })).rejects.toThrow("#7 queued");
  pr(a, 7, { state: "closed", merged: true });
  await expect(close(github.pull)).rejects.toThrow("#7 queued");
  expect(await change(a, x.changeId)).toMatchObject({ state: "queued", lastError: DRAFT });
});

// A PR enqueued as a draft, pushed to and marked ready with green CI must not stay stuck as "draft, waiting to be
// marked ready" at its first head.
ownTest("a queued draft follows its pushes, and moves on by itself once it is marked ready", async ({ a, time }) => {
  pr(a, 30, { draft: true });
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/30", taskId: at[a]!.author });
  expect(x).toMatchObject({ state: "queued", lastError: DRAFT, headSha: sha("a", 30) });
  await settle(a);
  expect(await reviewers(a, x.changeId)).toBe(0);
  pushed(a, 30);
  time.ms += 2 * 60_000;
  await settle(a);
  expect(await change(a, x.changeId)).toMatchObject({ state: "queued", lastError: DRAFT, headSha: sha("b", 30) });
  expect(await reviewers(a, x.changeId)).toBe(0);
  // Marked ready on GitHub, with no enqueue again: the step's next look at its line takes it to review.
  hubOf(a).pulls.set(30, { ...hubOf(a).pulls.get(30)!, draft: false });
  time.ms += 2 * 60_000;
  await settle(a);
  const moved = await change(a, x.changeId);
  expect(moved).toMatchObject({ state: "reviewing", headSha: sha("b", 30) });
  expect(moved.lastError).not.toBe(DRAFT);
  expect(await reviewers(a, x.changeId)).toBe(1);
});

ownTest("a batch whose member was turned back into a draft during its CI never lands: the others form again without it", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [36, 37, 38]);
  await settle(a);
  const first = batchPr(h);
  expect(h.batch).toEqual([36, 37, 38]);
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  draft(a, 37);
  h.runs.set(h.pulls.get(first)!.head.sha, [run("check", "success")]);
  await settle(a);
  expect(h.merges.some((m) => m.startsWith(`#${first} `))).toBe(false);
  expect(await change(a, ids[1]!)).toMatchObject({ state: "queued", lastError: DRAFT });
  const second = batchPr(h);
  expect(second).not.toBe(first);
  expect(h.batch).toEqual([36, 38]);
  h.runs.set(h.pulls.get(second)!.head.sha, [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  for (const id of [ids[0]!, ids[2]!]) expect((await change(a, id)).state).toBe("merged");
  expect(await change(a, ids[1]!)).toMatchObject({ state: "queued", lastError: DRAFT });
  expect(h.merges.some((m) => m.startsWith("#37 "))).toBe(false);
});

ownTest("a PR waiting in line that no CI runs on is never told that no check started on it; one its workflows run on is", async ({ a, b, time }) => {
  await deploysOnly(a);
  for (const t of [a, b]) {
    pr(t, 9, { labels: [{ name: "hold" }] });
    await reviewed(t, 9);
    await settle(t);
  }
  const before = messages.length;
  for (let i = 0; i < 2; i++) {
    time.ms += 16 * 60_000;
    await settle(a, b);
  }
  const told = messages.slice(before).filter((m) => m.text.includes("no check started on its head"));
  expect(told.map((m) => m.taskId)).toEqual([at[b]!.author]);
  expect(told[0]!.text).toContain("No earlier check is known on this repo.");
  const woken = await db.admin<{ team_id: string }[]>`select team_id from lead_triggers where team_id in (${a}, ${b}) and trigger ->> 'text' like '%no check started on its head%'`;
  expect(woken.map((w) => w.team_id)).toEqual([b]);
});

ownTest("`hold` put on the train's current PR frees its place in one step, and the next PR goes", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 2);
  pr(a, 8);
  const current = await reviewed(a, 2);
  const next = await reviewed(a, 8);
  await settle(a);
  expect((await change(a, current)).state).toBe("ci");
  expect((await change(a, next)).state).toBe("ready");
  hold(a, 2);
  // One step: its CI reported nothing, and it is back in line, held.
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.step' and team_id = ${a}`;
  await drain([one]);
  expect(await change(a, current)).toMatchObject({ state: "ready", lastError: HELD });
  await settle(a);
  expect((await change(a, next)).state).toBe("ci");
  h.runs.set(sha("a", 8), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, next)).state).toBe("merged");
  expect(await change(a, current)).toMatchObject({ state: "ready", lastError: HELD });
  expect(h.merges).toEqual([`#8 at ${sha("a", 8)}`]);
});

ownTest("`hold` on a batch's PR counts whatever the repo's list of that label shows: GitHub gives it 100 issues at a time", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [32, 33]);
  await settle(a);
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  hold(a, 33);
  const listed = github.labelledPulls;
  github.labelledPulls = async () => [];
  try {
    await settle(a);
  } finally {
    github.labelledPulls = listed;
  }
  expect((await change(a, ids[1]!)).state).toBe("ready");
  expect(h.pulls.get(batchPr(h))!.state).toBe("closed");
});

ownTest("`hold` put on a batch's PR while its CI runs: the others form again without it at once, and so do those of a batch built on it", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ahead = await readyTogether(a, [32, 33, 34]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [35, 36, 37]);
  await settle(a);
  const follower = batchPr(h);
  expect(follower).not.toBe(lead);
  for (const id of [...ahead, ...behind]) expect((await change(a, id)).state).toBe("ci");
  // On a PR of the second batch: the first keeps its CI.
  hold(a, 36);
  await settle(a);
  expect(await change(a, behind[1]!)).toMatchObject({ state: "ready", lastError: expect.stringContaining("held") });
  expect(h.pulls.get(lead)!.state).toBe("open");
  expect(h.pulls.get(follower)!.state).toBe("closed");
  for (const id of ahead) expect((await change(a, id)).state).toBe("ci");
  expect((await moves(a, behind[0]!)).some((m) => m.includes(`#36 got the \`hold\` label while batch #${follower} was in CI; it forms again without it`))).toBe(true);
  // On one of the first: no CI reported, and the others are in a batch of their own.
  hold(a, 33);
  await settle(a);
  expect(await change(a, ahead[1]!)).toMatchObject({ state: "ready", lastError: expect.stringContaining("held") });
  expect(h.pulls.get(lead)!.state).toBe("closed");
  for (const id of [ahead[0]!, ahead[2]!]) expect((await change(a, id)).state).toBe("ci");
  expect(h.merges).toEqual([]);
  for (let i = 0; i < 4; i++) {
    for (const [n, p] of h.pulls) if (n >= 100 && p.state === "open") h.runs.set(p.head.sha, [run("check", "success")]);
    await settle(a);
  }
  for (const id of [ahead[0]!, ahead[2]!, behind[0]!, behind[2]!]) expect((await change(a, id)).state).toBe("merged");
  for (const id of [ahead[1]!, behind[1]!]) expect((await change(a, id)).state).toBe("ready");
});

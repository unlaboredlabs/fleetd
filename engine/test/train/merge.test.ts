import { expect } from "bun:test";
import { BASE_MOVED } from "fleetd/hub/train/notes";
import { tasks } from "../../src/tasks/tasks.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { enqueue } from "../../src/train/changes.ts";
import { until } from "../link/fixtures.ts";
import { setup, NOW, at, calls, change, clock, db, deps, hubOf, iso, messages, moves, one, ownTest, pr, reviewed, run, settle, sha, two, writersMerged } from "./merge_kit.ts";

setup();

ownTest("a PR enqueued through one instance is reviewed and merged once, pinned to the head its CI passed on", async ({ a }) => {
  pr(a, 1);
  const id = await reviewed(a, 1);
  expect((await change(a, id)).state).toBe("ready");
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 1), [run("check", null)]);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 1), [run("check", "success"), run("fleetd/train", "failure")]);
  await settle(a);
  await settle(a);
  const merged = await change(a, id);
  expect(merged).toMatchObject({ state: "merged", mergedSha: sha("c", 1), headSha: sha("a", 1) });
  expect(hubOf(a).merges).toEqual([`#1 at ${sha("a", 1)}`]);
  expect(hubOf(a).statuses).toEqual([`success ${sha("a", 1)}`]);
  const events = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'pr.merged'`;
  expect(events.map((e) => e.summary)).toEqual([`${id} merged: acme/web#1 as ${sha("c", 1).slice(0, 12)}`]);
  // The tasks area hears of it once, for the writer's worktree.
  expect(writersMerged.filter((w) => w.startsWith(`${a} `))).toEqual([`${a} ${at[a]!.author}`]);
  // The project's lead hears of it, as the hub's train wakes it.
  const woken = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(woken.some((w) => w.text.includes("merged as") && w.text.includes("https://github.com/acme/web/pull/1"))).toBe(true);
  // Nothing is left for the repo's train to do: it looks again a minute later, idle, and reads live to the status area.
  const [next] = await db.admin<{ due: boolean }[]>`select due_at > now() + interval '30 seconds' as due from jobs where team_id = ${a} and kind = 'train.step'`;
  expect(next?.due).toBe(true);
  const [source] = await db.admin<{ as_of_ms: string | null }[]>`select as_of_ms from status_sources where team_id = ${a} and source = 'train:acme/web'`;
  expect(Number(source?.as_of_ms)).toBe(NOW);
  // The idle repo's step still reads GitHub for it, so the repo's GitHub source is kept live while it answers.
  const reached = hubOf(a).reached;
  await settle(a);
  expect(hubOf(a).reached).toBeGreaterThan(reached);
});

ownTest("red CI and conflicts after takeover go only to each PR's new writer", async ({ a }) => {
  pr(a, 3);
  pr(a, 4, { mergeable_state: "dirty" });
  await reviewed(a, 3);
  await reviewed(a, 4);
  const { projectRef, workstreamId, author } = at[a]!;
  const take = (number: number) => tasks(one.service.db, clock).create(a, {
    projectRef, workstreamId, title: "Take over", kind: "write", prompt: "Continue.", notDuplicateOf: [author], pr: `https://github.com/acme/web/pull/${number}`,
  });
  const red = await take(3);
  const dirty = await take(4);
  const before = messages.length;
  await settle(a);
  hubOf(a).runs.set(sha("a", 3), [run("test", "failure")]);
  await settle(a);
  const recipients = (part: string) => messages.slice(before).filter(({ text }) => text.includes(part)).map(({ taskId }) => taskId);
  expect(recipients("its CI is red at")).toEqual([red.taskId]);
  expect(recipients("it conflicts with its base")).toEqual([dirty.taskId]);
});

/** The agent's finished `git push` to `branch`, as its thread brings it to the instance that follows it. */
async function pushes(teamId: string, taskId: string, branch: string): Promise<void> {
  const threadRef = { machineId: "m1", threadId: `thread-${taskId}` };
  await db.admin`update tasks set thread_id = ${threadRef.threadId}, data = data || ${{ threadRef }}::jsonb where team_id = ${teamId} and n = ${Number(taskId.slice(1))}`;
  const said = iso(clock.now());
  executors(one.service).pushes(teamId, threadRef, [{ id: `push-${branch}`, runId: "r1", title: "git push", startedAt: said, updatedAt: said, status: "completed", kind: { type: "command", command: "git push", exitCode: 0, output: `To https://github.com/acme/web.git\n   aaaa111..bbbb222  HEAD -> ${branch}\n` } }]);
  await until(async () => (await db.admin`select 1 from train_waits where team_id = ${teamId} and kind = 'pushed' and state = ${branch} and head = ${taskId}`).length > 0, "the push");
}

ownTest("red CI and conflicts go once to the agent that took the PR over by pushing to its branch, though nobody named it", async ({ a }) => {
  pr(a, 3);
  pr(a, 4, { mergeable_state: "dirty" });
  pr(a, 5);
  for (const n of [3, 4, 5]) await reviewed(a, n);
  const { projectRef, workstreamId, author } = at[a]!;
  const taker = await tasks(one.service.db, clock).create(a, { projectRef, workstreamId, title: "Take over", kind: "write", prompt: "Continue #3 and #4 on their branches.", notDuplicateOf: [author] });
  await pushes(a, taker.taskId, "b3");
  await pushes(a, taker.taskId, "b4");
  const before = messages.length;
  await settle(a);
  for (const n of [3, 5]) hubOf(a).runs.set(sha("a", n), [run("test", "failure")]);
  await settle(a);
  await settle(a);
  const told = (n: number, part: string) => messages.slice(before).filter(({ text }) => text.includes(`/pull/${n}`) && text.includes(part)).map(({ taskId }) => taskId);
  expect(told(3, "its CI is red at")).toEqual([taker.taskId]);
  expect(told(4, "it conflicts with its base")).toEqual([taker.taskId]);
  // The PR it didn't push to stays its own writer's, who hears of nothing else.
  expect(told(5, "its CI is red at")).toEqual([author]);
  expect(messages.slice(before).filter((m) => m.taskId === author)).toHaveLength(1);
});

ownTest("another team's train is its own: the same repo and PR number merge there, once", async ({ a, b }) => {
  // Team a's #1 waits in CI while b's merges.
  pr(a, 1);
  pr(b, 1);
  const waits = await reviewed(a, 1);
  const id = await reviewed(b, 1);
  await settle(a, b);
  hubOf(b).runs.set(sha("a", 1), [run("check", "success")]);
  await settle(a, b);
  expect(await change(b, id)).toMatchObject({ changeId: "X1", state: "merged" });
  expect(hubOf(b).merges).toEqual([`#1 at ${sha("a", 1)}`]);
  expect(await change(a, waits)).toMatchObject({ changeId: "X1", state: "ci" });
  expect(hubOf(a).merges).toEqual([]);
});

ownTest("a ready PR whose update GitHub never answers, or refuses, waits saying so, then goes back to its author: never left ready", async ({ a, time }) => {
  const h = hubOf(a);
  pr(a, 31, { mergeable_state: "behind" });
  pr(a, 32, { mergeable_state: "behind" });
  h.noAnswer.add(31);
  h.updateRefusals.set(32, "Pull request branch could not be updated");
  const silent = await reviewed(a, 31);
  const refused = await reviewed(a, 32);
  await settle(a);
  // Asked again each step meanwhile, saying why it waits; the PR behind it in line waits for it.
  expect(await change(a, silent)).toMatchObject({ state: "ready", lastError: "waiting for GitHub to bring it up to date with its base: GitHub hasn't said whether it merges into its base" });
  expect(await change(a, refused)).toMatchObject({ state: "ready", lastError: expect.stringContaining("X1 goes first") });
  time.ms += 10 * 60_000;
  await settle(a);
  expect((await change(a, silent)).state).toBe("ready");
  // Past the limit it goes back, and the line goes on: the next PR is taken, and GitHub's refusal is said.
  time.ms += 6 * 60_000;
  await settle(a);
  expect(await change(a, silent)).toMatchObject({ state: "needs_rebase", lastError: "GitHub didn't bring it up to date with main: GitHub hasn't said whether it merges into its base" });
  expect(await change(a, refused)).toMatchObject({ state: "ready", lastError: "waiting for GitHub to bring it up to date with its base: Pull request branch could not be updated" });
  time.ms += 16 * 60_000;
  await settle(a);
  expect(await change(a, refused)).toMatchObject({ state: "needs_rebase", lastError: "GitHub didn't bring it up to date with main: Pull request branch could not be updated" });
  const told = messages.filter((m) => m.taskId === at[a]!.author).map((m) => m.text);
  expect(told.filter((t) => t.includes("the merge train could not bring it up to date with main for 16 minutes"))).toHaveLength(2);
  expect(h.merges).toEqual([]);
});

ownTest("main moves outside the train while a PR's CI runs, on a base with no up-to-date rule: it is rebased and tested again on the new main, and only that head merges, no failed try", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 7);
  const id = await reviewed(a, 7);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("a", 7) });
  // A person merges on GitHub while its CI runs: main moves, and GitHub, with no up-to-date rule, would still take the
  // old head and squash it onto the new main, a tree no CI ran on.
  h.stale.add(7);
  h.runs.set(sha("a", 7), [run("check", "success")]);
  await settle(a);
  // Back in line before any merge, then rebased onto the new main and in CI there.
  expect(h.merges).toEqual([]);
  expect(await moves(a, id)).toContain(`merging→ready ${BASE_MOVED}main`);
  expect(h.updates).toEqual(["#7 rebase"]);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("b", 7) });
  h.runs.set(sha("b", 7), [run("check", "success")]);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged", headSha: sha("b", 7) });
  expect(h.merges).toEqual([`#7 at ${sha("b", 7)}`]);
  // No failed try: nothing to its author or the lead about it.
  expect((await moves(a, id)).some((m) => m.includes("ci_failed"))).toBe(false);
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(told.filter((t) => t.text.includes("not merged"))).toEqual([]);
});

// A person's merge in the train's own window, after it checked the base and before GitHub merged, has
// GitHub squash onto the moved base: a tree no CI ran on. The train reads the merged commit right after its merge, finds
// its parent isn't the base it checked, and watches it as untested (./watch.test.ts: a check red there is the merge's).

/** The watches of the team's merged commits: sha and whether each is untested. */
const watched = async (teamId: string) =>
  (await db.admin<{ sha: string; untested: string }[]>`select sha, untested from train_watches where team_id = ${teamId} order by since_ms, sha`).map((w) => [w.sha, w.untested === "1"]);

/** PR `n` reviewed, green on its head, and merged by the train alone. */
async function mergedAlone(teamId: string, n: number): Promise<string> {
  pr(teamId, n);
  const id = await reviewed(teamId, n);
  hubOf(teamId).runs.set(sha("a", n), [run("check", "success")]);
  await settle(teamId);
  await settle(teamId);
  expect(await change(teamId, id)).toMatchObject({ state: "merged", mergedSha: sha("c", n) });
  return id;
}

ownTest("a person's merge between the train's base check and a PR's merge: the merged tree is watched as untested, and so is one GitHub won't say", async ({ a }) => {
  const h = hubOf(a);
  // GitHub squashes it onto the person's merge: its parent isn't the main the train checked, its tree not the head's.
  h.onMerge = (n) => {
    h.onMerge = undefined;
    h.commits.set(sha("c", n), { tree: "9".repeat(40), parents: ["8".repeat(40)] });
  };
  await mergedAlone(a, 7);
  expect(h.commitsRead).toEqual([sha("c", 7), sha("a", 7)]);
  expect(await watched(a)).toEqual([[sha("c", 7), true]]);
  // The merged commit not read: watched as the merge's all the same.
  h.commitsUnread = true;
  await mergedAlone(a, 8);
  expect(await watched(a)).toEqual([
    [sha("c", 7), true],
    [sha("c", 8), true],
  ]);
});

ownTest("a merge GitHub refuses goes back to its place in line, and is given up after three refusals in a row; the next one merges", async ({ a }) => {
  pr(a, 5);
  pr(a, 6);
  const h = hubOf(a);
  h.refuse.set(5, "Base branch was modified. Review and try the merge again.");
  const refused = await reviewed(a, 5);
  const next = await reviewed(a, 6);
  h.runs.set(sha("a", 5), [run("check", "success")]);
  h.runs.set(sha("a", 6), [run("check", "success")]);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  const tried = h.tried;
  for (let i = 0; i < 10 && (await change(a, refused)).state !== "ci_failed"; i++) await settle(a);
  const why = "GitHub refused the merge (HTTP 405): Base branch was modified. Review and try the merge again.";
  expect(await change(a, refused)).toMatchObject({ state: "ci_failed", lastError: `${why}; gave up after 3 tries` });
  const again = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/5" });
  expect(again.state).toBe("ci_failed");
  expect(h.tried - tried).toBeGreaterThanOrEqual(3);
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(told.filter((t) => t.text.includes(`not merged: ${why}; the train gave up after 3 tries`))).toHaveLength(1);
  await settle(a);
  expect((await change(a, next)).state).toBe("merged");
  expect(h.merges.filter((m) => m.startsWith("#5"))).toEqual([]);
});

ownTest("a push while CI runs sends the new head back to review; a PR a person merged on GitHub counts as merged", async ({ a }) => {
  pr(a, 7);
  const pushed = await reviewed(a, 7);
  await settle(a);
  expect((await change(a, pushed)).state).toBe("ci");
  const h = hubOf(a);
  h.heads.set(sha("d", 7), 7);
  h.pulls.set(7, { ...h.pulls.get(7)!, head: { ...h.pulls.get(7)!.head, sha: sha("d", 7) } });
  h.runs.set(sha("a", 7), [run("check", "success")]);
  await settle(a);
  // Admitted again at the new head: the same patch keeps its clean review, so it goes back to CI on that head.
  expect(await change(a, pushed)).toMatchObject({ headSha: sha("d", 7), state: "ci" });
  expect(h.merges.filter((m) => m.startsWith("#7"))).toEqual([]);
  h.runs.set(sha("d", 7), [run("check", "success")]);
  await settle(a);
  expect(h.merges.filter((m) => m.startsWith("#7"))).toEqual([`#7 at ${sha("d", 7)}`]);
  pr(a, 8);
  const outside = await reviewed(a, 8);
  // A person merges it on GitHub: it counts as merged, as the train's own merge does (the hub's `mergedOnGitHub`).
  h.pulls.set(8, { ...h.pulls.get(8)!, state: "closed", merged: true, merge_commit_sha: sha("e", 8) });
  await settle(a);
  expect(await change(a, outside)).toMatchObject({ state: "merged", mergedSha: sha("e", 8), byHand: true });
  expect((await change(a, outside)).lastError).toBeUndefined();
  expect(h.merges.filter((m) => m.startsWith("#8"))).toEqual([]);
});

ownTest("a PR waiting on another (`after`) says on which; a failed upstream tells the lead once; once it merges, the PR goes", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 19);
  pr(a, 20);
  h.runs.set(sha("a", 19), [run("check", null)]);
  h.runs.set(sha("a", 20), [run("check", "success")]);
  const upstream = await reviewed(a, 19);
  // #20 waits on #19, which is in CI and red.
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/20", taskId: at[a]!.author, after: ["https://github.com/acme/web/pull/19"] });
  await settle(a);
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${x.changeId}`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  h.runs.set(sha("a", 19), [run("check", "failure")]);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await settle(a);
  await settle(a);
  expect((await change(a, upstream)).state).toBe("ci_failed");
  expect(await change(a, x.changeId)).toMatchObject({ state: "ready", lastError: "held: waiting on acme/web#19: its CI failed" });
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  const words = "held, waiting on acme/web#19: its CI failed. It merges only after that PR does: get it fixed and back on the train, or close this one.";
  expect(told.filter((t) => t.text.includes(words))).toHaveLength(1);
  // The upstream is fixed and merges: the PR waiting on it goes, its note gone.
  await db.admin`update changes set state = 'merged', data = data || ${{ state: "merged" }}::jsonb where team_id = ${a} and n = ${Number(upstream.slice(1))}`;
  await settle(a);
  await settle(a);
  const gone = await change(a, x.changeId);
  expect(gone.state).toBe("merged");
  expect(gone.lastError).toBeUndefined();
});

ownTest("a check the base requires holds the merge until it reports green", async ({ a }) => {
  hubOf(a).required = ["lint"];
  pr(a, 11);
  const id = await reviewed(a, 11);
  await settle(a);
  hubOf(a).runs.set(sha("a", 11), [run("check", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 11), [run("check", "success"), run("lint", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

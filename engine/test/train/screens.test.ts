// The check on screens on the service's train, on two instances (src/train/screens.ts): a PR whose order has user steps
// and touches what its repo's `.fleetd/screen-check.json` covers gets a checker beside its review, a line at the top of
// its PR, and a clean review waits for it. A step that fails twice sends the PR back to its writer, with the clip's link
// on the PR; a checker that ends without a verdict twice shows "couldn't run it" and holds nothing; a PR that touches
// nothing covered, or whose bot doesn't check on screens, isn't checked. The checker's verdicts stay out of the PR's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change, PrRow, Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { CHECKER_PROMPT } from "fleetd/hub/reviews/screens_rules";
import { BACK_IDLE_MS } from "fleetd/hub/train/notes";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { lock } from "../../src/train/locks.ts";
import { lookAt } from "../../src/train/reviews.ts";
import { screenBlocker } from "../../src/train/screens.ts";
import { shipping, STRANDED } from "../../src/train/stranded.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, planned, drain, TRAIN_TEST_MS, waiting } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
/** The instances' clock: still, until a test moves it on. */
let nowMs = NOW;
const clock = { now: () => nowMs };
const sha = (n: number) => n.toString(16).padStart(40, "a");
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;
const CONFIG = JSON.stringify({ paths: ["app/**", "!app/**/*.test.ts"], start: "pnpm start", startFresh: "pnpm fresh", build: "pnpm build" });

/** Each PR's description, by team and number, as the stand-in GitHub keeps it. */
const bodies = new Map<string, string>();
/** The files each PR touches, by number. */
const touched = new Map<number, string[]>([
  [1, ["app/settings.ts"]],
  [9, ["app/settings.ts"]],
  [6, ["docs/guide.md"]],
]);
/** What happens while a PR is read from GitHub, by number. */
const meanwhile = new Map<number, () => Promise<void>>();
const github: TrainGithub = {
  ...waiting,
  pull: async (_s, t, repo, n): Promise<Pull> => {
    await meanwhile.get(n)?.();
    return { number: n, state: "open", merged: false, draft: false, title: `PR ${n}`, head: { ref: `b${n}`, sha: sha(n), repo: { full_name: repo } }, base: { ref: "main" }, body: bodies.get(`${t}#${n}`) ?? "What it does." };
  },
  diff: async (_s, _t, _repo, _base, head) => diffOf(Number.parseInt(head.replace(/^a+/, ""), 16)),
  people: async (_s, _t, _repo, numbers) => ({ repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { author: { login: "writer" }, reviews: { nodes: [] }, reviewThreads: { nodes: [] } }])) }),
  file: async (_s, _t, _repo, path) => path === ".fleetd/screen-check.json" ? { text: CONFIG } : undefined,
  pullFiles: async (_s, _t, _repo, n) => (touched.get(n) ?? []).map((path) => ({ path, status: "modified" })),
  editBody: async (_s, t, _repo, n, body) => void bodies.set(`${t}#${n}`, body),
};
const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = {
  host: simulated,
  github,
  reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) },
};
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};
const STEPS = [{ text: "Open Settings and rename the bot to Ada" }, { text: "The bot's name in the sidebar reads Ada", hidden: true }];

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  const p = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Rename bots", steps: STEPS } }}::jsonb where team_id = ${a}`;
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
  at[a] = { ...p, author };
  await db.admin`insert into project_settings (team_id, machine_id, project_id, proof_by_use) values (${a}, 'm1', 'p1', 1)
    on conflict (team_id, machine_id, project_id) do update set proof_by_use = 1`;
});
afterAll(() => stopCluster(db, one, two));

/** Both instances run every job made due now, a few times over. */
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null`;
    await drain([one, two]);
  }
};
const change = async (teamId: string, changeId: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${teamId} and n = ${Number(changeId.slice(1))}`)[0]!.data;
const checkers = async (teamId: string, n: number) =>
  (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${teamId} and data ->> 'title' = ${`Check PR #${n} on screens`} order by n`).map((r) => r.data);
const as = (teamId: string, taskId: string): LeadCaller => ({ projectRef: at[teamId]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId } });

/** The PR enqueued, and its reviewer's clean verdict recorded: the gate's own review passed. */
async function reviewedClean(teamId: string, n: number): Promise<string> {
  const x = await enqueue(deps, one.service, teamId, at[teamId]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[teamId]!.author });
  await settle();
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${x.changeId}`;
  await calls.review_verdict!(two.service, teamId, as(teamId, r!.task_id), { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  await settle();
  return x.changeId;
}

test(
  "a check on screens runs beside the review and holds the clean PR; a step failing twice sends it back to its writer, with the clip's link",
  async () => {
    const id = await reviewedClean(a, 1);
    const [first] = await checkers(a, 1);
    // Its checker: a QA review of the PR, its standing message alone, its app's commands from the repo's config.
    expect(first).toMatchObject({ kind: "review", qa: true, prompt: CHECKER_PROMPT, pr: "https://github.com/acme/web/pull/1", screens: { start: "pnpm start", build: "pnpm build" } });
    expect(bodies.get(`${a}#1`)).toContain("Being checked on screens: 2 steps.");
    expect(bodies.get(`${a}#1`)).toEndWith("What it does.");
    // Its review passed: it waits for the check, in review.
    const held = await change(a, id);
    expect(held.state).toBe("reviewing");
    expect(held.lastError).toBe("its review passed; it waits for its check on screens, 10 minutes at most");

    // Step 1 fails: it runs once more, and the PR says so.
    const failing = { blocking: 1, nonBlocking: 0, summary: "1 of 2 steps failed on the app as the PR builds it", findings: [{ severity: "blocking", claim: "Step 1: the Save button stays grey after typing a name" }] };
    await calls.review_verdict!(two.service, a, as(a, first!.taskId), failing);
    await settle();
    const [, second] = await checkers(a, 1);
    expect(second).toBeDefined();
    expect(bodies.get(`${a}#1`)).toContain("Being checked on screens again: step 1 failed the first time.");
    expect((await change(a, id)).state).toBe("reviewing");

    // Its desktop's recording, then the same step fails again: back to its writer, the clip's link on the PR.
    await db.admin`insert into browser_sessions (team_id, session_id, machine_id, project_id, started_ms, state, data)
      values (${a}, 's9', 'm1', 'p1', ${NOW}, 'recorded', ${{ sessionId: "s9", kind: "linux_desktop", taskId: second!.taskId }}::jsonb)`;
    await calls.review_verdict!(two.service, a, as(a, second!.taskId), failing);
    await settle();
    const back = await change(a, id);
    expect(back.state).toBe("reviewing");
    expect(back.lastError).toStartWith("waiting for a new head: checked on screens: step 1 failed twice");
    const body = bodies.get(`${a}#1`)!;
    expect(body).toContain("Checked on screens: step 1 failed: the Save button stays grey after typing a name.");
    expect(body).toContain(`[Watch the clip](`);
    expect(body).toContain(`?team=${a}#/session/m1/p1/s9), for members only.`);
    const told = messages.filter((m) => m.taskId === at[a]!.author && m.text.includes("step 1 failed twice"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("The check runs again on your next push.");
    // The writer sees its visible step; the hidden one is never named.
    expect(told[0]!.text).not.toContain("sidebar");
    // Looked at again and again: held, and told once.
    await settle();
    expect((await change(a, id)).lastError).toBe(back.lastError);
    expect(await checkers(a, 1)).toHaveLength(2);
    expect(messages.filter((m) => m.text.includes("step 1 failed twice"))).toHaveLength(1);
    // The checker's verdicts are its own: none counts among the PR's reviews.
    const keys = await db.admin<{ pr_key: string | null }[]>`select pr_key from review_verdicts where team_id = ${a} and task_id = any(${db.admin.array([first!.taskId, second!.taskId], "text")})`;
    expect(keys.map((k) => k.pr_key)).toEqual([null, null]);
    expect((await change(a, id)).reviews.every((r) => r.taskId !== first!.taskId && r.taskId !== second!.taskId)).toBe(true);
    const before = await one.service.db.transaction(a, (tx) => screenBlocker(tx, back));
    expect(before?.why).toBe("screen check failed twice");
    const row: PrRow = { repo: back.repo, number: back.prNumber, url: back.prUrl, author: {}, title: "Rename", state: "open",
      createdAt: back.createdAt, updatedAt: back.updatedAt, queue: { changeId: id, state: "reviewing", length: 1 },
      review: { state: "approved", done: 1, needed: 1 }, checks: { state: "passing", passed: 1, pending: 0, failed: 0 } };
    const pending: PrRow = { ...structuredClone(row), review: { state: "pending", done: 0, needed: 1 },
      council: { verdict: "reviewing", short: "Reviewing", line: "In review.", round: 1, rounds: 1, findings: [],
        lanes: [{ company: "OpenAI", model: "GPT", verdict: "reviewing" }] } };
    await two.service.db.transaction(a, async (tx) => {
      const [writer] = await tx<{ data: Task }[]>`select data from tasks where data ->> 'taskId' = ${at[a]!.author}`;
      await tx`update tasks set data = data || '{"state":"cancelled"}' where data ->> 'taskId' = ${at[a]!.author}`;
      await shipping(tx, nowMs + BACK_IDLE_MS, [row], new Map([[`${back.repo}#1`, back.headSha]]));
      await shipping(tx, nowMs + BACK_IDLE_MS, [pending], new Map([[`${back.repo}#1`, back.headSha]]));
      await tx`update tasks set data = ${writer!.data}::jsonb where data ->> 'taskId' = ${at[a]!.author}`;
    });
    expect(row.queue?.reason).toContain("screen check failed twice");
    expect(row.review.state).toBe("changes_requested");
    expect(row.checks?.passed).toBe(1);
    const { openGroup } = await import(`${import.meta.dir}/../../node_modules/fleetd/app/desktop/src/renderer/screens/prs/listModel.ts`);
    expect(openGroup(row)).toBe("look");
    expect(openGroup(pending)).toBe("look");
    expect(pending.council?.lanes[0]?.verdict).toBe("reviewing");
    await db.admin`update workstreams set data = jsonb_set(data, '{brief,steps}', ${[{ text: "Open the app as a brand-new owner with no model connected" }]}::jsonb) where team_id = ${a}`;
    const revised = await two.service.db.transaction(a, (tx) => screenBlocker(tx, back));
    expect(revised?.key).not.toBe(before?.key);
    expect(revised?.why).toContain("screen steps changed");
    await settle();
    const refreshed = await change(a, id);
    expect(refreshed.patchId).toBe(back.patchId);
    const revisedChecks = await checkers(a, 1);
    expect(revisedChecks).toHaveLength(3);
    expect(revisedChecks[2]).toMatchObject({ screens: { start: "pnpm fresh", build: "pnpm build" } });
    expect(refreshed.lastError).toBe("its review passed; it waits for its check on screens, 10 minutes at most");
    const [kept] = await db.admin<{ state: string }[]>`select state from train_waits where team_id = ${a} and change_id = ${id} and kind = 'screens'`;
    expect(JSON.parse(kept!.state).patches).toBe(1);
    await db.admin`update workstreams set data = jsonb_set(data, '{brief,steps}', '[]'::jsonb) where team_id = ${a}`;
    await settle();
    expect((await change(a, id)).state).not.toBe("reviewing");
    expect(await checkers(a, 1)).toHaveLength(3);
    await db.admin`update workstreams set data = jsonb_set(data, '{brief,steps}', ${STEPS}::jsonb) where team_id = ${a}`;
  },
  TRAIN_TEST_MS,
);

test("a read of people's reviews that ends while a pass reads the PR leaves the pass to say why the PR is held", async () => {
  const id = await reviewedClean(a, 9);
  // As the repo's read of people's reviews ends (src/train/people.ts): the gate looks at the Change, under its lock.
  meanwhile.set(9, async () => {
    const now = await change(a, id);
    if (now.state === "reviewing") await one.service.db.transaction(a, async (tx) => {
      await lock(tx, `gate:${id}`);
      await lookAt(tx, a, one.service, deps, now);
    });
  });
  for (const index of [0, 1]) {
    await calls.review_verdict!(two.service, a, as(a, (await checkers(a, 9))[index]!.taskId), {
      findings: [{ severity: "blocking", claim: "Step 1: the Save button stays grey" }], summary: "Step 1 failed on the app as built.",
    });
    await settle();
  }
  meanwhile.delete(9);
  const held = await db.admin<{ state: string }[]>`select state from train_waits where team_id = ${a} and change_id = ${id} and kind = ${STRANDED}`;
  expect(held.map((row) => JSON.parse(row.state).why)).toEqual(["screen check failed twice"]);
}, TRAIN_TEST_MS);

test(
  "a screen checker with a review row still cannot fill an assigned diff slot",
  async () => {
    // PR 6 touches nothing the config covers: its review alone, and a checker on it as one could be left from before.
    const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/6", taskId: at[a]!.author });
    await settle();
    const pr = "https://github.com/acme/web/pull/6";
    const checker = (await tasks(one.service.db, clock).create(a, { projectRef: at[a]!.projectRef, workstreamId: at[a]!.workstreamId, title: "Check PR #6 on screens", kind: "review", qa: true, prompt: CHECKER_PROMPT, pr, ...{ screens: { start: "pnpm start" } } })).taskId;

    // Bound to the round as its reviewer all the same: its clean verdict is no review of the PR's.
    const now = await change(a, x.changeId);
    await db.admin`insert into review_tasks (team_id, task_id, change_id, role, patch_id, head_sha) values (${a}, ${checker}, ${x.changeId}, 'reviewer', ${now.patchId!}, ${now.headSha})`;
    await calls.review_verdict!(two.service, a, as(a, checker), { findings: [], summary: "Checked the diff and relevant regression tests. No issues.", prHeadSha: now.headSha });
    await settle();
    expect((await change(a, x.changeId)).reviews.some((r) => r.taskId === checker)).toBe(false);
    expect((await change(a, x.changeId)).state).toBe("reviewing");
  },
  TRAIN_TEST_MS,
);

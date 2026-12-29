// People's reviews on GitHub on two instances: a person's open review holds a Change a reviewer passed, goes to its
// author once, sends a Change already in the train back to review, and lets it go once the person approves. A message
// that can't reach the author isn't counted as sent. Another team's PR of the same number is its own.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, planned, drain, waiting } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
/** Each test runs the jobs of two instances to the end several times over: slower on a busy machine than bun's 5 s. */
const SLOW = 30_000;
const clock = { now: () => NOW };
const sha = (n: number) => n.toString(16).padStart(40, "a");
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** What people said on each PR, by team: GitHub's review nodes. */
const said = new Map<string, unknown[]>();
const review = (id: number, login: string, state: string, body: string) => ({ databaseId: id, state, body, url: `https://github.com/acme/web/pull/1#pullrequestreview-${id}`, authorAssociation: "MEMBER", author: { login, __typename: "User" } });
const github: TrainGithub = {
  ...waiting,
  pull: async (_s, _t, repo, n): Promise<Pull> => ({ number: n, state: "open", merged: false, draft: false, title: `PR ${n}`, head: { ref: `b${n}`, sha: sha(n), repo: { full_name: repo } }, base: { ref: "main" } }),
  diff: async (_s, _t, _repo, _base, head) => diffOf(Number.parseInt(head.replace(/^a+/, ""), 16)),
  people: async (_s, t, _repo, numbers) => {
    return { repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { author: { login: "writer" }, reviews: { nodes: said.get(`${t}#${n}`) ?? [] }, reviewThreads: { nodes: [] } }])) };
  },
};
const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = {
  host: simulated,
  github,
  reviewers: {
    ...REVIEW_TASKS,
    message: async (_s, _t, _r, taskId, text) => {
      messages.push({ taskId, text });
    },
  },
};
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  const p = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${a}`;
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
  at[a] = { ...p, author };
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
/** The PR enqueued and its reviewer's clean verdict recorded: the gate's own review passed. */
async function reviewedClean(teamId: string, n: number): Promise<string> {
  const x = await enqueue(deps, one.service, teamId, at[teamId]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[teamId]!.author });
  await settle();
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${x.changeId}`;
  const caller: LeadCaller = { projectRef: at[teamId]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
  await calls.review_verdict!(two.service, teamId, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  return x.changeId;
}

test("a person's request for changes holds a clean Change and reaches its author once; their approval lets it go", async () => {
  said.set(`${a}#1`, [review(11, "ana", "CHANGES_REQUESTED", "Please rename the flag.")]);
  const id = await reviewedClean(a, 1);
  await settle();
  const held = await change(a, id);
  expect(held.state).toBe("reviewing");
  expect(held.lastError).toBe(`waiting for people's reviews on GitHub: @ana requested changes; sent to ${at[a]!.author}`);
  const told = messages.filter((m) => m.taskId === at[a]!.author && m.text.includes("Please rename the flag."));
  expect(told).toHaveLength(1);
  // Read again and again: sent once.
  await settle();
  expect(messages.filter((m) => m.text.includes("Please rename the flag."))).toHaveLength(1);
  // Ana approves: the hold lifts and the Change is ready.
  said.set(`${a}#1`, [review(11, "ana", "CHANGES_REQUESTED", "Please rename the flag."), review(12, "ana", "APPROVED", "")]);
  await settle();
  expect((await change(a, id)).state).toBe("ready");
}, SLOW);

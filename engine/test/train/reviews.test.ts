// The review gate on two instances: a Change enqueued on one is admitted and gets one reviewer however many
// instances run its jobs, the verdict recorded through the other binds to its patch, and a reviewer that ends
// without one asks for a lead decision. GitHub is a stand-in; the
// reviewers are real tasks of the tasks area, which wait queued with no machine linked.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { simulated, planned, drain, waiting } from "./standin.ts";
import { reviewPatchId } from "../../src/train/patch_id.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const sha = (n: number) => n.toString(16).padStart(40, "a");
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** PR n's head is heads.get(n) ?? sha(n), its diff is diffs.get(head) ?? diffOf(n). */
const heads = new Map<number, string>();
const diffs = new Map<string, string>();
const github: TrainGithub = {
  pull: async (_s, _t, repo, n): Promise<Pull> => ({ number: n, state: "open", merged: false, draft: false, title: `Fix thing (W9) ${n}`, head: { ref: `b${n}`, sha: heads.get(n) ?? sha(n), repo: { full_name: repo } }, base: { ref: "main" } }),
  diff: async (_s, _t, _repo, base, head) => {
    if (base === "main" && diffs.has(head)) return diffs.get(head)!;
    return base === "main" ? diffOf(Number.parseInt(head.replace(/^a+/, ""), 16)) : "";
  },
  ...waiting,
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
let b: string;
let p1: Awaited<ReturnType<typeof project>>;
let author: string;

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  p1 = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${a}`;
  author = (await tasks(one.service.db, clock).create(a, { projectRef: p1.projectRef, workstreamId: p1.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
});
afterAll(() => stopCluster(db, one, two));

const caller = (taskId: string): LeadCaller => ({ projectRef: p1.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId } });
const enqueued = (n: number) => enqueue(deps, one.service, a, p1.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: author });
/** Both instances look for due jobs at once, after every pass is made due now. */
const runJobs = async () => {
  // The train's jobs only: a lead's wake is left to its own time, so its trigger stays to be read.
  await db.admin`update jobs set due_at = now() where team_id = ${a} and kind like 'train.%'`;
  await drain([one, two]);
};
/** A look, then the reviewer it asked for started (`train.spawn` runs as a job of its own). */
const settle = async () => {
  await runJobs();
  await runJobs();
};
const change = async (changeId: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${a} and n = ${Number(changeId.slice(1))}`)[0]!.data;
const reviewers = async (changeId: string) =>
  (await db.admin<{ task_id: string; role: string }[]>`select task_id, role from review_tasks where team_id = ${a} and change_id = ${changeId}`).map((r) => [r.task_id, r.role]).sort();
/** The task ends with `tail` as its result, `atMs` its end. */
const end = (taskId: string, tail: string, atMs = NOW) =>
  db.admin`update tasks set state = 'done', data = data || ${{ state: "done", result: { status: "done", at: new Date(atMs).toISOString(), tail } }}::jsonb
    where team_id = ${a} and n = ${Number(taskId.slice(1))}`;

test("a clean verdict recorded through the other instance makes the Change ready", async () => {
  await enqueued(1);
  await settle();
  await expect(calls.review_verdict!(two.service, a, caller("T2"), { findings: [], summary: "Placeholder" })).rejects.toThrow();
  await expect(calls.review_verdict!(two.service, a, caller("T2"), { blocking: 0, nonBlocking: 0, summary: "Counts alone cannot stand in for the required findings list." })).rejects.toThrow();
  const findings = ["Consider a clearer variable name.", "This example could be shorter."].map((claim) => ({ severity: "nonBlocking", claim }));
  const verdict = { findings, blocking: 0, nonBlocking: 2, summary: "Checked the diff and relevant regression tests. No blocking issues." };
  await expect(calls.review_verdict!(one.service, b, caller("T2"), verdict)).rejects.toThrow();
  expect(await db.admin`select 1 from review_verdicts where team_id = ${b}`).toHaveLength(0);
  await calls.review_verdict!(two.service, a, caller("T2"), verdict);
  const c = await change("X1");
  expect(c.state).toBe("ready");
  expect(c.reviews).toEqual([{ taskId: "T2", prHeadSha: sha(1), patchId: reviewPatchId(diffOf(1))!, blocking: 0, nonBlocking: 2 }]);
  const types = await db.admin<{ type: string }[]>`select type from events where team_id = ${a} and type in ('review.verdict', 'change.ready') order by seq`;
  expect(types.map((e) => e.type)).toEqual(["review.verdict", "change.ready"]);
  // Its pass ends with it: nothing runs for it again.
  await runJobs();
  expect(await reviewers("X1")).toEqual([["T2", "reviewer"]]);
});

test("blocking findings hold the Change for a new head and go to its author", async () => {
  await enqueued(2);
  await settle();
  expect(await reviewers("X2")).toEqual([["T3", "reviewer"]]);
  // One reviewer's blocker proven by its failing test: a must-fix, so it goes to the writer with no proof step.
  const repro = { command: "bun test test/f2.test.ts", output: "expected 2, got 1" };
  await calls.review_verdict!(one.service, a, caller("T3"), { blocking: 1, nonBlocking: 0, summary: "The new regression test fails on this head. One blocking finding.", findings: [{ severity: "blocking", claim: "wrong.", path: "src/f2.ts", line: 1, repro }] });
  await runJobs();
  const c = await change("X2");
  expect(c.state).toBe("reviewing");
  expect(c.lastError).toBe(`waiting for a new head: review found 1 must-fix at ${sha(2).slice(0, 12)}; sent to ${author}`);
  expect(messages.at(-1)?.taskId).toBe(author);
  expect(messages.at(-1)?.text).toContain("`src/f2.ts:1`");
  expect(messages.at(-1)?.text).toContain("wrong.");
  // No new reviewer for a patch its findings hold.
  await settle();
  expect(await reviewers("X2")).toEqual([["T3", "reviewer"]]);
});

test("re-enqueue rechecks an open finding but never bypasses a failed reviewer", async () => {
  await enqueued(3);
  await settle();
  await end("T4", "I think it is fine.");
  await settle();
  expect((await db.admin`select 1 from train_waits where team_id = ${a} and change_id = 'X3' and kind = 'review_decision'`)).toHaveLength(1);
  const again = (n: number) => enqueue(deps, two.service, a, p1.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: author });
  const held = await again(2);
  expect(held.lastError).toBe("Enqueued again: the reviewers will recheck the open findings.");
  await settle();
  const fresh = (await reviewers("X2")).filter(([, role]) => role === "reviewer").map(([t]) => t);
  expect((await reviewers("X2")).find(([t]) => t === "T3")?.[1]).toBe("resolved");
  expect(fresh).toHaveLength(1);
  await calls.review_verdict!(one.service, a, caller(fresh[0]!), {
    blocking: 0,
    nonBlocking: 0,
    findings: [], summary: "I rechecked the original finding and verified the fix.",
    resolved: [{ id: "M1", status: "fixed", why: "fixed" }],
  });
  expect((await change("X2")).state).toBe("ready");
  const stalled = await again(3);
  expect(stalled.lastError).toContain("without a verdict");
  await settle();
  expect((await reviewers("X3")).filter(([, role]) => role === "reviewer")).toHaveLength(1);
});


test("a push changing only Python indentation cannot inherit a clean review via git patch-id", async () => {
  const before = "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1,2 +1,3 @@\n if ok:\n  log()\n+ notify()\n";
  const after = before.replace("+ notify()", "+notify()");
  expect(reviewPatchId(before)).not.toBe(reviewPatchId(after));
  diffs.set(sha(42), before);
  diffs.set(sha(420), after);
  const x = await enqueued(42);
  await settle();
  const first = (await reviewers(x.changeId))[0]![0]!;
  await calls.review_verdict!(one.service, a, caller(first), { findings: [], summary: "Checked notifications only run when the operation succeeds." });
  expect((await change(x.changeId)).state).toBe("ready");
  heads.set(42, sha(420));
  await settle();
  await settle();
  const moved = await change(x.changeId);
  expect(moved.headSha).toBe(sha(420));
  expect(moved.state).toBe("reviewing");
  expect(await reviewers(x.changeId)).toHaveLength(2);
});

test("an extra fixed answer with no open findings leaves the change approved", async () => {
  const x = await enqueued(43);
  await settle();
  const reviewer = (await reviewers(x.changeId))[0]![0]!;
  await calls.review_verdict!(one.service, a, caller(reviewer), {
    findings: [], summary: "Checked the diff and confirmed the earlier fix still holds.",
    resolved: [{ id: "M1", status: "fixed" }],
  });
  const result = await change(x.changeId);
  expect(result.state).toBe("ready");
  expect(result.reviews).toMatchObject([{ taskId: reviewer, blocking: 0 }]);
});

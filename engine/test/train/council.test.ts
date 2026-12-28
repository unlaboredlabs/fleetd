import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { Caller } from "../../src/area.ts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { BLOCKED_PREFIX } from "fleetd/hub/train/notes";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { toolChoose } from "../../src/train/council.ts";
import * as store from "../../src/train/council_store.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { councilGate } from "../../src/train/reviews.ts";
import { simulated, planned, drain, waiting } from "./standin.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const sha = (n: number) => n.toString(16).padStart(40, "a");
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

const github: TrainGithub = {
  ...waiting,
  pull: async (_s, _t, repo, n): Promise<Pull> => ({
    number: n,
    state: "open",
    merged: false,
    draft: false,
    title: `Fix thing ${n}`,
    body: "Fixes it.",
    additions: 3,
    deletions: 1,
    head: { ref: `b${n}`, sha: sha(n), repo: { full_name: repo } },
    base: { ref: "main" },
  }),
  diff: async (_s, _t, _repo, base, head) => (base === "main" ? diffOf(Number.parseInt(head.replace(/^a+/, ""), 16)) : ""),
  pullFiles: async () => [{ path: "src/f.ts", status: "modified" }],
};
const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = { host: simulated, github, reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) } };
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let p1: Awaited<ReturnType<typeof project>>;
let author: string;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  p1 = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${a}`;
  const at = new Date(NOW).toISOString();
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('high', 'claude-opus-5-5', 'high', 1, ${at})`;
  });
  author = (await tasks(one.service.db, clock).create(a, { projectRef: p1.projectRef, workstreamId: p1.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
});
afterAll(() => stopCluster(db, one, two));

const inTeam = <T>(work: Parameters<typeof one.service.db.transaction<T>>[1]) => one.service.db.transaction(a, work);
const lead = (): LeadCaller => ({ projectRef: p1.projectRef, by: "lead:m1/p1", agent: { kind: "lead" } });
const reviewer = (taskId: string): LeadCaller => ({ projectRef: p1.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId } });
const key = (kind: "human" | "agent", name: string): Caller =>
  ({ keyId: `K-${name}`, name, kind, prefix: "fld_aaaaaa", grants: [{ role: "admin", machines: "*" }], createdAt: new Date(0).toISOString() }) as Caller;
const choose = (n: number, choice: string) => calls.review_choose!(two.service, a, lead(), { repo: "acme/web", number: n, choice });
const chooseAs = (caller: Caller, n: number, choice: string) =>
  toolChoose(one.service, a, councilGate(deps, one.service, a), caller, { repo: "acme/web", number: n, choice });
const refused = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error("not refused");
};
const runJobs = async () => {
  await db.admin`update jobs set due_at = now() where team_id = ${a} and kind like 'train.%'`;
  await drain([one, two]);
};
const settle = async () => {
  await runJobs();
  await runJobs();
  await runJobs();
};
const change = async (changeId: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${a} and n = ${Number(changeId.slice(1))}`)[0]!.data;
const wakes = async () => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`).map((w) => w.text);
const toAuthor = () => messages.filter((m) => m.taskId === author);

/** PR n in review, stopped at `limit` with one open must-fix from its last round. */
async function stopped(n: number, limit: "rounds") {
  const x = await enqueue(deps, one.service, a, p1.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: author });
  await settle();
  const c = await change(x.changeId);
  expect(c.state).toBe("reviewing");
  const [task] = await db.admin`select task_id from review_tasks where team_id = ${a} and change_id = ${x.changeId}`;
  await calls.review_verdict!(two.service, a, reviewer(task.task_id), {
    findings: [{ severity: "blocking", claim: `Total ${n} drops the tax.`, path: "src/f.ts", line: 3 }],
    summary: "Verified that the checkout total fails to account for tax.",
  });
  await inTeam(async (tx) => {
    await store.setNeedsYou(tx, x.changeId, { limit, why: "3 rounds reviewed", patchId: c.patchId!, headSha: c.headSha, atMs: NOW }, NOW);
  });
  return x.changeId;
}

test("review_choose: the lead never merges as is, nor does a key that isn't a person's; a PR not stopped at a limit refuses", async () => {
  await stopped(2, "rounds");
  expect(await refused(choose(2, "merge"))).toMatchObject({ code: "forbidden", message: "Only a person may choose Merge as is." });
  expect(await refused(chooseAs(key("agent", "ci-bot"), 2, "merge"))).toMatchObject({ code: "forbidden" });
  await enqueue(deps, one.service, a, p1.projectRef, { prUrl: "https://github.com/acme/web/pull/3", taskId: author });
  await settle();
  expect(await refused(choose(3, "round"))).toMatchObject({ code: "invalid", message: "acme/web#3 isn't waiting on a review choice." });
  expect(await refused(choose(3, "later"))).toMatchObject({ code: "invalid" });
});

test("the lead's One more round goes to the writer once; a person's Merge as is overrides it: follow-ups to the lead once, and the PR is ready", async () => {
  const id = await stopped(4, "rounds");
  const sent = toAuthor().length;
  const out = await choose(4, "round");
  expect(out).toMatchObject({ choice: "round", next: expect.stringContaining("Granted one more review round on acme/web#4") });
  expect(await choose(4, "round")).toMatchObject({ choice: "round" });
  await runJobs();
  expect((await change(id)).lastError).toStartWith(`${BLOCKED_PREFIX}one more round granted by lead:m1/p1`);
  const told = toAuthor().slice(sent);
  expect(told).toHaveLength(1);
  expect(told[0]!.text).toContain("granted one more review round");

  const ada = key("human", "ada");
  const merged = await chooseAs(ada, 4, "merge");
  // The open must-fix shows as the follow-up it became.
  expect(merged.council.findings).toEqual([expect.objectContaining({ bucket: "followup", claim: "Total 4 drops the tax.", after: expect.any(String) })]);
  await chooseAs(ada, 4, "merge");
  await runJobs();
  const followups = (await wakes()).filter((w) => w.includes("ada chose Merge as is"));
  expect(followups).toHaveLength(1);
  expect(followups[0]).toContain("- start a task: ");
  // Out of review: the gate took the patch as reviewed clean, and the train has it.
  const after = await change(id);
  expect(after.state).toBe("ready");
  expect(after.lastError ?? "").not.toStartWith(BLOCKED_PREFIX);
  // The lead's reviewers were stopped by the override.
  const roles = await db.admin<{ role: string }[]>`select role from review_tasks where team_id = ${a} and change_id = ${id}`;
  expect(roles.map((r) => r.role)).not.toContain("reviewer");
});


test("a previous hold and a lead's extra round cannot authorize Merge as is on a different head", async () => {
  const ada = key("human", "ada");
  for (const n of [6, 7]) {
    const id = await stopped(n, "rounds");
    if (n === 7) await choose(n, "round");
    await db.admin`update changes set data = data || ${{ headSha: sha(100 + n), patchId: `p${100 + n}` }}::jsonb where team_id = ${a} and n = ${Number(id.slice(1))}`;
    await expect(chooseAs(ada, n, "merge")).rejects.toThrow();
    expect((await inTeam((tx) => store.getCouncil(tx, id)))?.choice?.choice).not.toBe("merge");
  }
});


test("a shared train's owner has no authority over a different bot's review choice", async () => {
  const id = await stopped(8, "rounds");
  const other = await project(db, a, "m2", "p2");
  await db.admin`update trains set machine_id = 'm2', project_id = 'p2' where team_id = ${a} and repo = 'acme/web'`;
  const input = { repo: "acme/web", number: 8, choice: "round" };
  const otherLead = { ...lead(), projectRef: other.projectRef, by: "lead:m2/p2" };
  await expect(calls.review_choose!(two.service, a, otherLead, input)).rejects.toThrow();
  const otherKey = { ...key("human", "ada"), grants: [{ role: "operate", machines: ["m2"] }] } as Caller;
  await expect(chooseAs(otherKey, 8, "merge")).rejects.toThrow();
  expect((await inTeam((tx) => store.getCouncil(tx, id)))?.needsYou).toBeDefined();
  expect(await choose(8, "round")).toMatchObject({ choice: "round" });
});

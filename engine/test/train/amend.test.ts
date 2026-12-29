import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { Reviewer } from "fleetd/hub/reviews/plan";
import { HELD } from "fleetd/hub/train/notes";
import { decodeInput, TOOLS } from "fleetd/tools";
import { append, type Caller, type Service } from "../../src/area.ts";
import { prGet } from "../../src/github/prs.ts";
import type { Instance } from "../../src/instance.ts";
import { createKey, revokeKey } from "../../src/keys/index.ts";
import { mcp } from "../../src/mcp.ts";
import { addPerson, setPerson } from "../../src/people/store.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { continues } from "../../src/tasks/usage/port.ts";
import { limitHit, tick } from "../../src/tasks/usage/usage.ts";
import { reviewAmend, reviewAssignment } from "../../src/train/amend.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { getCouncil, listRounds } from "../../src/train/council_store.ts";
import { REVIEW_TASKS } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { take } from "../../src/train/lease.ts";
import { BATCH_WAIT } from "../../src/train/merge.ts";
import { roster, runHeld, runOf, saveWriterPlan } from "../../src/train/plan.ts";
import { amendmentContract, REVIEW_AMEND, REVIEW_AMEND_REVISION } from "../../src/train/planned.ts";
import * as records from "../../src/train/records.ts";
import { gateReady, schedulePass } from "../../src/train/reviews.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { bound, standIn } from "../github/standin.ts";
import { AREAS, database, instance, project, type TestDb, team } from "../harness.ts";
import { drain, simulated, TRAIN_TEST_MS, waiting } from "./standin.ts";

const now = Date.UTC(2031, 4, 6);
const clock = { now: () => now };
const headSha = "a".repeat(40);
const repo = "acme/preview";
const pick: Reviewer = { model: "claude-opus-5-5", effort: "high" };
const exact: Reviewer = { ...pick, mandate: "exact" };
const original: Reviewer[] = [exact, { ...exact, effort: "medium" }];
const heads = new Map<number, string>();
const deps: TrainDeps = {
  host: simulated,
  reviewers: REVIEW_TASKS,
  github: {
    ...waiting,
    pull: async (_service, _team, name, number) => ({ number, state: "open", draft: false, merged: false, title: "Synthetic change",
      head: { ref: `b${number}`, sha: heads.get(number) ?? headSha, repo: { full_name: name } }, base: { ref: "main" } }),
    diff: async (_service, _team, _name, _base, head) => `diff --git a/a.ts b/a.ts\nindex 1234567..abcdef0 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new ${head}\n`,
    file: async (_service, _team, _repo, path, head) => path === "a.ts" ? { text: `new ${head}\n` } : undefined,
  },
};
const areas = AREAS.map((area) => area.name === "train" ? trainArea(deps) : area);
const calls = leadCalls(deps);
let db: TestDb;
let one: Instance;
let two: Instance;
let workspace: string;
let bot: Awaited<ReturnType<typeof project>>;
let author: string;
let owner: Caller;

const device = (role: "admin" | "owner") => one.service.db.transaction(workspace, async (tx) => {
  const person = await addPerson(tx, { name: role, role, now });
  return (await createKey(tx, now, { name: "phone", person: person.personId, kind: "human", grants: [{ role: "admin", machines: "*" }] })).info;
});

beforeAll(async () => {
  db = await database();
  workspace = await team(db, "synthetic");
  one = await instance(db, "one", { areas, clock });
  two = await instance(db, "two", { areas, clock });
  bot = await project(db, workspace, "m1", "p1");
  await db.admin`update workstreams set data = data || '{"brief":{"goal":"Review the change."}}'::jsonb where team_id = ${workspace}`;
  owner = await device("owner");
  author = (await tasks(one.service.db, clock).create(workspace, { ...bot, kind: "write", title: "Author", prompt: "Write." })).taskId;
  await one.service.db.transaction(workspace, (tx) => saveWriterPlan(tx, author, original));
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

function app({ service }: Instance, caller = owner) {
  const tools = new Map(service.registry.tools);
  if (!tools.has(REVIEW_AMEND)) tools.set(REVIEW_AMEND, { outside: reviewAmend.bind(null, deps) });
  const supported: Service = { ...service, registry: { ...service.registry, tools } };
  return { service: supported, team: workspace, clock, caller };
}
const assignment = (change: Change, caller = owner) => one.service.db.transaction(workspace, (tx) => reviewAssignment(tx, app(one, caller), change));
const run = (change: Change) => two.service.db.transaction(workspace, (tx) => runOf(tx, change.changeId));
const input = (change: Change, revision: string) => ({ repo, number: change.prNumber, headSha, revision, confirm: true as const, reviewers: [pick] });
const enqueuePr = async (number: number) => {
  const change = await enqueue(deps, one.service, workspace, bot.projectRef, { taskId: author, prUrl: `https://github.com/${repo}/pull/${number}` });
  await drain([one, two]);
  return (await one.service.db.transaction(workspace, (tx) => records.get(tx, change.changeId)))!;
};
const verdict = (taskId: string, extra = {}) => calls.review_verdict!(two.service, workspace,
  { by: "lead:m1/p1", projectRef: bot.projectRef, agent: { kind: "task", taskId } },
  { summary: "Checked the error handling and tested the failure path.", findings: [], ...extra });

test("the live owner must still hold the change, including after GitHub replies", async () => {
  const response = decodeInput("review_choose", { repo, number: 31, choice: "merge", revision: "shown" });
  const bound = Object.hasOwn(TOOLS, REVIEW_AMEND) && (response as { revision?: string }).revision === "shown";
  const abilities = one.service.registry.areas.flatMap((area) => area.abilities ?? []);
  expect(abilities.includes(REVIEW_AMEND)).toBe(false);
  expect(abilities.includes(REVIEW_AMEND_REVISION)).toBe(bound);
  expect(amendmentContract).toBe(bound);
  expect(one.service.registry.tools.has(REVIEW_AMEND)).toBe(amendmentContract);
  expect(calls[REVIEW_AMEND]).toBeUndefined();
  const change = await enqueuePr(31);
  const shown = (await assignment(change))!;
  expect(shown.reviewers).toEqual(original);
  const request = input(change, shown.revision);
  const admin = await device("admin");
  for (const caller of [admin, { ...owner, kind: "agent" as const }, { ...owner, person: undefined }, { ...owner, grants: [] }]) {
    expect(await assignment(change, caller)).toBeUndefined();
    await expect(reviewAmend(deps, app(two, caller), request)).rejects.toMatchObject({ code: "forbidden" });
  }
  const duringPull = (after: () => Promise<unknown>) => reviewAmend({ ...deps, github: { ...deps.github, pull: async (...args) => {
    await after();
    return deps.github.pull(...args);
  } } }, app(one), request);
  await expect(duringPull(() => two.service.db.transaction(workspace, (tx) => records.put(tx, { ...change, headSha: "b".repeat(40) })))).rejects.toMatchObject({ code: "invalid" });
  await two.service.db.transaction(workspace, (tx) => records.put(tx, change));
  const role = (value: "owner" | "admin") => two.service.db.transaction(workspace, (tx) => setPerson(tx, owner.person!.personId, undefined, value));
  await expect(duringPull(() => role("admin"))).rejects.toMatchObject({ code: "forbidden" });
  await role("owner");
  await expect(duringPull(() => two.service.db.transaction(workspace, (tx) => revokeKey(tx, owner.keyId, now)))).rejects.toMatchObject({ code: "forbidden" });
  owner = await one.service.db.transaction(workspace, async (tx) => (await createKey(tx, now, { name: "desktop", person: owner.person!.personId,
    kind: "human", grants: [{ role: "admin", machines: "*" }] })).info);
  expect((await assignment(change))!.revision).toBe(shown.revision);
}, TRAIN_TEST_MS);

test("the package's app contract controls discovery and dispatch; MCP cannot amend even as the owner", async () => {
  const change = await enqueuePr(37);
  const github = standIn();
  try {
    github.installs = [{ id: 11, account: "acme", all: true, repos: [repo] }];
    await bound(db.admin, workspace, { id: 11, account: "acme" });
    github.graphql = () => ({ data: { repository: { pullRequest: { number: 37, title: "Synthetic change", state: "OPEN", headRefOid: headSha } } } });
    const read = () => prGet({ endpoints: { api: github.url, web: github.url }, app: github.app, sealing: { open, seal } },
      { service: one.service, caller: owner, clock, team: workspace }, { repo, number: 37 });
    const shown = (await assignment(change))!;
    const request = input(change, shown.revision);
    const response = await mcp(one.service)(workspace, owner, new Request("https://synthetic.invalid/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "*/*", "mcp-session-id": `2025-06-18.${crypto.randomUUID()}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: REVIEW_AMEND, arguments: request } }),
    }));
    expect(await response.json()).toMatchObject({ error: { code: -32602 } });
    const detail = await read();
    expect(detail.headSha).toBe(headSha);
    if (amendmentContract) {
      expect(detail).toMatchObject({ reviewAssignment: shown });
      expect(await two.service.call(workspace, owner, REVIEW_AMEND, request)).toMatchObject({ isError: false });
      expect(await read()).toMatchObject({ reviewAssignment: { reviewers: [exact] } });
    } else {
      expect(detail).not.toHaveProperty("reviewAssignment");
      expect(await two.service.call(workspace, owner, REVIEW_AMEND, request)).toBeUndefined();
    }
  } finally {
    github.stop();
  }
}, TRAIN_TEST_MS);

test("confirmation is scoped, validates the enabled roster and refuses stale heads and holds", async () => {
  const change = await enqueuePr(32);
  const request = input(change, (await assignment(change))!.revision);
  const amend = (fields: object) => reviewAmend(deps, app(one), { ...request, ...fields });
  for (const fields of [{ confirm: false }, { reviewers: [] }, { reviewers: [...original].reverse() }, { reviewers: Array(33).fill(pick) },
    { reviewers: [{ ...pick, model: "unlisted" }] }, { reviewers: [{ ...pick, effort: "invalid" }] }, { headSha: "b".repeat(40) }, { number: 31 }]) {
    await expect(amend(fields)).rejects.toThrow();
  }
  for (const fields of [{ state: "closed" }, { draft: true }, { head: { sha: "b".repeat(40) } }]) {
    await expect(reviewAmend({ ...deps, github: { ...deps.github, pull: async (...args) => ({ ...await deps.github.pull(...args), ...fields }) } } as TrainDeps, app(one), request)).rejects.toThrow();
  }
  for (const state of ["ci", "merging", "merged", "abandoned", "ready"] as const) {
    await two.service.db.transaction(workspace, (tx) => records.put(tx, { ...change, state, lastError: HELD }));
    await expect(amend({})).rejects.toThrow();
  }
  await two.service.db.transaction(workspace, (tx) => records.put(tx, change));
  await db.admin`update workstreams set data = data || '{"startedBy":{"personId":"someone-else"}}'::jsonb where team_id = ${workspace}`;
  expect(await assignment(change)).toBeUndefined();
  await expect(amend({})).rejects.toMatchObject({ code: "forbidden" });
  await db.admin`update workstreams set data = data - 'startedBy' where team_id = ${workspace}`;
  expect((await assignment(change))!.revision).toBe(request.revision);
}, TRAIN_TEST_MS);

test("another host's active train step or batch cannot be displaced by a confirmation", async () => {
  const change = await enqueuePr(39);
  const before = await run(change);
  const request = input(change, (await assignment(change))!.revision);
  const lease = await two.service.db.transaction(workspace, (tx) => take(tx, two.service, workspace, `train.step:${repo}`));
  expect(lease).toBeDefined();
  try {
    await expect(reviewAmend(deps, app(one), request)).rejects.toMatchObject({ code: "invalid" });
  } finally {
    await lease!.release();
  }
  await two.service.db.transaction(workspace, (tx) => tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, ${BATCH_WAIT}, ${repo}, 'active', ${now}, 'waiting')`);
  expect(await assignment(change)).toBeUndefined();
  await expect(reviewAmend(deps, app(one), request)).rejects.toMatchObject({ code: "invalid" });
  expect(await run(change)).toEqual(before);
  await two.service.db.transaction(workspace, (tx) => tx`delete from train_waits where change_id = ${change.changeId} and kind = ${BATCH_WAIT}`);
  expect((await assignment(change))!.revision).toBe(request.revision);
}, TRAIN_TEST_MS);

test("one winner across hosts; a restart preserves blockers and a late sibling cannot settle the replacement", async () => {
  const change = await enqueuePr(33);
  const other = await enqueuePr(34);
  const untouched = await run(other);
  const [first, late] = (await run(change))!.slots;
  const defect = { severity: "blocking", claim: "Leaks on failure", evidence: "The catch path skipped close()." };
  await verdict(first!.taskId!, { findings: [defect] });
  const shown = (await assignment(change))!;
  const request = input(change, shown.revision);
  const results = await Promise.allSettled([one, two].map((host) => reviewAmend(deps, app(host), request)));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const revised = (await run(change))!;
  expect(roster(revised.slots)).toEqual([exact]);
  expect(revised.slots[0]!.taskId).toBeUndefined();
  expect(revised.earlier).toMatchObject([{ id: "M1", evidence: defect.evidence }]);
  expect(revised.slots[0]).not.toHaveProperty("funding");
  const rows = await db.admin`select at_ms, person_id, data from audit_log where team_id = ${workspace} and kind = 'review.amended' and target = ${`${repo}#33`}`;
  expect(rows).toHaveLength(1);
  expect(rows[0].person_id).toBe(owner.person!.personId);
  expect(Number(rows[0].at_ms)).toBe(now);
  expect(JSON.parse(rows[0].data.before)).toEqual(original);
  expect(JSON.parse(rows[0].data.after)).toEqual([exact]);
  expect(JSON.stringify(await assignment(change))).not.toContain(owner.person!.personId);
  await expect(verdict(late!.taskId!)).rejects.toThrow();
  await expect(verdict(first!.taskId!)).rejects.toThrow();
  await one.stop();
  one = await instance(db, "restarted", { areas, clock });
  await expect(reviewAmend(deps, app(two), request)).rejects.toThrow();
  await expect(reviewAmend(deps, app(one), request)).rejects.toThrow();
  await one.service.db.transaction(workspace, (tx) => schedulePass(tx, change, now, 0));
  await drain([one, two]);
  const fresh = (await run(change))!.slots[0]!.taskId!;
  expect(fresh).toBeDefined();
  expect([first!.taskId, late!.taskId]).not.toContain(fresh);
  expect(await run(other)).toEqual(untouched);
  expect(await one.service.db.transaction(workspace, (tx) => gateReady(tx, change))).toBe(false);
  await verdict(fresh, { resolved: [{ id: "M1", status: "fixed", why: "Checked the failure test and verified the resource is now closed." }] });
  expect(await one.service.db.transaction(workspace, (tx) => gateReady(tx, change))).toBe(true);
  const approved = (await assignment(change))!;
  await reviewAmend(deps, app(one), { ...request, revision: approved.revision, reviewers: original });
  expect(await one.service.db.transaction(workspace, (tx) => gateReady(tx, change))).toBe(false);
  expect((await one.service.db.transaction(workspace, (tx) => getCouncil(tx, change.changeId)))?.snapshot?.verdict).not.toBe("approved");
  expect(await one.service.db.transaction(workspace, (tx) => listRounds(tx, change.changeId))).toHaveLength(1);
  await expect(reviewAmend(deps, app(two), request)).rejects.toThrow();
  await drain([one, two]);
  const replacement = (await run(change))!.slots;
  for (const slot of replacement) await verdict(slot.taskId!, { findings: [defect] });
  expect((await run(change))!.settled?.[0]?.bucket).toBe("must");
}, TRAIN_TEST_MS);

const resumeAt = new Date(now + 60000).toISOString();
async function park(change: Change) {
  const taskId = (await run(change))!.slots[0]!.taskId!;
  const threadRef = { machineId: "m1", threadId: `parked-${taskId}` };
  const at = new Date(now).toISOString();
  await one.service.db.transaction(workspace, async (tx) => {
    const event = { at, type: "thread.usage_limited", ...threadRef, summary: "Limited", data: { usageClass: "usage_limit", resumeAt } } as const;
    const data = { state: "idle", threadRef, parked: { class: "usage_limit", since: at, resumeAt } };
    await tx`update tasks set state = 'idle', thread_id = ${threadRef.threadId}, data = data || ${data}::jsonb where n = ${Number(taskId.slice(1))}`;
    await append(tx, clock, event);
    await limitHit({ tx, clock, team: workspace, service: one.service }, "m1", threadRef.threadId, { ...event, seq: 0 });
  });
  return threadRef.threadId;
}

test("racing resets after restart continue only the still assigned session, even before cancellation runs", async () => {
  const current = await enqueuePr(81);
  const amended = await enqueuePr(82);
  const refused = await enqueuePr(83);
  const originalThread = await park(current);
  await park(amended);
  const refusedThread = await park(refused);
  await one.stop();
  one = await instance(db, "reset-host", { clock, areas });
  await reviewAmend(deps, app(two), input(amended, (await assignment(amended))!.revision));
  const sent: string[] = [];
  const reset = async ({ service }: Instance) => {
    const port = continues(service);
    const previous = port.send;
    port.send = async (_tx, _team, thread) => {
      if (thread.threadId === refusedThread) throw new Error("Node refused continue");
      sent.push(thread.threadId);
    };
    try {
      await service.db.transaction(workspace, (tx) => tick({ tx, team: workspace, service, clock: { now: () => Date.parse(resumeAt) } }, resumeAt));
    } finally {
      port.send = previous;
    }
  };
  await Promise.all([reset(one), reset(two)]);
  expect(sent).toEqual([originalThread]);
  await one.service.db.transaction(workspace, (tx) => schedulePass(tx, refused, now, 0));
  await drain([one, two]);
  expect((await run(refused))!.pending).toMatchObject({ kind: "failure", why: expect.stringContaining("continuation was not queued") });
  expect(await two.service.db.transaction(workspace, (tx) => gateReady(tx, refused))).toBe(false);
  expect(roster((await run(amended))!.slots)).toEqual([exact]);
  expect(await one.service.db.transaction(workspace, (tx) => gateReady(tx, current))).toBe(false);
}, TRAIN_TEST_MS);

test("an imported amended plan keeps its exact roster and partial finding IDs", async () => {
  const change = await enqueuePr(36);
  const originalRun = (await run(change))!;
  const first = originalRun.slots[0]!.taskId!;
  const note = { severity: "nonBlocking", claim: "Name the cleanup method" };
  await verdict(first, { findings: [{ severity: "blocking", claim: "Leaked file handle" }, note] });
  await reviewAmend(deps, app(one), input(change, (await assignment(change))!.revision));
  const amended = (await run(change))!;
  const imported = { amended: true as const, generation: crypto.randomUUID(), slots: [exact], patchId: amended.patchId, headSha,
    earlier: amended.earlier, retained: amended.retained };
  expect(imported.retained).toMatchObject([{ id: "M1" }, { claim: note.claim }]);
  await db.admin`update review_councils set plan = ${JSON.stringify(imported)} where team_id = ${workspace} and change_id = ${change.changeId}`;
  await two.service.db.transaction(workspace, (tx) => records.put(tx, { ...change, state: "abandoned" }));
  const reopened = await enqueue(deps, two.service, workspace, bot.projectRef, { workstreamId: bot.workstreamId, prUrl: change.prUrl });
  await drain([one, two]);
  expect(await run(change)).toEqual(imported);
  expect(runHeld(imported)).toBe(false);
  expect(runHeld({ ...imported, slots: [pick] })).toBe(true);
  await one.service.db.transaction(workspace, (tx) => schedulePass(tx, reopened, now, 0));
  await drain([one, two]);
  const active = (await run(reopened))!;
  expect(roster(active.slots)).toEqual([exact]);
  expect(active.retained).toEqual(imported.retained);
  await verdict(active.slots[0]!.taskId!, { resolved: [{ id: "M1", status: "fixed", why: "Checked the catch path and resource release." }],
    findings: [{ severity: "blocking", claim: "The second read can race with the close" }] });
  const settled = (await run(reopened))!;
  expect(settled.settled).toMatchObject([{ id: "M2" }]);
  if (amendmentContract) {
    const council = await one.service.db.transaction(workspace, (tx) => getCouncil(tx, reopened.changeId));
    expect(council?.snapshot?.findings).toContainEqual(expect.objectContaining({ state: "fixed", claim: "Leaked file handle" }));
    expect(council?.snapshot?.findings).toContainEqual(expect.objectContaining({ claim: note.claim }));
  }
}, TRAIN_TEST_MS);

import { afterAll, beforeAll, expect, test } from "bun:test";
import { answerLine, LeadRelay } from "fleetd/box/lead";
import { Masker } from "fleetd/box/mask";
import type { LeadCallFrame } from "fleetd/hub/lead_calls/types";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { handle } from "../../../fleetd/src/cli/agent_mcp/index.ts";
import type { Instance } from "../../src/instance.ts";
import { taskMessage } from "../../src/leads/steer.ts";
import { answer } from "../../src/leads/calls.ts";
import { runOf, saveRun, wait, type Run } from "../../src/train/plan.ts";
import { get } from "../../src/train/records.ts";
import { gateReady } from "../../src/train/reviews.ts";
import { database, instance, project, team, type TestDb, stopCluster } from "../harness.ts";

const pr = "https://github.com/acme/web/pull/42";
const headSha = "a".repeat(40);
const model = "gpt-6.3-astra";
const masked = "synthetic123456789";
const findings = [1, 2, 3].map((line) => ({
  severity: line === 2 ? "nonBlocking" : "blocking",
  path: `src/file${line}.ts`, line, endLine: line + 2, claim: `Missing result for case ${line}`,
  evidence: `case ${line}: ${'🧪"\\\n'.repeat(700)} token=${masked} end`,
  repro: { command: `bun test case${line}`, output: `failed ${line}: ${"界".repeat(3000)}`, test: `case ${line} ${"🧪".repeat(3500)} end ${line}` },
}));
let db: TestDb;
let one: Instance;
let two: Instance;
let workspace: string;
let other: string;

beforeAll(async () => {
  db = await database();
  workspace = await team(db, "first");
  other = await team(db, "second");
  one = await instance(db, "one");
  two = await instance(db, "two");
  const { projectRef, workstreamId } = await project(db, workspace, "machine", "bot");
  await project(db, workspace, "machine", "elsewhere");
  await project(db, other, "machine", "bot");
  for (const id of [workspace, other]) {
    await one.service.db.transaction(id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('machine', 'bot', 'lead', '', 1)`);
  }
  await one.service.db.transaction(workspace, async (tx) => {
    for (const [number, thread, kind, state] of [[1, "writer", "write", "running"], [2, "done", "review", "done"], [3, "peer", "review", "idle"], [4, "unrelated", "write", "running"], [5, "outside", "write", "running"]] as const) {
      const owner = thread === "outside" ? { ...projectRef, projectId: "elsewhere" } : projectRef;
      const task = { threadRef: { machineId: "machine", threadId: thread }, projectRef: owner, taskId: `T${number}`, workstreamId, kind, state, ...(kind === "review" ? { pr } : {}), ...(thread === "peer" ? { parked: { class: "usage_limit" } } : {}) };
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data)
        values (${number}, 'machine', ${owner.projectId}, ${workstreamId}, ${state}, ${thread}, ${task}::jsonb)`;
    }
    const change = { changeId: "X1", repo: "acme/web", prNumber: 42, prUrl: pr, taskId: "T1", projectRef, workstreamId, headSha, patchId: "patch", state: "reviewing" };
    await tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data)
      values (1, 'acme/web', 42, 'reviewing', 'machine', 'bot', 1, ${change}::jsonb)`;
    const run: Run = { patchId: "patch", headSha, earlier: [], slots: [
      { taskId: "T2", model, effort: "high", reportId: 1 }, { taskId: "T3", model: "claude-opus-5-5", effort: "high" },
    ] };
    wait(run.slots[1]!);
    await saveRun(tx, "X1", run, 1);
    for (const slot of run.slots) {
      await tx`insert into review_tasks (task_id, change_id, role, patch_id, head_sha, model) values (${slot.taskId!}, 'X1', 'reviewer', 'patch', ${headSha}, ${slot.model})`;
    }
    const verdict = { taskId: "T2", model, prHeadSha: headSha, summary: "Checked three cases against the reviewed head.", blocking: 2, nonBlocking: 1, findings };
    await tx`insert into review_verdicts (n, task_id, pr_key, sha, blocking, at_ms, data) values (1, 'T2', ${prKey(pr)}, ${headSha}, 2, 1, ${verdict}::jsonb)`;
    await tx`insert into review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking) values ('T2', ${headSha}, 'patch', 2, 1)`;
  });
});

afterAll(() => stopCluster(db, one, two));

let count = 0;
async function call(thread: string, args: Record<string, unknown>, id = workspace) {
  const service = (++count % 2 ? one : two).service;
  const relay = new LeadRelay();
  relay.attach(async (frame) => relay.resolve(await answer(service, id, "machine", frame as unknown as LeadCallFrame)), []);
  const message = { jsonrpc: "2.0", id: count, method: "tools/call", params: { name: "review_read", arguments: args } };
  const response = await handle(thread === "lead" ? "lead" : "worker", message, {
    thread, cwd: "/worktree", pwd: undefined, sock: "/unused",
    send: (_, frame) => answerLine(JSON.stringify(frame), { box: thread }, { relay, identify: () => ({ kind: "outside" }), maskFor: () => new Masker() }),
  });
  const result = response!.result as { content: { text: string }[]; isError: boolean };
  const text = result.content[0]!.text;
  if (result.isError) throw new Error(text);
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(8192);
  expect(text).not.toContain(masked);
  return JSON.parse(text);
}

const state = () => two.service.db.transaction(workspace, async (tx) => ({
  run: await runOf(tx, "X1"), ready: await gateReady(tx, (await get(tx, "X1"))!),
  handoffs: await tx`select change_id from train_findings_unsent`,
}));

type Entry = { kind: string; item: string; taskId?: string; incomplete?: boolean };

async function entries(thread: string, args: Record<string, unknown>) {
  const all: Entry[] = [];
  let page = await call(thread, args);
  for (;;) {
    expect(page.index).toBeArray();
    all.push(...page.index);
    if (!page.nextCall) break;
    expect(all.length).toBeLessThan(100);
    page = await call(thread, page.nextCall);
  }
  expect(new Set(all.map(({ item }) => item)).size).toBe(all.length);
  return all;
}

async function detail(thread: string, item: string) {
  let page = await call(thread, { pr, item });
  if (page.value) return page.value;
  let parts = "";
  for (;;) {
    expect(page.item).toBe(item);
    expect(page.part).toBeString();
    parts += page.part;
    if (!page.nextCall) break;
    expect(parts.length).toBeLessThan(100_000);
    page = await call(thread, page.nextCall);
  }
  return JSON.parse(parts);
}

test("a lead asking a finished reviewer gets directions to its evidence and leaves the verdict and task alone", async () => {
  const before = await state();
  const caller = { projectRef: { machineId: "machine", projectId: "bot" }, agent: { kind: "lead" as const }, by: "lead:machine/bot" };
  const error = await taskMessage(one.service, workspace, caller, { taskId: "T2", message: "What did you see?" }).catch(e => e);
  expect(await db.admin`select state, pending_message from tasks where team_id = ${workspace} and n = 2`).toEqual([{ state: "done", pending_message: null }]);
  expect(error).toMatchObject({ message: expect.stringMatching(/finished.*can't/i), fix: expect.stringMatching(/review_read.*new read agent/) });
  expect(await state()).toEqual(before);
  expect((await entries("lead", { pr })).filter(entry => entry.kind === "finding")).toHaveLength(3);
});

test("each page rechecks the caller, including a copied continuation and the lead's decision", async () => {
  await one.service.db.transaction(workspace, async (tx) => {
    const run = (await runOf(tx, "X1"))!;
    const slot = run.slots[1]!;
    delete slot.waiting;
    slot.failure = "Review failed without a verdict.";
    run.pending = { kind: "failure", why: slot.failure, request: "request-1" };
    await saveRun(tx, "X1", run, 2);
  });
  const before = await state();
  const all = await entries("lead", { pr });
  const item = all.find((entry) => entry.kind === "finding")!.item;
  const decision = all.find((entry) => entry.kind === "decision")!.item;
  expect(await detail("lead", decision)).toMatchObject({ request: "request-1", headSha });
  expect((await entries("writer", { pr })).some((entry) => entry.kind === "decision")).toBe(false);
  const { nextCall } = await call("lead", { pr, item });
  expect(nextCall.cursor).toBeString();
  expect(await call("peer", { pr })).toMatchObject({ prs: [{ pr, reviews: [], open: [] }] });
  for (const args of [{ pr, index: true }, { pr, item }, nextCall]) {
    await expect(call("peer", args)).rejects.toThrow();
    await expect(call("outside", args)).rejects.toThrow();
    await expect(call("lead", args, other)).rejects.toThrow();
  }
  await expect(call("writer", { pr, item: decision })).rejects.toThrow();
  await expect(call("writer", { pr, cursor: "invalid" })).rejects.toThrow();
  await expect(call("lead", { pr, item: "invalid" })).rejects.toThrow();
  expect(await call("unrelated", {})).toMatchObject({ prs: [] });
  // Its item says which PR it is of, so an agent needn't name the PR again: it reads what it may read with it.
  expect(await call("unrelated", { item })).toMatchObject({ kind: "finding", item });
  await expect(call("outside", { item })).rejects.toThrow();
  expect((await entries("unrelated", { pr })).filter((entry) => entry.kind === "finding")).toHaveLength(3);
  expect(await state()).toEqual(before);
});

test("a manual reviewer with a recorded verdict stays done when its lead asks a question", async () => {
  const projectRef = { machineId: "machine", projectId: "bot" };
  const taskId = "T6";
  const verdict = { taskId, model, prHeadSha: headSha, summary: "Checked the change.", blocking: 0, nonBlocking: 0, findings: [] };
  await one.service.db.transaction(workspace, async tx => {
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data)
      select 6, machine_id, project_id, workstream_id, state, 'manual', data || ${{ taskId, threadRef: { machineId: "machine", threadId: "manual" } }}::jsonb from tasks where n = 2`;
    await tx`insert into review_verdicts (n, task_id, pr_key, sha, blocking, at_ms, data) values (2, ${taskId}, ${prKey(pr)}, ${headSha}, 0, 2, ${verdict}::jsonb)`;
  });
  const caller = { projectRef, agent: { kind: "lead" as const }, by: "lead:machine/bot" };
  const error = await taskMessage(one.service, workspace, caller, { taskId, message: "What did you see?" }).catch(e => e);
  expect(await db.admin`select state, pending_message from tasks where team_id = ${workspace} and n = 6`).toEqual([{ state: "done", pending_message: null }]);
  expect(error).toMatchObject({ message: expect.stringMatching(/finished.*can't/i), fix: expect.stringMatching(/review_read.*new read agent/) });
  expect((await db.admin`select data from review_verdicts where team_id = ${workspace} and task_id = ${taskId}`)[0]?.data).toEqual(verdict);
});

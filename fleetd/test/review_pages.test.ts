import { expect, test } from "bun:test";
import { handle } from "../src/cli/agent_mcp/index.ts";
import { rustJson } from "../src/cli/agent_mcp/json.ts";
import { toolResult, type ToolResult } from "../src/cli/agent_mcp/results.ts";
import { leadCalls, type LeadCallFrame } from "../src/hub/lead_calls/index.ts";
import type { Run } from "../src/hub/reviews/plan.ts";
import { latest } from "../src/hub/reviews/read.ts";
import { runOf, saveRun } from "../src/hub/reviews/run.ts";
import { prKey, type ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import { AT, kit, project } from "./work-kit.ts";

const pr = "https://github.com/acme/storefront/pull/42";
const projectRef = { machineId: "devbox", projectId: "storefront" };
const headSha = "a".repeat(40);
const patchId = "b".repeat(40);
const cap = 8192;
type Row = { kind: string; item: string; claim?: string };
const findings: ReviewFinding[] = [1, 2, 3].map(line => ({
  severity: line === 3 ? "nonBlocking" : "blocking", path: "sales/账.ts", line, endLine: line + 1,
  claim: `wrong total ${line}`, evidence: '🧮\n"\\\u0001'.repeat(650),
  repro: { command: `bun test case${line}`, output: `failure-${line}: ${"界".repeat(3900)}`, test: `case-${line}: ${"🌕".repeat(3900)}` },
}));

function lab() {
  const { hub } = kit();
  const { conn } = hub.db;
  const { workspaceRoot } = project(hub, projectRef);
  const other = { ...projectRef, projectId: "bakery" };
  const bakery = project(hub, other);
  const changes = new ChangeRecords(hub.db);
  const change = changes.create({ changeId: "", projectRef, repo: "acme/storefront", prUrl: pr, prNumber: 42, branch: "sales",
    workstreamId: "W1", taskId: "T1", after: [], createdAt: AT, updatedAt: AT, state: "reviewing", reviews: [], headSha, patchId });
  const run: Run = { patchId, headSha, earlier: [], slots: [
    { model: "claude-opus-5-5", effort: "high", taskId: "T2", reportId: 1 },
    { model: "gpt-6.3-astra", effort: "high", taskId: "T3", waiting: "Waiting on a usage limit" },
  ], pending: { kind: "failure", why: "Waiting on a usage limit", request: "retry-one" } };
  const save = () => saveRun(conn, change.changeId, run, 0);
  save();
  for (const [number, kind] of [[1, "write"], [2, "review"], [3, "review"], [4, "write"]] as const) {
    const task = { taskId: `T${number}`, projectRef, workstreamId: "W1", kind, state: "running", title: "Sales", pr: number === 4 ? undefined : pr };
    conn.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (?, ?, ?, 'W1', 'running', ?)")
      .run(number, projectRef.machineId, projectRef.projectId, JSON.stringify(task));
  }
  const report = (taskId: string, items: ReviewFinding[]) => {
    const blocking = items.filter(item => item.severity === "blocking").length;
    const verdict = { taskId, prHeadSha: headSha, blocking, nonBlocking: items.length - blocking, summary: "Checked sales totals with the focused test cases.", findings: items };
    conn.query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, ?, ?, ?, 0, ?)")
      .run(taskId, prKey(pr), headSha, blocking, JSON.stringify(verdict));
  };
  registerLeadCalls(hub);
  const calls = leadCalls(hub);
  calls.setDirectory({ agentOf: ({ threadId }) => ({ projectRef: threadId === "other" ? other : projectRef,
    agent: threadId.startsWith("T") ? { kind: "task", taskId: threadId } : { kind: "lead" } }) });
  const call = async (thread: string, args: object = { pr }, legacy = false) => {
    const answer = await handle(thread.startsWith("T") ? "worker" : "lead", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "review_read", arguments: args },
    }, { thread, cwd: thread === "other" ? bakery.workspaceRoot : workspaceRoot, sock: "/unused", pwd: undefined,
      send: async (_, frame) => legacy ? { result: { prs: [] } } : calls.answer(projectRef.machineId, frame as LeadCallFrame) });
    const result = answer!.result as ToolResult;
    const text = result.content[0]!.text as string;
    if (result.isError) throw new Error(text);
    expect(Buffer.byteLength(rustJson(answer))).toBeLessThan(cap);
    return JSON.parse(text);
  };
  const legacy = () => toolResult({ result: { op: "review_read", prs: [{ pr, reviews: latest(hub.db, pr, { run }), open: [] }] } });
  const writes = () => conn.query("SELECT total_changes() AS writes").get();
  return { call, report, run, save, change, changes, legacy, writes, conn, stored: () => runOf(conn, change.changeId) };
}

test("the legacy tool text loses the middle reproduction under a simulated 8 KiB client cap", () => {
  const { report, legacy } = lab();
  report("T2", findings);
  const bytes = Buffer.from(legacy().content[0]!.text as string);
  expect(bytes.includes("failure-2")).toBe(true);
  expect(Buffer.concat([bytes.subarray(0, cap / 2), bytes.subarray(-cap / 2)]).includes("failure-2")).toBe(false);
});

for (const thread of ["lead", "T1"]) {
  test(`${thread}: every submitted reproduction before adjudication, including escaped and multibyte text`, async () => {
    const { call, report, stored, run, writes } = lab();
    report("T2", findings);
    const before = writes();
    const page = await call(thread);
    expect(page.next).toContain("review_read");
    expect(page.next).toContain("item");
    const rows = page.index.filter((row: Row) => row.kind === "finding") as Row[];
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map(row => row.item)).size).toBe(3);
    expect(page.index.find((row: Row) => row.kind === "decision")?.decision?.request).toBe(thread === "lead" ? run.pending!.request : undefined);
    for (const [position, row] of rows.entries()) {
      expect(row).toMatchObject({ taskId: "T2", pr, headSha, submitted: 1, assigned: 2, incomplete: true, repro: true });
      const { item } = row;
      let chunk = await call(thread, { pr, item });
      let joined = "";
      const seen = new Set<string>();
      for (;;) {
        expect(chunk.item).toBe(item);
        expect(chunk.part.length).toBeGreaterThan(0);
        expect(chunk.part).not.toMatch(/[\ud800-\udfff]/u);
        joined += chunk.part;
        if (!chunk.nextCall) break;
        expect(chunk.nextCall.pr).toBe(pr);
        expect(seen.has(chunk.nextCall.cursor)).toBe(false);
        seen.add(chunk.nextCall.cursor);
        chunk = await call(thread, chunk.nextCall);
      }
      expect(seen.size).toBeGreaterThan(0);
      expect(JSON.parse(joined)).toEqual({ ...findings[position], ...(position < 2 ? { counts: true, why: "reviewer" } : {}) });
    }
    expect(stored()).toEqual(run);
    expect(writes()).toEqual(before);
  });
}

test("binding the submitted verdict preserves its item and in-progress reproduction", async () => {
  const { call, report, run, save } = lab();
  delete run.slots[0]!.reportId;
  save();
  report("T2", findings);
  const submitted = await call("lead");
  const { item } = submitted.index.find((row: Row) => row.kind === "finding");
  const first = await call("T1", { pr, item });
  const second = await call("T1", first.nextCall);
  run.slots[0]!.reportId = 1;
  save();
  expect(await call("lead")).toEqual(submitted);
  expect(await call("T1", { pr, item })).toEqual(first);
  expect(await call("T1", first.nextCall)).toEqual(second);
});

test("a failed slot keeps its submitted evidence readable without settling the round", async () => {
  const { call, report, run, save, stored } = lab();
  report("T2", findings);
  const { item } = (await call("lead")).index.find((row: Row) => row.kind === "finding");
  const first = await call("lead", { pr, item });
  run.slots[0]!.failure = "Reviewer cancelled after submission";
  save();
  for (const thread of ["lead", "T1"]) {
    expect((await call(thread, { pr, index: true })).index).toContainEqual(expect.objectContaining({ kind: "finding", item, incomplete: true }));
    expect(await call(thread, { pr, item })).toEqual(first);
  }
  expect((await call("T3")).prs[0]).toMatchObject({ reviews: [], open: [] });
  expect(stored()).toEqual(run);
});

test("index pages do not skip duplicates or silently advance across a new report or head", async () => {
  const { report, call, change, changes, run, save } = lab();
  const repeated = Array.from({ length: 50 }, () => ({ severity: "blocking" as const, claim: "same claim", evidence: "界".repeat(4000) }));
  report("T2", repeated);
  const first = await call("T1", { pr, index: true });
  expect(first.nextCall).toBeDefined();
  let page = first;
  const rows: Row[] = [];
  for (;;) {
    rows.push(...page.index.filter((row: Row) => row.kind === "finding"));
    expect(rows.length).toBeLessThanOrEqual(50);
    if (!page.nextCall) break;
    page = await call("T1", page.nextCall);
  }
  expect(new Set(rows.map(row => row.item)).size).toBe(50);
  const item = rows[0]!.item;
  const detail = await call("T1", { pr, item });
  await expect(call("other", detail.nextCall)).rejects.toThrow("not one of");
  await expect(call("other", { pr, item })).rejects.toThrow("not one of");
  await expect(call("T1", { pr, cursor: first.nextCall.cursor + "0" })).rejects.toThrow("stale");
  report("T3", []);
  run.slots[1]!.reportId = 2;
  delete run.slots[1]!.waiting;
  delete run.pending;
  run.settled = [{ bucket: "must", id: "M1", claim: "same claim", why: "reviewer", by: "reviewer" }];
  save();
  await expect(call("T1", first.nextCall)).rejects.toThrow("stale");
  expect(await call("T1", { pr, item })).toEqual(detail);
  changes.put({ ...change, headSha: "c".repeat(40) });
  await expect(call("T1", detail.nextCall)).rejects.toThrow("stale");
  await expect(call("T1", { pr, item })).rejects.toThrow("stale");
});

test("short reads, redaction, independent reviewers and lead-only decisions survive selection", async () => {
  const { report, call } = lab();
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  report("T2", [{ severity: "blocking", claim: secret, evidence: secret, repro: { command: secret, output: secret, test: secret } }]);
  expect((await call("lead")).prs[0]).toMatchObject({ decision: { request: "retry-one" }, open: [], incomplete: true });
  expect((await call("T1")).prs[0].decision).toBeUndefined();
  const page = await call("lead", { pr, index: true });
  expect(JSON.stringify(page)).not.toContain(secret);
  const item = page.index.find((row: Row) => row.kind === "finding").item;
  const decision = page.index.find((row: Row) => row.kind === "decision").item;
  expect((await call("T1", { pr, item })).value).toMatchObject({ claim: "[secret]", evidence: "[secret]",
    repro: { command: "[secret]", output: "[secret]", test: "[secret]" } });
  expect((await call("lead", { pr, item: decision })).value.request).toBe("retry-one");
  await expect(call("T1", { pr, item: decision })).rejects.toThrow("stale");
  expect((await call("T3")).prs[0]).toMatchObject({ reviews: [], open: [] });
  for (const args of [{ pr, index: true }, { pr, item }, { pr, cursor: "x" }]) {
    await expect(call("T3", args)).rejects.toThrow("independently");
  }
  await expect(call("T4", { item })).rejects.toThrow("stale");
  await expect(call("T1", { pr: "99", item })).rejects.toThrow("not one of");
  await expect(call("T1", { pr, item, index: true })).rejects.toThrow("one of");
  await expect(call("T1", { pr, item }, true)).rejects.toThrow("does not support review pages");
});

test("the queue index keeps open IDs and people's reviews distinct from submissions", async () => {
  const { call, report, run, save, conn } = lab();
  report("T2", findings);
  run.earlier = [{ id: "M1", bucket: "must", by: "reviewer", claim: "earlier claim", why: "reviewer", evidence: "trace" }];
  save();
  const person = { by: "ada", kind: "changes", url: pr, said: [{ by: "ada", text: "please update" }] };
  conn.query("INSERT INTO review_people (pr_key, read_ms, data) VALUES (?, 0, ?)").run(prKey(pr), JSON.stringify([person]));
  const { index } = await call("lead", {});
  const open = index.find((row: Row) => row.kind === "open");
  expect(open.id).toBe("M1");
  expect((await call("lead", { item: open.item })).value).toEqual(run.earlier[0]);
  expect((await call("lead", { item: index.find((row: Row) => row.kind === "people").item })).value).toEqual(person);
  expect((await call("T3")).prs[0]).toEqual({ pr, reviews: [], open: run.earlier, people: [person] });
});

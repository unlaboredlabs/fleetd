// The checklist.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { answer } from "../src/hub/checklist/calls.ts";
import { apply, digestLines, read } from "../src/hub/checklist/index.ts";
import { STALE_MS, STALE_SHOWN } from "../src/hub/checklist/list.ts";
import { Requests } from "../src/hub/approvals/store.ts";
import { DIGEST_MAX_CHARS, renderLeadDigest } from "../src/hub/leads/digest.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { tasks } from "../src/hub/tasks/index.ts";
import { waitCi } from "../src/hub/tasks/ci_wait.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ChecklistGetOutput, TodoItem } from "../src/shared/contracts.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import { events } from "../src/hub/store/events.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { workstream } from "./work-kit.ts";

const lead: LeadCaller = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } };
const call = (body: Record<string, unknown>) => ({ op: "checklist", ...body }) as LeadCall;
const shape = (items: unknown) => (items as { id: number; state: string; text: string }[]).map((i) => [i.id, i.state, i.text]);

const full = () => Array.from({ length: 49 }, (_, index) => ({ text: `Other ${index}`, state: index < 26 ? "done" as const : "todo" as const }));

test("a missed tick survives close and a busy digest until the lead confirms the outcome", async () => {
  const { hub, clock, done } = testHub();
  try {
    const order = workstream(hub, PROJECT, "Forty runs");
    const link = { workstreamId: order.workstreamId };
    const { list } = apply(hub.db, PROJECT, { items: [...full(), { text: order.title, state: "doing", link }] }, clock.ms);
    clock.ms += 60_000;
    const closed = await workstreams(hub).close(PROJECT, order.workstreamId, "Report delivered, 40 of 40", lead.by);
    expect(closed.next).toContain("50 todo: Verify: Forty runs");
    const busy = () => renderLeadDigest({
      projectRef: PROJECT, title: "Bench", at: new Date(clock.ms).toISOString(), openRequests: [], decisions: [], facts: new Map(),
      workstreams: Array.from({ length: 12 }, (_, index) => ({ ...order, title: `Sibling ${index}`, workstreamId: `W${index + 2}`,
        brief: { goal: "Active", why: "Compare", constraints: [], pointers: [], doneWhen: Array(12).fill("outcome ".repeat(16)) } })),
      tasks: Array(20).fill("agent ".repeat(20)), train: Array(10).fill("change ".repeat(14)),
      checklist: digestLines(hub, PROJECT, clock.ms)!,
    });
    expect(busy().length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(busy()).toContain("50 todo: Verify: Forty runs");
    expect(read(hub.db, PROJECT)).toEqual(list);
    expect(() => answer(hub, lead, call({ items: [{ id: 50, state: "done" }, { id: 51, state: "done" }] }))).toThrow("No item 51");
    expect(busy()).toContain("50 todo: Verify: Forty runs");
    answer(hub, lead, call({ items: [{ id: 50, state: "done" }] }));
    expect(busy()).not.toContain("Forty runs");
    const after = read(hub.db, PROJECT).items;
    expect(after.at(-1)?.state).toBe("done");
    expect(after.slice(0, -1)).toEqual(list.items.slice(0, -1));
  } finally { done(); }
});

test("old closed orders and ended tasks need review, not automatic completion; waits and active links do not", () => {
  const { hub, clock, done } = testHub();
  try {
    const closed = workstream(hub, PROJECT, "Dropped", "stopped");
    const waiting = workstream(hub, PROJECT, "Waiting");
    const active = workstream(hub, PROJECT, "Active");
    const createdAt = new Date(clock.ms).toISOString();
    new Requests(hub.db).create({ projectRef: PROJECT, workstreamId: waiting.workstreamId, kind: "approval", text: "Publish?", at: createdAt, atMs: clock.ms,
      permission: { requestId: "publish", threadId: "review", toolName: "publish", summary: "Publish the report" } });
    const task = (state: "done" | "running", workstreamId = active.workstreamId) => TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: PROJECT, workstreamId, kind: "write", state, title: "Benchmark", prompt: "", attempt: 1, createdAt,
    }).taskId;
    const ci = task("done");
    hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)").run(ci, "https://github.com/acme/app/pull/7", clock.ms);
    const monitor = TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: PROJECT, workstreamId: active.workstreamId, kind: "read", state: "done", title: "Watching", prompt: "", attempt: 1, createdAt,
      threadRef: { machineId: PROJECT.machineId, threadId: "watch" },
    });
    store(hub).threadUpsert({ thread: {
      ...PROJECT, threadId: "watch", title: "Watching", status: "completed", headline: "", latestMessageTail: "", stale: false,
      asOf: createdAt, lastProgressAt: createdAt, watchingUntil: new Date(clock.ms + STALE_MS + 1).toISOString(),
    } });
    const { list } = apply(hub.db, PROJECT, { items: [
      { text: "Dropped", link: { workstreamId: closed.workstreamId } },
      { text: "Results", link: { taskId: task("done") } },
      { text: "Approval", link: { workstreamId: waiting.workstreamId } },
      { text: "Decision", link: { taskId: task("done", waiting.workstreamId) } },
      { text: "Checks", link: { taskId: ci } },
      { text: "Watching", link: { taskId: monitor.taskId } },
      { text: "Mixed", link: { workstreamId: closed.workstreamId, taskId: task("running") } },
    ].map(item => ({ ...item, state: "doing" })) }, clock.ms);
    const reminders = () => digestLines(hub, PROJECT, clock.ms)?.filter(line => /reconcile|nothing running/i.test(line)).join("\n");
    expect(reminders()).toContain("Dropped");
    expect(reminders()).toContain("Results");
    clock.ms += STALE_MS;
    expect(reminders()).not.toMatch(/Approval|Decision|Checks|Watching|Mixed/);
    clock.ms++;
    expect(reminders()).toContain("Watching");
    expect(read(hub.db, PROJECT)).toEqual(list);
  } finally { done(); }
});

test("an agent question protects both order and task links only while the order can accept an answer", async () => {
  const { hub, clock, done } = testHub();
  try {
    const { workstreamId } = workstream(hub, PROJECT, "Scope");
    const { taskId } = TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: PROJECT, workstreamId, kind: "write", state: "done", title: "Scope", prompt: "", attempt: 1, createdAt: new Date(clock.ms).toISOString(),
    });
    hub.db.conn.query("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, ?, ?, ?)").run(taskId, "scope", clock.ms, "Scope?");
    apply(hub.db, PROJECT, { items: [
      { text: "Order", state: "doing", link: { workstreamId } },
      { text: "Task", state: "doing", link: { taskId } },
      { text: "Both", state: "doing", link: { workstreamId, taskId } },
    ] }, clock.ms);
    clock.ms += STALE_MS;
    const digest = () => digestLines(hub, PROJECT, clock.ms)!.join("\n");
    expect(digest()).not.toContain("Reconcile");
    const closed = await workstreams(hub).close(PROJECT, workstreamId, "Stopped", lead.by);
    clock.ms += STALE_MS;
    for (const text of [closed.next, digest()]) {
      expect(text).toContain("Reconcile 1 todo: Verify: Order");
      expect(text.match(/- Reconcile \d+ doing/g)).toHaveLength(2);
    }
  } finally { done(); }
});

test("a dependency PR without a train entry stays live only during this project's wait for that PR", () => {
  const { hub, clock, done } = testHub();
  try {
    const pr = "https://github.com/acme/app/pull/42";
    apply(hub.db, PROJECT, { items: [{ text: "Upstream", state: "doing", link: { pr } }] }, clock.ms);
    clock.ms += STALE_MS;
    const arm = (projectRef: typeof PROJECT, url: string) => {
      const { workstreamId } = workstream(hub, projectRef, "Publish");
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef, workstreamId, kind: "write", state: "done", title: "Publish", prompt: "", attempt: 1,
        pr: "https://github.com/acme/app/pull/43", createdAt: new Date(clock.ms).toISOString(),
      });
      waitCi(tasks(hub), hub.db.conn, clock.ms, taskId, url, true);
      return taskId;
    };
    const digest = () => digestLines(hub, PROJECT, clock.ms)!.join("\n");
    arm({ ...PROJECT, projectId: "other" }, pr);
    arm(PROJECT, `${pr}0`);
    expect(digest()).toContain("nothing running");
    const taskId = arm(PROJECT, pr);
    expect(digest()).not.toContain("nothing running");
    hub.db.conn.query("DELETE FROM ci_waits WHERE task_id = ?").run(taskId);
    expect(digest()).toContain("nothing running");
  } finally { done(); }
});

test("a terminal PR or cancelled agent warrants review, not a tick; edited and cleared items stay off the reminder", async () => {
  const { hub, clock, done } = testHub();
  try {
    const { workstreamId } = workstream(hub, PROJECT, "Report");
    const createdAt = new Date(clock.ms).toISOString();
    const pr = "https://github.com/acme/app/pull/7";
    const changes = new ChangeRecords(hub.db);
    const change = changes.create({
      changeId: "", branch: "report", createdAt, updatedAt: createdAt, headSha: "a".repeat(40), prNumber: 7, prUrl: pr,
      projectRef: PROJECT, repo: "acme/app", reviews: [], state: "ci", workstreamId,
    });
    const { taskId } = TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: PROJECT, workstreamId, kind: "write", state: "cancelled", title: "Publish", prompt: "", attempt: 1, createdAt,
    });
    apply(hub.db, PROJECT, { items: [
      { text: "Roll out", state: "doing", link: { pr } },
      { text: "Publish", state: "doing", link: { taskId } },
      { text: "Untracked", state: "doing", link: { pr: `${pr}0` } },
      { text: "Edited", link: { workstreamId } },
      { text: "Cleared", link: { workstreamId } },
    ] }, clock.ms);
    const reminders = () => digestLines(hub, PROJECT, clock.ms)?.filter((line) => line.startsWith("- Reconcile")).join("\n");
    expect(reminders()).toContain("Publish");
    expect(reminders()).not.toMatch(/Roll out|Untracked/);
    changes.put({ ...change, state: "merged" });
    expect(reminders()).toContain("Roll out");
    const { list } = apply(hub.db, PROJECT, { items: [{ id: 4, link: {} }, { id: 5, remove: true }] }, clock.ms);
    const closed = await workstreams(hub).close(PROJECT, workstreamId, "Stopped after the first part", lead.by);
    expect(closed.next).toContain("1 doing: Roll out");
    expect(closed.next).toContain("2 doing: Publish");
    expect(closed.next).not.toMatch(/Untracked|Edited|Cleared/);
    expect(read(hub.db, PROJECT)).toEqual(list);
  } finally { done(); }
});

test("at fifty unresolved outcomes the close and digest bound detail but keep all IDs actionable", async () => {
  const { hub, clock, done } = testHub();
  try {
    const { workstreamId } = workstream(hub, PROJECT, "Paused");
    apply(hub.db, PROJECT, { items: Array.from({ length: 50 }, () => ({ text: "Outcome ".repeat(25), link: { workstreamId } })) }, clock.ms);
    const closed = await workstreams(hub).close(PROJECT, workstreamId, "Stopping", lead.by);
    for (const text of [closed.next, digestLines(hub, PROJECT, clock.ms)!.join("\n")]) {
      expect(text.match(/- Reconcile/g)).toHaveLength(STALE_SHOWN);
      expect(text).toContain("49, 50");
      expect(text.length).toBeLessThan(3000);
    }
  } finally { done(); }
});

test("get, remove and the lead's reply show all open items plus recent completions without losing older history", async () => {
  const { hub, clock, done } = testHub();
  try {
    const tools = new Registry();
    registerAll(tools);
    const view = async (ids?: number[]) => {
      const result = await tools.call(hub, caller("operate", true), ids ? "checklist_remove" : "checklist_get", { projectRef: PROJECT, ids });
      if ("error" in result) throw new Error(JSON.stringify(result.error));
      return result.output as ChecklistGetOutput;
    };
    const edit = (items: unknown[]) => answer(hub, lead, call({ items }));
    edit(Array(50).fill({ text: "Past", state: "done" }));
    clock.ms++;
    edit(Array(50).fill({ text: "Current" }));
    clock.ms++;
    const reply = edit([{ id: 1, text: "Recent" }, { id: 51, state: "done" }, { id: 52, state: "done" }]);
    expect(reply.truncated).toBe(true);
    expect((reply.items as TodoItem[]).length).toBe(50);
    expect(reply.doneIds).toBeUndefined();
    const before = read(hub.db, PROJECT);
    expect(() => answer(hub, lead, call({ replace: true, items: [] }))).toThrow("hidden completions");
    expect(read(hub.db, PROJECT)).toEqual(before);
    const shown = await view();
    expect(shown.truncated).toBe(true);
    expect(shown.next).toContain("2 of 52 done");
    expect(shown.items.slice(0, 48)).toEqual(before.items.slice(52));
    expect(shown.items.slice(48).map((entry) => entry.id)).toEqual([52, 51]);
    const after = await view([51, 52]);
    expect(after.truncated).toBe(true);
    expect(after.items.slice(48).map((entry) => entry.id)).toEqual([1, 50]);
    expect(read(hub.db, PROJECT).items).toEqual(before.items.filter((entry) => ![51, 52].includes(entry.id)));
  } finally { done(); }
});

test("completed history costs no open slots; edits that exceed fifty open items are atomic", () => {
  const { hub, clock, done } = testHub();
  try {
    const edit = (items: unknown[]) => answer(hub, lead, call({ items }));
    edit([...full(), { text: "Benchmark", state: "doing" }]);
    const original = read(hub.db, PROJECT).items;
    edit([{ text: "New" }]);
    expect(read(hub.db, PROJECT).items.slice(0, 50)).toEqual(original);
    edit(Array(25).fill({ text: "Current" }));
    const before = read(hub.db, PROJECT);
    expect(() => edit([{ id: 1, state: "doing" }])).toThrow("50 open");
    expect(read(hub.db, PROJECT)).toEqual(before);
    edit([{ id: 1, state: "doing" }, { id: 51, state: "done" }]);
    expect(read(hub.db, PROJECT).nextId).toBe(77);
  } finally { done(); }
});

test("the lead sets and updates its bot's list and the app reads it", async () => {
  const { hub, done } = testHub(Date.parse("2026-10-14T17:46:40Z"));
  const tools = new Registry();
  registerAll(tools);
  const get = async () => ((await tools.call(hub, caller("read"), "checklist_get", { projectRef: PROJECT })) as { output: Record<string, unknown> }).output;
  const empty = await get();
  expect(empty.items).toEqual([]);
  expect(empty.updatedAt).toBeUndefined();
  expect(String(empty.next)).toContain("lead keeps this list");

  const out = answer(
    hub,
    lead,
    call({
      items: [
        { text: "Receipts in the shop's time zone", link: { workstreamId: "W3" } },
        { text: "Dark mode", state: "doing" },
        { text: "Release notes" },
      ],
    }),
  );
  expect(shape(out.items)).toEqual([
    [1, "todo", "Receipts in the shop's time zone"],
    [2, "doing", "Dark mode"],
    [3, "todo", "Release notes"],
  ]);
  answer(
    hub,
    lead,
    call({
      items: [
        { id: 2, state: "done", link: { pr: "https://github.com/acme/storefront/pull/11" } },
        { id: 3, remove: true },
        { text: "Ship it", state: "todo" },
      ],
    }),
  );
  const list = await get();
  expect(shape(list.items)).toEqual([
    [1, "todo", "Receipts in the shop's time zone"],
    [2, "done", "Dark mode"],
    [4, "todo", "Ship it"],
  ]);
  expect(list.updatedAt).toBe("2026-10-14T17:46:40.000Z");
  const changes = () => events(hub).page(0).events.filter((e) => e.type === "checklist.changed");
  expect(changes().length).toBe(2);
  expect(changes()[1]).toMatchObject({ summary: "checklist: 1 of 3 done", data: { done: 1, total: 3, by: "lead:lab-a/p1" } });
  const same = answer(hub, lead, call({ items: [{ id: 2, state: "done" }] }));
  expect(String(same.next)).toStartWith("No change");
  expect(changes().length).toBe(2);
  expect(() => answer(hub, lead, call({ items: [{ id: 9, state: "done" }] }))).toThrow("No item 9");
  done();
});

test("a person takes items off; an agent key may not", async () => {
  const { hub, done } = testHub();
  const tools = new Registry();
  registerAll(tools);
  answer(hub, lead, call({ items: [{ text: "a" }, { text: "b", state: "done" }] }));
  const refused = await tools.call(hub, caller("operate"), "checklist_remove", { projectRef: PROJECT, ids: [2] });
  expect(refused).toMatchObject({ error: { kind: "tool", error: { code: "forbidden" } } });
  const removed = (await tools.call(hub, caller("operate", true), "checklist_remove", { projectRef: PROJECT, ids: [2] })) as {
    output: { items: unknown };
  };
  expect(shape(removed.output.items)).toEqual([[1, "todo", "a"]]);
  const last = events(hub).page(0).events.filter((e) => e.type === "checklist.changed").at(-1);
  expect(last?.data).toMatchObject({ by: "human:Ada's phone", done: 0, total: 1 });
  done();
});


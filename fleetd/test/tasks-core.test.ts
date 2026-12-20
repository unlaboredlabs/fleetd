// The tasks core (recovery, breaker, ci_wait and their tests): spawn, start,
// queue, end, recovery, PR lookups, message, cancel, caps and CI waits, against fake ports.
import { expect, test } from "bun:test";
import { rows } from "../src/hub/agents/index.ts";
import { row } from "../src/hub/agents/sort.ts";
import { chat } from "../src/hub/chat/index.ts";
import { apply as checklistApply, read as checklistRead } from "../src/hub/checklist/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { decodeFrame } from "../src/hub/lead_calls/decode.ts";
import { registerLeadCalls } from "../src/hub/leads/calls.ts";
import { capHooks, setCaps } from "../src/hub/slots/cap.ts";
import { Slots, slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { pollCiWaits, summary, targetOf } from "../src/hub/tasks/ci_wait.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { PortError, type TaskPorts } from "../src/hub/tasks/ports.ts";
import { ToolError } from "../src/shared/errors.ts";
import type { HubEventType, Steer, Task } from "../src/shared/contracts.ts";
import * as steerStore from "../src/hub/steer/store.ts";
import { onReceipt, send, steerTasks, takeHeld } from "../src/hub/steer/index.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";
import { key } from "./work-kit.ts";
import { KEY_GONE_MARK } from "../src/shared/sessions.ts";

const typesOf = (k: ReturnType<typeof tasksKit>, type: HubEventType) => events(k.hub).page(0, [type]).events;

test("a self-hosted hub refuses hosted placement instead of using an available local slot", async () => {
  const k = tasksKit();
  const lead = { ...k.lead, agent: { kind: "lead" as const } };
  const call = { op: "task_spawn" as const, workstreamId: "W1", title: "Check the browser", kind: "read", prompt: "Run the benchmark" };
  const spawn = (placement?: string) => decodeFrame({ id: "spawn", cwd: "/work", call: { ...call, placement } }).call;
  expect(() => spawn("devbox")).toThrow("unknown variant");
  await expect(leadCall(k.hub, k.t, lead, spawn("hosted"))).rejects.toThrow("self-hosted hub");
  expect(k.ports.launches).toHaveLength(0);
  const { task } = await leadCall(k.hub, k.t, lead, spawn());
  expect(task).toMatchObject({ taskId: "T1", threadRef: { machineId: P.machineId } });
});

test("the hub validates size and reports when the agent uses the workspace's own machine", async () => {
  const kit = tasksKit();
  const lead = { ...kit.lead, agent: { kind: "lead" as const } };
  const spawn = (size: string) => decodeFrame({ id: "spawn", cwd: "/work", call: { op: "task_spawn", workstreamId: "W1", title: "Tests", kind: "read", prompt: "Test", size, fresh: true } }).call;
  expect(() => spawn("3/6")).toThrow("unknown variant");
  const call = spawn("8/16");
  expect(call.size).toBe("8/16");
  expect(call.fresh).toBe(true);
  const { task, next } = await leadCall(kit.hub, kit.t, lead, call);
  expect(next).toContain("8/16");
  expect(next).toContain("fresh");
  expect(next).toContain("ignored");
  expect(task).not.toHaveProperty("size");
  expect(task).not.toHaveProperty("fresh");
  expect(kit.ports.launches[0]?.request).not.toHaveProperty("fresh");
});

test("the agent row shows only its own task's recorded hosted size", async () => {
  const kit = tasksKit();
  const task = await kit.spawn("Tests");
  const lane = { laneId: task.taskId, role: "reader", title: task.title, status: "working" } as const;
  expect(row(lane, P, "Shop", task)).not.toHaveProperty("size");
  TaskRecords.put(kit.hub.db.conn, { task: { ...task, size: "8/16", fresh: true } });
  const recorded = TaskRecords.get(kit.hub.db.conn, task.taskId)?.task;
  expect(recorded?.fresh).toBe(true);
  expect(row(lane, P, "Shop", recorded).size).toBe("8/16");
});

test("a spawn is refused for a closed order and an unknown profile", async () => {
  const k = tasksKit();
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof ToolError ? `${e.code}: ${e.message}` : String(e);
    }
    return "spawned";
  };
  expect(await refusal(k.t.spawn(k.lead, { workstreamId: "W9", title: "x", kind: "read", prompt: "x" }))).toBe(
    "not_found: No workstream W9 in this bot.",
  );
  k.hub.db.conn.query("UPDATE workstreams SET data = json_set(data, '$.state', 'done') WHERE n = 1").run();
  expect(await refusal(k.spawn("x"))).toBe("invalid: Workstream W1 is done; tasks run only for open workstreams.");
  // A ToolError from spawnProfile (e.g. missing model under a Models guide) keeps its exact message and fix.
  k.hub.db.conn.query("UPDATE workstreams SET data = json_set(data, '$.state', 'open') WHERE n = 1").run();
  k.ports.spawnProfile = () => {
    throw new ToolError("invalid", "Not spawned: name `model` — guide says Neon.", "Pick from the guide.");
  };
  let guideErr: unknown;
  try {
    await k.spawn("x");
  } catch (e) {
    guideErr = e;
  }
  expect(guideErr).toBeInstanceOf(ToolError);
  expect((guideErr as ToolError).message).toBe("Not spawned: name `model` — guide says Neon.");
  expect((guideErr as ToolError).fix).toBe("Pick from the guide.");
});

test("a lead past 32 open tasks is not refused: spawns past the bot's max agents queue", async () => {
  const k = tasksKit();
  const most = slots(k.hub).agents(P).maxAgents;
  expect(most).toBeLessThan(32);
  for (let i = 1; i <= 40; i++) await k.spawn(`Part ${i}`, "read");
  await k.t.startsRecorded();
  const all = Array.from({ length: 40 }, (_, i) => k.t.get(`T${i + 1}`)!.state);
  expect(all.filter((s) => s === "running")).toHaveLength(most);
  expect(all.filter((s) => s === "queued")).toHaveLength(40 - most);
});

test.each(["bot", "machine", "workspace"])("ten Monitor wakes share three %s slots, oldest wake first", async (limit) => {
  const kit = tasksKit();
  registerLeadCalls(kit.hub);
  const direct: string[] = [];
  executors(kit.hub).call = async (_machine, _op, call) => {
    if (call.op !== "send") throw new Error("expected send");
    direct.push(call.text);
    return { kind: "sent", runId: call.runId, queued: false };
  };
  const agents: Task[] = [];
  for (let index = 0; index < 10; index++) agents.unshift(await kit.spawn(`Part ${index}`, "read"));
  for (const agent of agents) {
    kit.threadRow(agent.threadRef!.threadId, "completed", "", { watchingUntil: new Date(kit.clock.ms + 60_000).toISOString() });
    kit.thread("thread.completed", agent.threadRef!.threadId);
  }
  const board = slots(kit.hub);
  board.setCap(limit === "bot" ? { maxAgents: { projectRef: P, maxAgents: 3 } } : limit === "machine" ? { machine: { machineId: P.machineId, maxAgents: 3 } } : { cap: 3 });
  let sequence = 0;
  const notify = async (agent: Task, text: string) => {
    const threadId = agent.threadRef!.threadId;
    const wake = `12345678-${++sequence}`;
    const reply = await leadCalls(kit.hub).answer(P.machineId, {
      id: wake, cwd: "/home/me/shop", threadId, call: { op: "monitor_wake", wake, text },
    });
    expect(reply).toMatchObject({ result: { runId: `${threadId}-monitor-${wake}` } });
  };
  await Promise.all(agents.map((agent) => notify(agent, agent.title)));
  await kit.t.startsRecorded();
  board.catchUp();
  expect(direct).toHaveLength(0);
  expect(board.agents(P)).toMatchObject({ running: 3, queued: 7 });
  for (const [index, agent] of agents.entries()) {
    expect(kit.ports.sends).toHaveLength(Math.min(3 + index, 10));
    expect(board.agents(P).running).toBe(Math.min(3, 10 - index));
    const sent = kit.ports.sends[index]!;
    expect(sent.thread).toEqual(agent.threadRef!);
    expect(sendRunId(sent.thread, sent.id)).toBe(`${sent.thread.threadId}-monitor-12345678-${index + 1}`);
    expect(sent.message).toBe(agent.title);
    kit.thread("thread.completed", sent.thread.threadId, { runId: sendRunId(sent.thread, sent.id) });
    await kit.t.sweep();
    await kit.t.startsRecorded();
  }
  expect(board.agents(P)).toMatchObject({ running: 0, queued: 0 });
  kit.hub.shutdown.abort();
});

test("each queued Monitor gets its own turn and a CI message keeps its own ID", async () => {
  const kit = tasksKit();
  registerLeadCalls(kit.hub);
  slots(kit.hub).setCap({ cap: 1 });
  const agent = await kit.spawn("Bench", "read");
  kit.threadRow("s1", "running");
  const wake = (seq: number) => leadCalls(kit.hub).answer(P.machineId, {
    id: `wake${seq}`, cwd: "/home/me/shop", threadId: "s1", call: { op: "monitor_wake", wake: `12345678-${seq}`, text: "same line" },
  });
  await wake(1);
  await kit.t.holdMessage(agent.taskId, "same line");
  expect(await kit.t.takeBack(agent.taskId, "same line")).toBe(true);
  await kit.t.message({ ...kit.lead, by: "ci" }, agent.taskId, "CI done");
  await wake(2);
  expect(kit.ports.sends).toHaveLength(0);
  for (const [index, text] of ["same line", "CI done", "same line"].entries()) {
    kit.threadRow("s1", "completed");
    kit.thread("thread.completed", "s1");
    await kit.t.sweep();
    await kit.t.startsRecorded();
    expect(kit.ports.sends).toHaveLength(index + 1);
    const sent = kit.ports.sends[index]!;
    expect(sent.message).toBe(text);
    const runId = sendRunId(sent.thread, sent.id);
    if (index === 1) expect(runId).not.toContain("-monitor-");
    else expect(runId).toBe(`s1-monitor-12345678-${index === 0 ? 1 : 2}`);
    kit.threadRow("s1", "running");
    kit.thread("thread.started", "s1", { runId });
  }
  kit.hub.shutdown.abort();
});

test("a steer queued behind CI and a Monitor stays held until its own turn", async () => {
  const kit = tasksKit();
  registerLeadCalls(kit.hub);
  const task = await kit.spawn("Bench", "read");
  kit.threadRow("s1", "running");
  Object.assign(steerTasks(kit.hub), { message: kit.t.message.bind(kit.t), hasSlot: kit.t.hasSlot.bind(kit.t), answered: kit.t.answered.bind(kit.t) });
  const ports: TaskPorts = kit.ports;
  ports.takeHeld = (...args) => takeHeld(kit.hub, ...args);
  ports.sendSteer = async (thread, message, id, tag) => {
    await kit.ports.send(thread, message, id);
    onReceipt(kit.hub, P.machineId, { sessionId: "s1", runId: sendRunId(thread, id), steerId: tag.id, stage: "delivered", at: new Date(kit.clock.ms).toISOString() });
  };
  await kit.t.message({ ...kit.lead, by: "ci" }, task.taskId, "CI done");
  await leadCalls(kit.hub).answer(P.machineId, {
    id: "wake", cwd: "/home/me/shop", threadId: "s1", call: { op: "monitor_wake", wake: "12345678-1", text: "build" },
  });
  const steer = await send(kit.hub, { kind: "lead", project: P, agent: { kind: "lead" } }, {
    target: { taskId: task.taskId }, text: "Use blue", mode: "queue", refs: [], attached: [], clientRequestId: "color",
  });
  for (const [index, text] of ["CI done", "build", "Use blue"].entries()) {
    kit.threadRow("s1", "completed");
    kit.thread("thread.completed", "s1");
    await kit.t.sweep();
    await kit.t.startsRecorded();
    expect(kit.ports.sends[index]?.message).toContain(text);
    expect(steerStore.get(kit.hub.db, steer.id)?.steer.stage).toBe(index < 2 ? "queued" : "delivered");
    expect(steerStore.isHeld(kit.hub.db, steer.id)).toBe(index < 2);
  }
  kit.hub.shutdown.abort();
});

test("cancelling a mid-turn CI wake stops the live turn before freeing its slot", async () => {
  const kit = tasksKit();
  slots(kit.hub).setCap({ cap: 1 });
  const first = await kit.spawn("First", "read");
  kit.threadRow("s1", "running");
  const other = await kit.spawn("Other", "read");
  await kit.t.message({ ...kit.lead, by: "ci" }, first.taskId, "CI done");
  const stop = kit.ports.stop;
  kit.ports.stop = async () => { throw new PortError(false, "still running"); };
  await expect(kit.t.stop(kit.lead, first.taskId)).rejects.toThrow("still running");
  expect(kit.t.get(other.taskId)?.state).toBe("queued");
  kit.ports.stop = stop;
  await kit.t.stop(kit.lead, first.taskId);
  await kit.t.startsRecorded();
  expect(kit.ports.stops).toEqual([first.threadRef!]);
  expect(kit.t.get(other.taskId)?.state).toBe("running");
  kit.hub.shutdown.abort();
});

test.each([false, true])("lowering the cap stops nobody and waits for turns to end (ask extras to finish: %s)", async (pauseExtras) => {
  const kit = tasksKit();
  const board = slots(kit.hub);
  board.setCap({ maxAgents: { projectRef: P, maxAgents: 2 } });
  capHooks(kit.hub).pauseExtras = (project, max) => kit.t.pauseExtras(project, max);
  await kit.spawn("First", "read");
  await kit.spawn("Second", "read");
  const waiting = await kit.spawn("Waiting", "read");
  kit.threadRow("s1", "running");
  kit.threadRow("s2", "running");
  await setCaps(kit.hub, { project: { projectRef: P, maxAgents: 1, pauseExtras } });
  await kit.t.sweep();
  expect(kit.ports.stops).toEqual([]);
  expect(kit.ports.sends).toHaveLength(pauseExtras ? 1 : 0);
  expect(board.agents(P)).toMatchObject({ running: 2, maxAgents: 1 });
  for (const threadId of ["s1", "s2"]) {
    kit.threadRow(threadId, "completed");
    kit.thread("thread.completed", threadId);
    board.catchUp();
    await kit.t.sweep();
    await kit.t.startsRecorded();
    expect(kit.t.get(waiting.taskId)?.state).toBe(threadId === "s1" ? "queued" : "running");
  }
  kit.hub.shutdown.abort();
});

test.each(["woke-1234567-1", "s1-woke-1234567-1", "s1-monitor-12345678-1"])("an autonomous wake counts without a grant or preemption: %s", async (runId) => {
  const kit = tasksKit();
  const board = slots(kit.hub);
  for (const threadId of ["s1", "s2"]) {
    await kit.spawn(threadId, "read");
    const until = new Date(kit.clock.ms + 600_000).toISOString();
    kit.threadRow(threadId, "completed", "Waiting.", runId.includes("monitor") ? { watchingUntil: until } : { backgroundUntil: until });
    kit.thread("thread.completed", threadId, { toolCalls: 1 });
  }
  await kit.t.sweep();
  board.catchUp();
  board.setCap({ maxAgents: { projectRef: P, maxAgents: 1 } });
  expect(board.agents(P).running).toBe(0);
  kit.threadRow("s1", "running");
  kit.thread("thread.started", "s1", { runId });
  const waiting = await kit.spawn("Waiting", "read");
  expect(waiting.state).toBe("queued");
  kit.threadRow("s2", "running");
  kit.thread("thread.started", "s2", { runId: "s2-woke-1234567-2" });
  await kit.t.sweep();
  expect(board.agents(P).running).toBe(2);
  expect(kit.ports.stops).toEqual([]);
  expect(kit.ports.sends).toEqual([]);
  kit.hub.db.conn.query("DELETE FROM slot_claims WHERE holder = 'T1'").run();
  const restored = new Slots(kit.hub.db, kit.hub.clock, store(kit.hub), events(kit.hub));
  expect(restored.agents(P).running).toBe(2);
  for (const threadId of ["s2", "s1"]) {
    kit.threadRow(threadId, "completed");
    kit.thread("thread.completed", threadId);
    await kit.t.sweep();
    await kit.t.startsRecorded();
    expect(kit.t.get(waiting.taskId)?.state).toBe(threadId === "s2" ? "queued" : "running");
  }
  kit.hub.shutdown.abort();
});

test.each([true, false])("a native wake before dispatch keeps the next agent queued (same thread: %s)", async (sameThread) => {
  const kit = tasksKit();
  const board = slots(kit.hub);
  board.setCap({ cap: 1 });
  await kit.spawn("Bench", "read");
  if (!sameThread) {
    kit.threadRow("s1", "completed");
    kit.thread("thread.completed", "s1");
    await kit.t.sweep();
    await kit.spawn("Live", "read");
  }
  const waiting = await kit.spawn("Waiting", "read");
  kit.thread("thread.completed", sameThread ? "s1" : "s2");
  if (!sameThread) board.catchUp();
  kit.threadRow("s1", "running");
  kit.thread("thread.started", "s1", { runId: "woke-1234567-1" });
  board.catchUp();
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(board.agents(P)).toMatchObject({ running: 1, queued: 1 });
  expect(kit.t.get(waiting.taskId)?.state).toBe("queued");
  kit.threadRow("s1", "completed");
  kit.thread("thread.completed", "s1");
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(kit.t.get(waiting.taskId)?.state).toBe("running");
  kit.hub.shutdown.abort();
});

test.each(["running", "completed"])("a %s local fallback for a queued Monitor cannot consume the next notification", async (status) => {
  const kit = tasksKit();
  registerLeadCalls(kit.hub);
  slots(kit.hub).setCap({ cap: 1 });
  await kit.spawn("Bench", "read");
  kit.threadRow("s1", "completed");
  kit.thread("thread.completed", "s1");
  await kit.t.sweep();
  await kit.spawn("Other", "read");
  kit.threadRow("s2", "running");
  const wake = (seq: number) => leadCalls(kit.hub).answer(P.machineId, {
    id: `wake${seq}`, cwd: "/home/me/shop", threadId: "s1", call: { op: "monitor_wake", wake: `12345678-${seq}`, text: `line${seq}` },
  });
  await wake(1);
  kit.threadRow("s1", status);
  kit.thread("thread.started", "s1", { runId: "s1-monitor-12345678-1" });
  if (status === "completed") kit.thread("thread.completed", "s1", { runId: "s1-monitor-12345678-1" });
  await kit.t.sweep();
  expect(kit.ports.stops).toEqual([]);
  expect(slots(kit.hub).agents(P).running).toBe(status === "running" ? 2 : 1);
  await wake(2);
  if (status === "running") {
    kit.threadRow("s1", "completed");
    kit.thread("thread.completed", "s1", { runId: "s1-monitor-12345678-1" });
  }
  await kit.t.sweep();
  expect(kit.ports.sends).toHaveLength(0);
  kit.threadRow("s2", "completed");
  kit.thread("thread.completed", "s2");
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(kit.ports.sends).toHaveLength(1);
  const sent = kit.ports.sends[0]!;
  expect(sent.message).toBe("line2");
  expect(sendRunId(sent.thread, sent.id)).toBe("s1-monitor-12345678-2");
  kit.hub.shutdown.abort();
});

test("a failed start gives the agent row and the lead the same reason", async () => {
  const kit = tasksKit();
  kit.ports.launchErrors.push(new PortError(false, "Checkout failed:\n  the disk is full."));
  const task = await kit.spawn("Tests", "read");
  const [agents] = rows(kit.hub, key("read"), P, task.createdAt, 10);
  const reason = "Could not start: Checkout failed: the disk is full.";
  expect(agents[0]).toMatchObject({ status: "failed", statusReason: reason });
  expect(kit.ports.wakes).toHaveLength(1);
  expect(kit.ports.wakes[0]?.text).toContain(reason);
  kit.hub.shutdown.abort();
});

test("a node stop resumes the task in its thread with the recover note; a second exit escalates", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Long work");
  k.ports.runs.set("s1", "r1");
  k.thread("thread.interrupted", "s1", { runId: "r1", endCause: "node_stopping", error: { message: "the node stopped" } });
  await until(() => k.t.get("T1")?.state === "queued");
  const queued = k.t.get("T1") as Task;
  expect(queued.attempt).toBe(2);
  expect(queued.recovery?.lastCause).toBe("node_stopping");
  expect(queued.recovery?.lastCauseText).toBe("the node on lab-a stopped");
  expect(queued.recovery?.count).toBe(0);
  expect(queued.recovery?.nodeLost).toBe(1);
  expect(queued.queuedReason).toMatch(/^recovering: the node on lab-a stopped; resumes at \d\d:\d\d:\d\d UTC \(0 of 3 recoveries used\)$/);
  // Its lead's message while it waits resumes it now, in its own thread, with the note first.
  await k.t.message(k.lead, "T1", "and also this");
  await until(() => k.t.get("T1")?.state === "running");
  const sent = k.ports.sends.at(-1);
  expect(sent?.thread).toEqual({ machineId: "lab-a", threadId: "s1" });
  expect(sent?.message.endsWith("and also this")).toBe(true);
  expect(sent?.message).toContain("the node on lab-a stopped");
  // A cut-off step may have landed (a push, a comment): the agent checks its outcome before repeating it.
  expect(sent?.message).toContain("check whether it finished before running it again");
  expect(sent?.message).not.toContain("rerun the step");
  expect(k.t.get("T1")?.recovery?.resumedAt).toBeDefined();
  // claude exits twice the same way: the second is not resumed.
  // The continued run is the one the send's request id names.
  const r2 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends.at(-1)?.id as string);
  k.ports.runs.set("s1", r2);
  k.thread("thread.failed", "s1", { runId: r2, endCause: "exited", error: { class: "process_exited", message: "killed by signal 9" } });
  await until(() => k.t.get("T1")?.state === "queued" && (k.t.get("T1")?.recovery?.count ?? 0) > 0);
  await k.t.message(k.lead, "T1", "go on");
  await until(() => k.t.get("T1")?.state === "running");
  const r3 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends.at(-1)?.id as string);
  k.ports.runs.set("s1", r3);
  k.thread("thread.failed", "s1", { runId: r3, endCause: "exited", error: { class: "process_exited", message: "killed by signal 9" } });
  await until(() => k.t.get("T1")?.state === "failed");
  expect(k.t.get("T1")?.result?.tail).toContain("Not resumed automatically: it died the same way twice: killed by signal 9.");
  expect(typesOf(k, "task.failed").at(-1)?.data).toMatchObject({ escalated: "it died the same way twice: killed by signal 9" });
  k.hub.shutdown.abort();
});

test("a writer whose person removed their sign-in waits for one, never failing, then restarts in a fresh thread once a sign-in or key is there", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Dark mode");
  k.ports.runs.set("s1", "r1");
  // Nothing it may run on: the person signed out and members may not use the workspace's key. Asked about its own
  // machine: a sign-in made again on another, not yet brought to lab-a, doesn't start it there.
  const asked: (string | undefined)[] = [];
  k.ports.claudeRefusal = (_r, _order, _profile, machine) => {
    asked.push(machine);
    return machine === undefined ? undefined : ["Connect your Google Antigravity to start this order.", "Open Settings › AI and sign in with Google."];
  };
  const gone = "The Google sign-in this agent ran on was removed, and the workspace's Gemini key isn't one it may go on on here.";
  k.thread("thread.failed", "s1", { runId: "r1", endCause: "failed", error: { class: "signed_out", message: gone } });
  await until(() => k.t.get("T1")?.queuedReason?.includes("Connect your Google Antigravity") === true);
  const waiting = k.t.get("T1") as Task;
  expect(waiting.state).toBe("queued");
  expect(waiting.queuedReason).toBe("waits for a sign-in: Connect your Google Antigravity to start this order. Open Settings › AI and sign in with Google.");
  expect(waiting.recovery?.count).toBe(0);
  expect(k.ports.launches.length).toBe(1);
  expect(asked.every((m) => m === "lab-a")).toBe(true);
  // A sign-in or the key is there now: it restarts in a fresh thread, which the launch puts on that account.
  k.ports.claudeRefusal = () => undefined;
  k.t.retrySoon();
  await until(() => k.ports.launches.length === 2);
  expect(k.t.get("T1")?.state).toBe("running");
  expect(k.t.get("T1")?.recovery?.count).toBe(0);
  k.hub.shutdown.abort();
});

test.each([true, false])("a safety retry includes the devbox follow-up once (runner kept the turn: %s)", async (keptTurn) => {
  const k = tasksKit();
  void k.t.run();
  try {
    const task = await k.spawn("Review devbox", "read", { prompt: "Check the devbox-unique-brief label." });
    k.ports.runs.set("s1", "r1");
    k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
    await until(() => k.t.get(task.taskId)?.state === "done");
    const follow = "Now check the devbox-followup-unique label instead.";
    await k.t.message(k.lead, task.taskId, follow);
    const sent = k.ports.sends.at(-1)!;
    const runId = sendRunId(sent.thread, sent.id);
    expect(sent.message).toContain(follow);
    const error = { class: "content_safety", message: "OpenAI flagged this turn as a possible security risk.", retries: 0 };
    k.ports.runs.set("s1", runId);
    k.threadRow("s1", "failed", error.message);
    k.thread("thread.failed", "s1", { runId, endCause: "failed", error, toolCalls: 0, keptTurn });
    await until(() => k.ports.launches.length === 2 || k.ports.sends.length > 1);
    const retried = k.ports.launches[1]?.request.prompt ?? k.ports.sends[1]?.message;
    if (keptTurn) expect(retried).not.toContain(follow);
    else expect(retried).toContain(follow);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a provider's Request blocked restarts the writer once in a fresh thread with a handoff; a second block fails it plainly", async () => {
  const k = tasksKit();
  void k.t.run();
  try {
    const task = await k.spawn("Dark mode");
    k.ports.runs.set("s1", "r1");
    // What the handoff carries besides the brief: a lead's message to it and its own note to the bot.
    const at = k.clock.ms;
    const lead: Steer = {
      id: "S0", target: { taskId: task.taskId }, workstreamId: k.w.workstreamId, thread: { machineId: "lab-a", threadId: "s1" }, runId: "r9",
      by: { kind: "lead" }, mode: "queue", text: "Use the devbox palette tokens.", stage: "delivered", queuedAt: new Date(at).toISOString(),
    };
    steerStore.insert(k.hub.db, { steer: lead, taskId: task.taskId, by: "lead", request: "steer:lead:1", queuedMs: at });
    k.hub.db.conn
      .query("INSERT INTO agent_messages (machine_id, project_id, from_task, from_title, text, sent_ms, to_bot) VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run(P.machineId, P.projectId, task.taskId, task.title, "claiming the theme tokens file", at + 1);
    const error = { class: "other", message: "stream disconnected before completion: invalid_request_error: Request blocked.", retries: 0 };
    k.threadRow("s1", "failed", "Ran the theme tests; next the toggle.");
    k.thread("thread.failed", "s1", { runId: "r1", endCause: "failed", error, model: "gpt-6.3-astra" });
    await until(() => k.ports.launches.length === 2);
    const restarted = k.t.get(task.taskId) as Task;
    expect([restarted.state, restarted.recovery?.mode, restarted.recovery?.signature]).toEqual(["running", "fresh", "Blocked"]);
    const prompt = k.ports.launches[1]!.request.prompt;
    expect(prompt).toContain("Dark mode, please");
    expect(prompt).toContain('fleetd restarted this task in a fresh thread: OpenAI blocked its request ("Request blocked", nothing spent)');
    expect(prompt).toContain("Ran the theme tests; next the toggle.");
    expect(prompt).toMatch(/- \d\d:\d\d from the lead: Use the devbox palette tokens\.\n- \d\d:\d\d its note to the bot: claiming the theme tokens file/);
    // Blocked again in its fresh thread: it fails, saying so, rather than looping.
    k.ports.runs.set("s2", "r2");
    k.thread("thread.failed", "s2", { runId: "r2", endCause: "failed", error, model: "gpt-6.3-astra" });
    await until(() => k.t.get(task.taskId)?.state === "failed");
    expect(k.ports.launches).toHaveLength(2);
    expect(k.t.get(task.taskId)?.result?.tail).toContain(
      'blocked again after its one restart in a fresh thread: OpenAI blocked its request ("Request blocked", nothing spent)',
    );
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a new writer refused at its first start for want of the Gemini key waits for it once, never launching in a loop", async () => {
  const k = tasksKit();
  void k.t.run();
  const gone = `this machine ${KEY_GONE_MARK}: an admin saves the workspace's Gemini key again in Settings › AI while it is online, and the agent then goes on by itself.`;
  let launches = 0;
  k.ports.launch = async () => {
    launches++;
    k.ports.claudeRefusal = () => ["The workspace's Gemini key isn't on lab-a.", "Save the workspace's Gemini key again while lab-a is online."];
    if (launches >= 4) throw new PortError(true, "stop");
    throw new PortError(false, gone);
  };
  await k.spawn("New Gemini writer");
  await until(() => k.t.get("T1")?.queuedReason?.startsWith("waits for a sign-in") === true);
  k.t.retrySoon();
  await Bun.sleep(50);
  const waiting = k.t.get("T1") as Task;
  expect(launches).toBe(1);
  expect([waiting.state, waiting.recovery?.signature, waiting.recovery?.streak]).toEqual(["queued", "SignedOut", 1]);
  k.hub.shutdown.abort();
});

test.each(["success", "branch deletion failure"])("a follow-up queued during removal cannot reuse the checkout when a competing slot frees: %s", async (outcome) => {
  const kit = tasksKit();
  const gate = Promise.withResolvers<void>();
  try {
    const writer = await kit.spawn("Writer");
    await kit.spawn("Reader", "read");
    const service = slots(kit.hub);
    service.observeMachine(P.machineId, "devbox", {
      cpus: 16, load1: 0, places: { s1: "local", s2: "local" }, disk: { totalBytes: 200e9, freeBytes: 21e9, minFreeBytes: 20e9 },
    }, kit.clock.ms);
    kit.thread("thread.completed", "s1", { runId: "r1" });
    await kit.t.sweep();
    service.setCap({ cap: 1 });
    const remove = kit.ports.removeWorktree;
    kit.ports.removeWorktree = async (thread) => {
      await gate.promise;
      await remove(thread);
      if (outcome === "branch deletion failure") throw new Error("git branch -D failed: cannot lock ref");
    };
    kit.thread("pr.merged", "s1", { taskId: writer.taskId });
    await kit.t.sweep();
    expect((await kit.t.message(kit.lead, writer.taskId, "verify")).state).toBe("queued");
    gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(kit.ports.removed).toHaveLength(1);
    kit.thread("thread.completed", "s2", { runId: "r2" });
    await kit.t.sweep();
    await kit.t.startsRecorded();
    expect(kit.ports.sends).toHaveLength(0);
    expect(kit.t.get(writer.taskId)?.queuedReason).toMatch(/^disk:/);
    expect(TaskRecords.worktreeRemoved(kit.hub.db.conn, writer.taskId)).toBe(outcome === "success");
  } finally {
    gate.resolve();
    kit.hub.shutdown.abort();
  }
});

test("a person stops an agent from its panel: cancelled at once, its slot free, the plan and chat say so, its lead woken (F1855)", async () => {
  const k = tasksKit();
  // The tool reaches this kit's tasks area, as the hub's own.
  k.hub.area("tasks", () => k.t);
  await k.spawn("Stuck");
  // The plan has it under Doing, beside an item of another agent and one already done.
  checklistApply(k.hub.db, P, { items: [
    { text: "Add notes from the page", state: "doing", link: { taskId: "T1" } },
    { text: "Someone else's", state: "doing", link: { taskId: "T7" } },
    { text: "Shipped", state: "done", link: { taskId: "T1" } },
  ] }, k.clock.ms);
  k.clock.ms += 72_000;
  expect(slots(k.hub).agents(P).running).toBe(1);
  // An agent key can't: stopping speaks for the person.
  expect(await k.refused(key("operate"), "task_stop", { taskId: "T1" })).toBe("forbidden");
  expect(await k.refused(key("read", { human: true }), "task_stop", { taskId: "T1" })).toBe("forbidden");
  expect(await k.refused(key("operate", { human: true, machines: ["laptop"] }), "task_stop", { taskId: "T1" })).toBe("not_found");
  const out = await k.ok(key("operate", { human: true, person: { personId: "p_aaaaaaaa", name: "Ada" } }), "task_stop", { taskId: "T1" });
  expect(out.task.state).toBe("cancelled");
  expect(checklistRead(k.hub.db, P).items.map((i) => i.state)).toEqual(["todo", "doing", "done"]);
  expect(chat(k.hub).page(P, undefined, undefined, 50).messages).toEqual([]);
  expect(typesOf(k, "chat.activity").at(-1)?.data).toMatchObject({
    kind: "agent",
    label: "Ada stopped “Stuck” after 1m 12s. Its item in the plan is back under To do.",
  });
  expect(out.task.result?.tail).toBe("Stopped by the human.");
  expect(k.t.get("T1")?.state).toBe("cancelled");
  expect(k.ports.stops.at(-1)).toEqual({ machineId: "lab-a", threadId: "s1" });
  expect(slots(k.hub).agents(P).running).toBe(0);
  expect(k.wakes).toEqual([
    {
      kind: "line",
      line: "human",
      text: "- T1 stopped by the human: Stuck; its slot is free. Its checklist item 1 went back to todo. Activity records it; reply (quiet) unless something else needs them. Start it again only if they ask.",
    },
  ]);
  // Again: it is already stopped, and the lead hears it once.
  expect((await k.ok(key("operate", { human: true }), "task_stop", { taskId: "T1" })).task.state).toBe("cancelled");
  expect(k.wakes).toHaveLength(1);
  expect(await k.refused(key("operate", { human: true }), "task_stop", { taskId: "T9" })).toBe("not_found");
});

test("ask_lead, brief_read and wait_ci answer a task's own agent; the lead calls answer its lead", async () => {
  const k = tasksKit();
  await k.spawn("Ask");
  const task = { projectRef: P, by: "lead:lab-a/p1", agent: { kind: "task" as const, taskId: "T1" } };
  const asked = await leadCall(k.hub, k.t, task, { op: "ask_lead", question: "Which table?" });
  expect(asked.taskId).toBe("T1");
  expect(asked.questionId).toBeString();
  expect(k.ports.wakes[0]?.ask).toEqual({ taskId: "T1", questionId: String(asked.questionId) });
  expect(k.ports.wakes[0]?.text).toBe(`- T1 waiting for an answer (message_agent with answerTo: "${asked.questionId}"): Ask\n  > Which table?`);
  const brief = await leadCall(k.hub, k.t, task, { op: "brief_read" });
  expect(brief).toEqual({ workstreamId: "W1", title: "Dark mode", next: "Your workstream has no brief yet: your task message is all there is." });
  const lead = { projectRef: P, by: "lead:lab-a/p1", agent: { kind: "lead" as const } };
  await expect(Promise.resolve().then(() => leadCall(k.hub, k.t, lead, { op: "ask_lead", question: "?" }))).rejects.toThrow(
    "ask_lead is a task's question for its lead, and this call comes from no task.",
  );
  const listed = await leadCall(k.hub, k.t, lead, { op: "task_list" });
  expect((listed.tasks as Task[]).map((t) => t.taskId)).toEqual(["T1"]);
  const spawned = await leadCall(k.hub, k.t, lead, { op: "task_spawn", workstreamId: "W1", title: "Next", kind: "write", prompt: "go" });
  expect((spawned.task as Task).taskId).toBe("T2");
  expect(spawned.next).toBe(
    "Its worktree is based on origin/main @abc1234 as of 10:00 UTC. also writing: T1 Ask (changes unknown) no repo bound; duplicate check skipped",
  );
  // The registry routes every task op here once the area starts.
  const { registerLeadCalls } = await import("../src/hub/tasks/calls.ts");
  registerLeadCalls(k.hub);
  expect(leadCalls(k.hub).handler("task_spawn")).toBeDefined();
  expect(leadCalls(k.hub).handler("wait_ci")).toBeDefined();
});

test("wait_ci takes only a run or PR of the task's bot, and a finished one wakes the task", async () => {
  const k = tasksKit();
  await k.spawn("CI", "read");
  k.threadRow("s1", "running");
  await k.spawn("Next", "read");
  const board = slots(k.hub);
  board.setCap({ cap: 1 });
  k.hub.db.conn
    .query("INSERT INTO repos (machine_id, project_id, checkout_machine_id, checkout_project_id, name, repo_key) VALUES ('lab-a', 'p1', 'lab-a', 'p1', 'shop', 'github.com/acme/shop')")
    .run();
  const task = { projectRef: P, by: "lead:lab-a/p1", agent: { kind: "task" as const, taskId: "T1" } };
  await expect(Promise.resolve().then(() => leadCall(k.hub, k.t, task, { op: "wait_ci", url: "https://github.com/other/repo/actions/runs/5" }))).rejects.toThrow(
    "other/repo is not one of this bot's repos.",
  );
  const ok = await leadCall(k.hub, k.t, task, { op: "wait_ci", url: "https://github.com/acme/shop/actions/runs/42/job/7" });
  expect(ok.url).toBe("https://github.com/acme/shop/actions/runs/42");
  // Not yet finished: nothing happens. Then it fails.
  let read: Parameters<typeof summary>[1] = { kind: "running" };
  const reads = { read: async () => read, merge: async () => ({ kind: "pending" as const }) };
  expect(await pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads)).toBe(0);
  read = { kind: "finished", conclusion: "failure", label: "ci", failing: ["rust", "bun"], total: 5 };
  expect(await pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads)).toBe(1);
  expect(k.ports.sends).toEqual([]);
  k.threadRow("s1", "completed");
  k.thread("thread.completed", "s1");
  await k.t.sweep();
  expect(k.ports.sends).toEqual([]);
  k.thread("thread.completed", "s2");
  await k.t.sweep();
  await k.t.startsRecorded();
  expect(k.ports.sends).toHaveLength(1);
  expect(k.ports.sends.at(-1)?.message).toBe(
    "CI you waited on (wait_ci) finished: https://github.com/acme/shop/actions/runs/42 (ci) ended failure: 2 of 5 jobs failed: rust, bun.",
  );
  expect(await pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads)).toBe(0);
  expect(targetOf("https://github.com/acme/shop/pull/3/files")).toEqual({ kind: "pr", repo: "acme/shop", number: 3 });
  k.hub.shutdown.abort();
});

test("the nightly sweep removes old worktrees, keeps one holding work and tells once, and gives up after a week", async () => {
  const { cancelClosedQueued, nextRunMs, sweepWorktrees, unsaved } = await import("../src/hub/tasks/worktrees.ts");
  const k = tasksKit();
  for (const title of ["Old", "Kept", "Offline"]) await k.spawn(title, "read");
  for (const id of ["T1", "T2", "T3"]) await k.t.cancel(k.lead, id);
  await until(() => k.ports.removed.length === 3);
  // The cancels' own removals were recorded; a sweep only looks at those left.
  k.hub.db.conn.query("UPDATE tasks SET worktree = NULL").run();
  k.ports.removed = [];
  k.ports.removeErrors.set("s2", new PortError(false, "the node kept /w/s2: it has uncommitted changes"));
  k.ports.removeErrors.set("s3", new PortError(true, "offline"));
  // Not three days yet: nothing goes.
  expect(await sweepWorktrees(k.t)).toEqual({ removed: 0, kept: 0, failed: 0 });
  k.clock.ms += 4 * 86_400_000;
  expect(await sweepWorktrees(k.t)).toEqual({ removed: 1, kept: 1, failed: 1 });
  // Kept once is told once; the offline one is tried each night, then given up on.
  for (let night = 0; night < 6; night++) await sweepWorktrees(k.t);
  expect(k.ports.kept.length).toBe(1);
  expect(unsaved("2 commit(s) not pushed")).toBe("2 unpushed commits");
  // 04:00 in the zone, the next one after now.
  expect(new Date(nextRunMs(Date.parse("2026-11-08T03:30:00Z"), "UTC")).toISOString()).toBe("2026-11-08T04:00:00.000Z");
  expect(new Date(nextRunMs(Date.parse("2026-11-08T05:00:00Z"), "Europe/Berlin")).toISOString()).toBe("2026-11-09T03:00:00.000Z");
  // A task queued under an order that closed is cancelled.
  k.ports.connected.clear();
  await k.spawn("Never");
  k.hub.db.conn.query("UPDATE workstreams SET data = json_set(data, '$.state', 'done') WHERE n = 1").run();
  expect(await cancelClosedQueued(k.t)).toBe(1);
  expect(k.t.get("T4")?.result?.tail).toBe("Cancelled: its order W1 is closed.");
});

test("a watchdog-stalled agent whose active run ends before its queued boundary steer still resumes instead of failing as requested", async () => {
  const { settle } = await import("../src/node/sessions/state.ts");
  const { applyMachineEvent, newShellState, transitionEvent } = await import("../src/hub/executor/shell_mapper.ts");
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Boundary steer stall");
  k.ports.runs.set("s1", "r1");

  const shell = newShellState();
  const summary: import("../src/shared/sessions.ts").SessionSummary = {
    sessionId: "s1",
    projectId: "p1",
    title: "Boundary steer stall",
    status: "running",
    model: "claude-opus-4-6",
    effort: "high",
    runtimeMode: "full-access",
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  };
  const runs: import("../src/shared/sessions.ts").RunInfo[] = [
    { id: "r1", ordinal: 1, status: "running", startedAt: "2026-12-11T00:16:00.000Z" },
  ];
  let seq = 1;
  const emit = (at: string) => {
    settle(summary, runs, at);
    const applied = applyMachineEvent(shell, seq++, { type: "session_updated", ...structuredClone(summary) }, {
      machineId: "lab-a",
      now: new Date(k.clock.ms).toISOString(),
      stored: new Map(),
      baseline: false,
    });
    for (const tr of applied.transitions) {
      const ev = transitionEvent(tr, shell.threads.get("s1")!, "lab-a");
      k.thread(ev.type as never, "s1", (ev.data ?? {}) as Record<string, unknown>);
    }
  };

  emit("2026-12-11T00:16:00.000Z");
  runs.push({ id: "r2", ordinal: 2, status: "queued" }, { id: "r3", ordinal: 3, status: "queued" });
  emit("2026-12-11T00:19:00.000Z");

  // Watchdog stalls r1 -> task queues for automatic recovery.
  k.thread("thread.failed", "s1", {
    status: "failed",
    runId: "r1",
    reason: "stalled",
    inTool: false,
    error: { class: "stalled", message: "no progress for 601 s outside a tool, so fleetd interrupted it" },
  });
  await until(() => k.t.get("T1")?.state === "queued" && k.t.get("T1")?.recovery?.nextAt !== undefined);

  // Active r1 ends Interrupted BEFORE queued boundary steers r2 and r3 end (Claude graceful/forced kill, agy forced kill).
  runs[0] = {
    ...runs[0]!,
    status: "interrupted",
    endedAt: "2026-12-11T00:35:28.000Z",
    end: "requested",
    endedBy: "watchdog",
    failure: { class: "process_exited", message: "watchdog", retries: 0 },
  };
  emit("2026-12-11T00:35:28.000Z");
  runs[1] = {
    ...runs[1]!,
    status: "interrupted",
    endedAt: "2026-12-11T00:35:29.000Z",
    end: "requested",
    endedBy: "watchdog",
  };
  emit("2026-12-11T00:35:29.000Z");
  runs[2] = {
    ...runs[2]!,
    status: "interrupted",
    endedAt: "2026-12-11T00:35:30.000Z",
    end: "requested",
    endedBy: "watchdog",
  };
  emit("2026-12-11T00:35:30.000Z");

  // Flush the follower deterministically via a sentinel task on s2.
  await k.spawn("Sentinel", "read");
  k.ports.runs.set("s2", "s2-r1");
  k.thread("thread.completed", "s2", { runId: "s2-r1", endCause: "completed" });
  await until(() => k.t.get("T2")?.state === "done");

  const stillQueued = k.t.get("T1") as Task;
  expect(stillQueued.state).toBe("queued");
  expect(stillQueued.recovery?.nextAt).toBeDefined();
  expect(stillQueued.result).toBeUndefined();

  // Recovery resumes automatically once its delay passes.
  k.clock.ms = Date.parse(stillQueued.recovery!.nextAt!) + 1000;
  k.t.retrySoon();
  await until(() => k.t.get("T1")?.state === "running");
  k.hub.shutdown.abort();
});

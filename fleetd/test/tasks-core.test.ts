// The tasks core (recovery, breaker, ci_wait and their tests): spawn, start,
// queue, end, recovery, PR lookups, message, cancel, caps and CI waits, against fake ports.
import { expect, test } from "bun:test";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { chat } from "../src/hub/chat/index.ts";
import { row } from "../src/hub/agents/sort.ts";
import { apply as checklistApply, read as checklistRead } from "../src/hub/checklist/index.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { decodeFrame } from "../src/hub/lead_calls/decode.ts";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { pollCiWaits, summary, targetOf } from "../src/hub/tasks/ci_wait.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { PortError } from "../src/hub/tasks/ports.ts";
import { ToolError } from "../src/shared/errors.ts";
import type { HubEventType, Steer, Task } from "../src/shared/contracts.ts";
import * as steerStore from "../src/hub/steer/store.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";
import { key } from "./work-kit.ts";
import { accounts } from "../src/hub/claude_accounts/tools.ts";
import { SIGNIN_TEXT } from "../src/node/runner/codex_spec.ts";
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

test("a spawn is refused for a closed order, an unknown profile, and past the fan-out", async () => {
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

test("a run that completes ends the task done, wakes its lead, and finds its branch's PR on the host", async () => {
  const k = tasksKit();
  k.ports.branchPrAnswer = async () => "https://github.com/acme/shop/pull/12";
  void k.t.run();
  const task = await k.spawn("Dark mode");
  k.threadRow("s1", "completed", "All done: pushed.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  const done = k.t.get("T1") as Task;
  expect(done.result?.tail).toBe("All done: pushed.");
  expect(done.result?.branch).toBe(task.branch);
  expect(done.result?.endCause).toBe("completed");
  expect(k.ports.wakes[0]?.kind).toBe("task_result");
  expect(k.ports.wakes[0]?.text).toBe(`- T1 finished: Dark mode (branch ${task.branch})\n  > All done: pushed.`);
  await until(() => k.ports.prsFound.length === 1);
  expect(k.t.get("T1")?.result?.prUrl).toBe("https://github.com/acme/shop/pull/12");
  expect(k.ports.wakes[1]).toEqual({ r: P, kind: "quiet", text: "- T1's PR: https://github.com/acme/shop/pull/12" });
  expect(TaskRecords.prLookupPending(k.hub.db.conn, "T1")).toBe(false);
  expect(typesOf(k, "task.completed")[0]?.summary).toBe("T1 completed: Dark mode");
  k.hub.shutdown.abort();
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

test("a writer whose ChatGPT sign-in was refused says codex's words, with no machine to sign in on, as one sign-in serves them all", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Dark mode");
  k.ports.runs.set("s1", "r1");
  accounts(k.hub).setThreadAccountKey("lab-a", "s1", "openai:p_aaaaaaaa");
  k.threadRow("s1", "failed", "", { lastError: { class: "auth", message: SIGNIN_TEXT } });
  k.thread("thread.failed", "s1", { runId: "r1", endCause: "failed", error: { class: "auth", message: SIGNIN_TEXT } });
  await until(() => k.t.get("T1")?.state === "failed");
  expect(k.t.get("T1")?.result?.tail).toContain(`[auth] ${SIGNIN_TEXT}`);
  expect(k.t.get("T1")?.result?.tail).not.toContain("Sign in on");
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
  // Still waiting at the next look, never failed for it.
  k.t.retrySoon();
  await Bun.sleep(20);
  expect(k.t.get("T1")?.state).toBe("queued");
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

test("a message to an ended writer whose person removed their sign-in waits for one rather than failing the task", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Dark mode");
  k.ports.runs.set("s1", "r1");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  // The node refuses the send in its own words, and fails the run it recorded for it as signed out.
  k.ports.claudeRefusal = () => ["Connect your Google Antigravity to start this order.", "Open Settings › AI and sign in with Google."];
  const gone = "The Google sign-in this agent ran on was removed, and the workspace's Gemini key isn't one it may go on on here.";
  const send = k.ports.send;
  let refused = "";
  k.ports.send = async (_thread, _message, id) => {
    k.ports.send = send;
    refused = sendRunId({ machineId: "lab-a", threadId: "s1" }, id);
    throw new PortError(false, gone);
  };
  await k.t.message(k.lead, "T1", "one more thing");
  await until(() => k.t.get("T1")?.queuedReason?.startsWith("waits for a sign-in") === true);
  k.thread("thread.failed", "s1", { runId: refused, endCause: "failed", error: { class: "signed_out", message: gone } });
  await Bun.sleep(20);
  const waiting = k.t.get("T1") as Task;
  expect(waiting.state).toBe("queued");
  expect(waiting.queuedReason).toBe("waits for a sign-in: Connect your Google Antigravity to start this order. Open Settings › AI and sign in with Google.");
  expect(waiting.recovery?.count).toBe(0);
  // The lead's message waits with it, and goes in the fresh thread once a sign-in or the key is there.
  k.ports.claudeRefusal = () => undefined;
  k.t.retrySoon();
  await until(() => k.ports.launches.length === 2);
  expect(k.t.get("T1")?.state).toBe("running");
  expect(k.ports.launches.at(-1)?.request.prompt).toContain("one more thing");
  k.hub.shutdown.abort();
});

test("a writer whose devbox no longer holds the workspace's Gemini key waits for the key, then restarts, rather than failing", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Dark mode");
  k.ports.runs.set("s1", "r1");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  // The node refuses its next start in its own words (node/sessions `KEY_GONE_MARK`), and the key isn't on lab-a yet.
  k.ports.claudeRefusal = () => ["The workspace's Gemini key isn't on lab-a.", "Save the workspace's Gemini key again while lab-a is online."];
  const gone = `this machine ${KEY_GONE_MARK}: an admin saves the workspace's Gemini key again in Settings › AI while it is online, and the agent then goes on by itself.`;
  const send = k.ports.send;
  k.ports.send = async () => {
    k.ports.send = send;
    throw new PortError(false, gone);
  };
  await k.t.message(k.lead, "T1", "one more thing");
  await until(() => k.t.get("T1")?.queuedReason?.startsWith("waits for a sign-in") === true);
  const waiting = k.t.get("T1") as Task;
  expect(waiting.state).toBe("queued");
  expect(waiting.recovery?.signature).toBe("SignedOut");
  expect(waiting.recovery?.count).toBe(0);
  // The key is back on lab-a: it restarts in a fresh thread, the lead's message with it.
  k.ports.claudeRefusal = () => undefined;
  k.t.retrySoon();
  await until(() => k.ports.launches.length === 2);
  expect(k.t.get("T1")?.state).toBe("running");
  expect(k.ports.launches.at(-1)?.request.prompt).toContain("one more thing");
  k.hub.shutdown.abort();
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

test("a new writer whose first start was refused as signed out keeps its thread when a message follows its restart", async () => {
  const k = tasksKit();
  void k.t.run();
  const gone = `this machine ${KEY_GONE_MARK}: an admin saves the workspace's Gemini key again in Settings › AI while it is online, and the agent then goes on by itself.`;
  const launch = k.ports.launch;
  let n = 0;
  k.ports.launch = async (...args) => {
    if (++n === 1) throw new PortError(false, gone);
    return launch(...args);
  };
  await k.spawn("New Gemini writer recovers");
  await until(() => k.t.get("T1")?.state === "running");
  expect(k.t.get("T1")?.recovery?.nextAt).toBeUndefined();
  k.ports.runs.set("s1", "r1");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  await k.t.message(k.lead, "T1", "follow up");
  await until(() => k.t.get("T1")?.state === "running");
  // Continued in its thread, never started over in a fresh one.
  expect(k.ports.sends.at(-1)?.message).toBe("follow up");
  expect(k.t.get("T1")?.threadRef?.threadId).toBe("s1");
  expect(k.t.get("T1")?.previousThreads).toBeUndefined();
  k.hub.shutdown.abort();
});

test("a released claim resumes once in its existing thread even when disk blocks a fresh start", async () => {
  const k = tasksKit();
  void k.t.run();
  try {
    await k.spawn("Work", "read");
    k.thread("thread.completed", "s1", { runId: "r1" });
    await until(() => k.t.get("T1")?.state === "done");
    const board = slots(k.hub);
    expect(board.placeOf("T1")).toBeUndefined();
    board.observeMachine(P.machineId, "lab", { cpus: 16, load1: 0, places: { s1: "local" }, disk: { totalBytes: 200e9, freeBytes: 21e9, minFreeBytes: 20e9 } }, k.clock.ms);
    expect((await k.spawn("New", "read")).state).toBe("queued");
    const continued = await k.t.message(k.lead, "T1", "one more thing");
    expect(continued.state).toBe("running");
    expect(continued.threadRef?.threadId).toBe("s1");
    expect(k.ports.sends.map((s) => s.message)).toEqual(["one more thing"]);
    expect(k.t.get("T2")?.state).toBe("queued");
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a writer whose worktree was removed after the last heartbeat needs room to rebuild", async () => {
  const kit = tasksKit();
  try {
    const task = await kit.spawn("Writer");
    const service = slots(kit.hub);
    const beat = (freeBytes: number) => service.observeMachine(P.machineId, "devbox", {
      cpus: 16, load1: 0, places: { s1: "local" }, disk: { totalBytes: 200e9, freeBytes, minFreeBytes: 20e9 },
    }, kit.clock.ms);
    beat(21e9);
    kit.thread("thread.completed", "s1", { runId: "r1" });
    await kit.t.sweep();
    kit.thread("pr.merged", "s1", { taskId: task.taskId });
    await kit.t.sweep();
    expect(kit.ports.removed).toHaveLength(1);
    expect((await kit.t.message(kit.lead, task.taskId, "check the merge")).state).toBe("queued");
    await kit.t.sweep();
    expect(kit.ports.sends).toHaveLength(0);
    kit.clock.ms += 15_000;
    beat(26e9);
    await kit.t.sweep();
    await kit.t.startsRecorded();
    expect(kit.ports.sends).toHaveLength(1);
    expect((await kit.spawn("New", "read")).state).toBe("queued");
  } finally {
    kit.hub.shutdown.abort();
  }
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

test("a message continues an ended task in its thread; a running one is steered; a cancelled one refuses", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Work", "read");
  await k.t.message(k.lead, "T1", "steer");
  expect(k.ports.sends.at(-1)?.message).toBe("steer");
  expect(k.ports.sends.at(-1)?.id).toMatch(/^fleetd-task:T1:\d+:msg:/);
  k.thread("thread.completed", "s1", { runId: "r1" });
  await until(() => k.t.get("T1")?.state === "done");
  await until(() => k.ports.stops.length === 0);
  const continued = await k.t.message(k.lead, "T1", "one more thing");
  expect(continued.state).toBe("running");
  expect(continued.attempt).toBe(2);
  expect(k.ports.sends.at(-1)?.message).toBe("one more thing");
  expect(typesOf(k, "task.started").at(-1)?.summary).toBe("T1 continued (attempt 2): Work");
  const cancelled = await k.t.cancel(k.lead, "T1");
  expect(cancelled.state).toBe("cancelled");
  expect(cancelled.result?.tail).toBe("Cancelled by lead:lab-a/p1.");
  expect(k.ports.stops.at(-1)).toEqual({ machineId: "lab-a", threadId: "s1" });
  await expect(k.t.message(k.lead, "T1", "x")).rejects.toThrow("T1 was cancelled.");
  k.hub.shutdown.abort();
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
  void k.t.run();
  await k.spawn("CI", "read");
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
  expect(k.ports.sends.at(-1)?.message).toBe(
    "CI you waited on (wait_ci) finished: https://github.com/acme/shop/actions/runs/42 (ci) ended failure: 2 of 5 jobs failed: rust, bun.",
  );
  expect(await pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads)).toBe(0);
  expect(targetOf("https://github.com/acme/shop/pull/3/files")).toEqual({ kind: "pr", repo: "acme/shop", number: 3 });
  k.hub.shutdown.abort();
});

test("a usage pause queues the task; the disk guard holds only new agents", async () => {
  const k = tasksKit();
  k.ports.usagePaused = "usage limit until 14:00";
  expect((await k.spawn("A")).queuedReason).toBe("usage limit until 14:00");
  k.ports.usagePaused = undefined;
  k.ports.pausedWhy = "Paused new agents: 3 GB free on lab-a";
  expect((await k.spawn("B")).queuedReason).toBe("Paused new agents: 3 GB free on lab-a");
  k.ports.pausedWhy = undefined;
  k.thread("machine.guard", "", { paused: false });
  await k.t.sweep();
  await k.t.startsRecorded();
  expect(k.t.get("T2")?.state).toBe("running");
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

test("a watchdog-stalled agent with a queued steer resumes as promised instead of failing as requested", async () => {
  const { applyMachineEvent, newShellState, transitionEvent } = await import("../src/hub/executor/shell_mapper.ts");
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Snapshot boot");
  k.ports.runs.set("s1", "r1");

  const shell = newShellState();
  const baseRow = (minute: number, latestRun: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({
      sessionId: "s1",
      projectId: "p1",
      title: "Snapshot boot",
      status: "running",
      model: "gemini-4-neon",
      effort: "xhigh",
      runtimeMode: "full-access",
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: `2026-12-11T00:${String(minute).padStart(2, "0")}:00.000Z`,
      latestRun,
      ...extra,
    }) as import("../src/shared/sessions.ts").SessionSummary;
  const feed = (seq: number, summary: import("../src/shared/sessions.ts").SessionSummary) => {
    const applied = applyMachineEvent(shell, seq, { type: "session_updated", ...summary }, {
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

  // Run r1 is active and steer r2 is queued behind it.
  feed(1, baseRow(16, { id: "r1", status: "running", ordinal: 1 }, { activeRunId: "r1" }));
  feed(2, baseRow(19, { id: "r2", status: "queued", ordinal: 2 }, { activeRunId: "r1" }));

  // Watchdog detects the stall on r1: task queues for automatic recovery.
  k.thread("thread.failed", "s1", {
    status: "failed",
    runId: "r1",
    reason: "stalled",
    inTool: false,
    error: { class: "stalled", message: "no progress for 601 s outside a tool, so fleetd interrupted it" },
  });
  await until(() => k.t.get("T1")?.state === "queued" && k.t.get("T1")?.recovery?.nextAt !== undefined);
  const queued = k.t.get("T1") as Task;
  expect(queued.recovery).toMatchObject({ count: 1, lastCause: "stalled", mode: "resume", max: 3 });

  // Watchdog's interrupt withdraws queued r2 first (reverting latestRun to r1), then ends r1 as requested/watchdog.
  feed(3, baseRow(35, { id: "r1", status: "running", ordinal: 1 }, { activeRunId: "r1" }));
  feed(
    4,
    baseRow(
      36,
      {
        id: "r1",
        status: "interrupted",
        ordinal: 1,
        end: "requested",
        endedBy: "watchdog",
        failure: { class: "process_exited", message: "watchdog", retries: 0 },
      },
      { status: "interrupted" },
    ),
  );
  // Even a stale thread.started naming the dead run r1 itself must not cancel recovery.
  k.thread("thread.started", "s1", { status: "running", runId: "r1" });
  k.thread("thread.interrupted", "s1", {
    status: "interrupted",
    runId: "r1",
    endCause: "requested",
    error: { class: "process_exited", message: "watchdog" },
  });
  // Flush the follower past T1's events deterministically (no sleep) via a sentinel task on s2.
  await k.spawn("Sentinel", "read");
  k.ports.runs.set("s2", "s2-r1");
  k.thread("thread.completed", "s2", { runId: "s2-r1", endCause: "completed" });
  await until(() => k.t.get("T2")?.state === "done");

  // Task must still be queued to resume, never flipped to failed/requested.
  const stillQueued = k.t.get("T1") as Task;
  expect(stillQueued.state).toBe("queued");
  expect(stillQueued.recovery?.nextAt).toBeDefined();
  expect(stillQueued.result).toBeUndefined();

  // Once the recovery delay elapses, fleetd resumes it automatically.
  k.clock.ms = Date.parse(stillQueued.recovery!.nextAt!) + 1000;
  k.t.retrySoon();
  await until(() => k.t.get("T1")?.state === "running");
  const resumed = k.ports.sends.at(-1);
  expect(resumed?.thread).toEqual({ machineId: "lab-a", threadId: "s1" });
  expect(resumed?.message).toContain("no progress for 601 s outside a tool");
  k.hub.shutdown.abort();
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

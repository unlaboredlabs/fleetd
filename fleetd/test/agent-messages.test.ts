// Agents write to each other: a running agent takes a message at its next
// tool boundary, one that has finished in an open order is woken with it, batched, a wait_ci or Monitor of its own kept
// armed, and one that failed, a review that filed its verdict, a cancelled one and one of a closed order aren't. A note
// to the bot wakes nobody: its agents read it at the top of `agents`.
import { expect, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeFrame } from "../src/hub/lead_calls/decode.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { start as startSteering } from "../src/hub/steer/loops.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { DEFAULT_TTL_MS, type SendOpts, WriteQueue, writeQueue } from "../src/hub/queue/index.ts";
import { pollCiWaits } from "../src/hub/tasks/ci_wait.ts";
import { list, PER_MINUTE, sendMessage } from "../src/hub/steer/dm.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { launchIds } from "../src/hub/executor/launch_call.ts";
import { ExecutorError } from "../src/hub/executor/error.ts";
import { executors } from "../src/hub/executor/index.ts";
import { launch as hubLaunch, sendWith as hubSend } from "../src/hub/executor/sessions.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { setApprovals } from "../src/hub/project_lead/checker.ts";
import { PortError, portError } from "../src/hub/tasks/ports.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { stillWaiting } from "../src/hub/tasks/still_waits.ts";
import { checkPendingAcks, expired, holdUnrun, onReceipt, RECEIPT_GRACE_MS, rehold, send, sendRunId, steerTasks, sweep, takeHeld } from "../src/hub/steer/index.ts";
import * as steers from "../src/hub/steer/store.ts";
import { events } from "../src/hub/store/events.ts";
import type { Steer, Task } from "../src/shared/contracts.ts";
import type { AcpOut } from "../src/node/runner/host/acp.ts";
import { Inputs } from "../src/node/sessions/inputs.ts";
import { CodexDriver } from "../src/node/runner/host/codex.ts";
import type { SteerReceipt } from "../src/shared/sessions.ts";
import { caller } from "./hub-helpers.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";
import { project } from "./work-kit.ts";

const tools = new Registry();
registerAll(tools);

async function setup() {
  const k = tasksKit();
  // The seams the steer and tasks areas set when they start (steer/loops.ts, tasks/loops.ts).
  Object.assign(steerTasks(k.hub), {
    hasSlot: (taskId: string) => k.t.hasSlot(taskId),
    message: async (c: { projectRef: typeof P; by: string }, taskId: string, text: string, hold?: () => void) => void (await k.t.message(c, taskId, text, hold)),
    takeBack: (taskId: string, message: string) => k.t.takeBack(taskId, message),
    holdMessage: (taskId: string, text: string, hold?: () => void) => k.t.holdMessage(taskId, text, hold),
    askedAt: (taskId: string) => k.t.askedAt(taskId),
    answered: k.t.answered.bind(k.t),
    wakeForMessage: (taskId: string) => k.t.wakeForMessage(taskId),
    wakeDue: (taskId: string) => k.t.wakeDue(taskId),
    waitingOn: (taskId: string) => k.t.waitingOn(taskId),
    closedOrder: (taskId: string) => {
      const task = k.t.get(taskId);
      return task ? k.t.closedOrder(task) : undefined;
    },
  });
  k.ports.takeHeld = (...args) => takeHeld(k.hub, ...args);
  k.ports.rehold = ((id: string, failure?: string) => rehold(k.hub, id, failure)) as never;
  // A running agent's message goes through the write queue to its node.
  const boundary: string[] = [];
  const node: { onSend?: (steer: Steer, message: string, opts: SendOpts) => void } = {};
  k.hub.area(
    "write_queue",
    (h) =>
      new WriteQueue(h, {
        isConnected: () => true,
        awaitLive: () => new Promise<void>(() => {}),
        sendWith: async (_thread, message: string, _crid: string, _opts: SendOpts) => {
          boundary.push(message);
          if (_opts.steer) node.onSend?.(steers.get(k.hub.db, _opts.steer)!.steer, message, _opts);
          return {};
        },
      }),
  );
  // A message wake's batch, short for the tests.
  k.t.wakeBatchMs = 40;
  void k.t.run();
  await k.spawn("Dark mode");
  const from = (await k.spawn("Light mode")) as Task;
  /** A message from `sender` (T2 unless named). */
  const dm = (to: string[], text: string, sender: Task = from) =>
    sendMessage(
      k.hub,
      (sender, message, taskId, body, crid) => send(k.hub, { kind: "agent", from: sender, message }, { target: { taskId }, text: body, mode: "queue", refs: [], attached: [], clientRequestId: crid }),
      (id) => k.t.askedAt(id),
      sender,
      to,
      text,
    );
  /** A note to the bot from `sender` (T2 unless named). */
  const note = (text: string, sender: Task = from, to: string[] = ["bot"]) =>
    sendMessage(k.hub, () => Promise.reject(new Error("a note is never delivered")), (id) => k.t.askedAt(id), sender, to, text);
  /** `agents` as `taskId`'s own agent calls it, or the lead's. */
  const agents = (taskId?: string) =>
    leadCall(k.hub, k.t, { projectRef: P, by: "lead:lab-a/p1", agent: taskId === undefined ? { kind: "lead" } : { kind: "task", taskId } }, { op: "task_list" });
  const ended = async () => {
    k.threadRow("s1", "completed", "done");
    k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
    await until(() => k.t.get("T1")?.state === "done");
    k.ports.sends.length = 0;
  };
  const answer = (clientRequestId: string, answerTo?: string) => send(k.hub, { kind: "lead", project: P, agent: { kind: "lead" } }, {
    target: { taskId: "T1" }, text: "Use the blue one", ...(answerTo ? { answerTo } : {}), mode: "queue", refs: [], attached: [], clientRequestId,
  });
  const receipt = (s: Steer, stage: SteerReceipt["stage"], extra: Partial<SteerReceipt> = {}) =>
    onReceipt(k.hub, s.thread.machineId, { sessionId: s.thread.threadId, runId: s.runId, steerId: s.id, stage, at: new Date(k.clock.ms).toISOString(), ...extra });
  return { ...k, from, dm, note, agents, ended, boundary, node, answer, receipt };
}

const steerOf = (k: { hub: never }, messageId: string, pos = 0) => {
  const row = (k.hub as any).db.conn
    .query("SELECT steer_n AS n FROM agent_message_to WHERE message_n = ? AND pos = ?")
    .get(Number(messageId.slice(1)), pos) as { n: number };
  return steers.get((k.hub as any).db, `S${row.n}`)!.steer;
};

test("a queued peer message advances on a matching receipt, even if it races the send response", async () => {
  const k = await setup();
  const first = await k.dm(["T1"], "first");
  const s = steerOf(k as never, first.messageId);
  const latest = () => list(k.hub.db, P, undefined, undefined, 50).messages[0]!.to[0]!;
  expect(first.next).toContain("queued");
  expect(latest().at).toBeUndefined();
  k.receipt(s, "acknowledged", { sessionId: "other" });
  k.receipt(s, "delivered", { runId: "other" });
  expect(latest().outcome).toBe("queued");
  k.receipt(s, "acknowledged");
  k.receipt(s, "delivered");
  expect(latest()).toMatchObject({ outcome: "delivered", at: new Date(k.clock.ms).toISOString() });
  expect(events(k.hub).page(0).events.filter((e) => e.type === "agent.message_updated")).toHaveLength(1);
  k.node.onSend = (steer) => k.receipt(steer, "acknowledged");
  const early = await k.dm(["T1"], "second");
  expect(early.to[0]).toMatchObject({ outcome: "delivered", at: new Date(k.clock.ms).toISOString() });
  expect(latest()).toEqual(early.to[0]!);
  k.node.onSend = (steer) => k.receipt(steer, "failed", { reason: "dropped" });
  expect((await k.dm(["T1"], "third")).to[0]).toMatchObject({ outcome: "refused", detail: "dropped" });
  k.node.onSend = (steer) => k.receipt(steer, "unacknowledged");
  expect((await k.dm(["T1"], "fourth")).to[0]?.outcome).toBe("refused");
  k.node.onSend = () => {};
  const cancelled = steerOf(k as never, (await k.dm(["T1"], "cancelled")).messageId);
  k.receipt(cancelled, "delivered");
  k.receipt(cancelled, "unacknowledged");
  expect(latest().outcome).toBe("refused");
  expect(k.boundary).toHaveLength(5);
  k.hub.shutdown.abort();
});

test("OpenAI refusal text followed by failure is not an acknowledgement; an unobserved interruption is not delivery", async () => {
  const k = await setup();
  startSteering(k.hub);
  k.threadRow("s1", "running", "", { model: "openai/gpt-6.3-astra" });
  const { questionId } = k.t.askLead("T1", "Which colour?");
  const note = steerOf(k as never, (await k.dm(["T1"], "peer FYI")).messageId);
  const answer = await k.answer("blue", questionId);
  // Legacy fx wire: RunStarted followed by stopReason: cancelled, with no user input evidence.
  k.receipt(note, "delivered");
  const peer = () => list(k.hub.db, P, undefined, undefined, 50).messages[0]!.to[0]!;
  expect(peer().outcome).toBe("queued");
  k.receipt(note, "unacknowledged");
  expect(peer().outcome).not.toBe("delivered");
  // Older nodes reported the streamed provider error as an ACK *before* the run failed.
  k.receipt(answer, "delivered");
  k.receipt(answer, "acknowledged", { messageId: "error", excerpt: "configured provider authentication failed · HTTP 401" });
  expect(steers.get(k.hub.db, answer.id)?.steer.stage).toBe("queued");
  k.thread("thread.completed", "s1", { runId: note.runId, endCause: "completed" });
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  k.thread("thread.failed", "s1", { runId: answer.runId, endCause: "failed" });
  expect(steers.get(k.hub.db, answer.id)?.steer.stage).toBe("failed");
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  k.hub.shutdown.abort();
});

test("a recovery-capable node acknowledges the original steer when a different run carries its input", async () => {
  const k = await setup();
  k.threadRow("s1", "running", "", { model: "gpt-6.3-astra" });
  const { questionId } = k.t.askLead("T1", "Which colour?");
  const s = await k.answer("recover", questionId);
  k.receipt(s, "queued", { heldForRecovery: true });
  expect(holdUnrun(k.hub, "T1", s.runId)).toEqual([]);
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  k.receipt(s, "delivered");
  k.receipt(s, "acknowledged", { messageId: "completed-recovery", excerpt: "done" });
  expect(k.t.askedAt("T1")).toBeUndefined();
  expect(k.boundary).toHaveLength(1);
  k.hub.shutdown.abort();
});

test("a legacy ACK waiting on a successful end survives restart without another send", async () => {
  const k = await setup();
  k.threadRow("s1", "running", "", { model: "gpt-6.3-astra" });
  const { questionId } = k.t.askLead("T1", "Which colour?");
  const s = await k.answer("legacy", questionId);
  k.receipt(s, "acknowledged", { messageId: "reply", excerpt: "done" });
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  k.thread("thread.completed", "s1", { runId: s.runId, endCause: "completed" });
  const restored = new Tasks(k.hub, k.ports);
  steerTasks(k.hub).answered = restored.answered.bind(restored);
  checkPendingAcks(k.hub);
  checkPendingAcks(k.hub);
  expect(restored.askedAt("T1")).toBeUndefined();
  expect(k.boundary).toHaveLength(1);
  k.hub.shutdown.abort();
});

test("busy Codex: RPC acceptance is not input; each matching completed user message carries one steer", async () => {
  const k = await setup();
  const now = { ms: k.clock.ms, at: new Date(k.clock.ms).toISOString() };
  const model = "gpt-6.3-astra";
  const driver = new CodexDriver({ cwd: "/devbox", model, effort: "high", config: {}, approval: true, deny: [], allow: [], ask: [] }, undefined, () => {}, "s1");
  k.threadRow("s1", "running", "", { model });
  const tracks = new Inputs("s1", (receipt) => onReceipt(k.hub, P.machineId, receipt));
  const prompts: { id: string; text: string }[] = [];
  const feed = (out: AcpOut | undefined) => {
    for (const r of out?.replies ?? []) {
      const rpc = r as { method: string; params: { clientUserMessageId: string; input: { text: string }[] } };
      if (rpc.method === "turn/steer") prompts.push({ id: rpc.params.clientUserMessageId, text: rpc.params.input[0]!.text });
    }
    for (const e of out?.events ?? []) {
      if (typeof e !== "object") continue;
      if ("RunStarted" in e) tracks.started(e.RunStarted.run_id, e.RunStarted.run_id, true);
      if ("Seen" in e) tracks.seen(e.Seen.run_ids);
      if ("RunEnded" in e) tracks.ended(e.RunEnded.run_id, typeof e.RunEnded.outcome === "object" && "Completed" in e.RunEnded.outcome);
    }
  };
  const line = (fields: object) => feed(driver.line(JSON.stringify(fields), now));
  const event = (method: string, item: object) => line({ method, params: { threadId: "thread", turnId: "turn", item } });
  driver.start();
  feed(driver.send("busy", "original", "plain"));
  line({ id: 1, result: {} });
  line({ id: 2, result: { modelProvider: "fleetd", model, approvalPolicy: "untrusted", approvalsReviewer: "user", thread: { id: "thread", cliVersion: "1" } } });
  line({ id: 3, result: { turn: { id: "turn" } } });
  const tool = { type: "mcpToolCall", id: "tool", server: "fleetd", tool: "agents", arguments: {} };
  event("item/started", tool);
  k.node.onSend = (s, message, opts) => {
    tracks.accept(s.runId, [s.id], true);
    feed(driver.send(s.runId, message, opts.mode ?? "plain"));
  };
  const { questionId } = k.t.askLead("T1", "Which colour?");
  const answer = await k.answer("blue", questionId);
  const note = steerOf(k as never, (await k.dm(["T1"], "peer FYI")).messageId);
  line({ id: 4, result: { turnId: "turn" } });
  line({ id: 5, result: { turnId: "turn" } });
  expect(prompts).toEqual([{ id: answer.runId, text: k.boundary[0]! }, { id: note.runId, text: k.boundary[1]! }]);
  expect(prompts[0]!.text).toContain("Use the blue one");
  expect(prompts[1]!.text).toContain("peer FYI");
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  event("item/completed", { ...tool, result: { content: [{ text: "done" }] } });
  event("item/completed", { type: "userMessage", clientId: answer.runId, id: "answer" });
  expect(k.t.askedAt("T1")).toBeUndefined();
  expect(steers.get(k.hub.db, note.id)?.steer.stage).toBe("queued");
  event("item/completed", { type: "userMessage", clientId: note.runId, id: "peer" });
  expect(steers.get(k.hub.db, answer.id)?.steer.stage).toBe("unacknowledged");
  expect(steers.get(k.hub.db, answer.id)?.steer.seenAt).toBeDefined();
  expect(steers.get(k.hub.db, note.id)?.steer.stage).toBe("delivered");
  expect(prompts).toHaveLength(2);
  k.hub.shutdown.abort();
});

test("an ask survives restart, failure, stale receipts and a same-tick newer ask", async () => {
  const k = await setup();
  const { questionId } = k.t.askLead("T1", "Which colour?");
  const old = await k.answer("old", questionId);
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  const next = new Tasks(k.hub, k.ports);
  expect(next.askedAt("T1")).toBe(k.clock.ms);
  const shade = next.askLead("T1", "Which shade?");
  const asked = k.clock.ms;
  k.clock.ms += 1000;
  k.receipt(old, "acknowledged");
  expect(next.questions("T1")).toEqual([{ questionId: shade.questionId, question: "Which shade?" }]);
  const failed = await k.answer("refused", shade.questionId);
  k.receipt(failed, "failed");
  k.receipt(failed, "acknowledged");
  expect(next.askedAt("T1")).toBe(asked);
  const s = await k.answer("answer", shade.questionId);
  expect((await k.answer("answer", shade.questionId)).id).toBe(s.id);
  k.receipt(s, "acknowledged", { runId: old.runId });
  k.receipt(s, "acknowledged", { sessionId: "other" });
  expect(next.askedAt("T1")).toBe(asked);
  k.receipt(s, "acknowledged");
  k.receipt(s, "acknowledged");
  expect(new Tasks(k.hub, k.ports).askedAt("T1")).toBeUndefined();
  expect(k.boundary).toHaveLength(3);
  k.hub.shutdown.abort();
});

test("ending a turn without a reply keeps the wait until an answer clears that ask and older ones", async () => {
  const kit = await setup();
  try {
    const waiting = () => stillWaiting(kit.hub.db.conn, new Date(kit.clock.ms).toISOString()).has("T1");
    kit.t.askLead("T1", "Which build?");
    kit.clock.ms += 1000;
    const last = kit.t.askLead("T1", "Can I ship it?");
    await kit.ended();
    expect(waiting()).toBe(true);
    const answer = await kit.answer("ship", last.questionId);
    const sent = kit.ports.sends[0]!;
    const runId = sendRunId(sent.thread, sent.id);
    kit.receipt(answer, "acknowledged", { runId });
    kit.thread("thread.completed", "s1", { runId, endCause: "completed" });
    await until(() => kit.t.get("T1")?.state === "done");
    expect(waiting()).toBe(false);
    expect(kit.t.questions("T1")).toEqual([]);
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("a plain lead message hides earlier waits in transit and settles them on observation after turn end", async () => {
  const kit = await setup();
  try {
    kit.t.askLead("T1", "Which build?");
    kit.clock.ms += 1000;
    kit.t.askLead("T1", "Which colour?");
    kit.clock.ms += 1000;
    const answer = await kit.answer("plain");
    kit.receipt(answer, "delivered");
    await kit.ended();
    const now = new Date(kit.clock.ms).toISOString();
    expect(stillWaiting(kit.hub.db.conn, now).has("T1")).toBe(false);
    expect(kit.t.questions("T1")).toEqual([]);
    kit.receipt(answer, "unacknowledged", { seenAt: now });
    expect(stillWaiting(kit.hub.db.conn, now).has("T1")).toBe(false);
    expect(kit.t.askedAt("T1")).toBeUndefined();
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("a delivered answer with no text reply stays off both the agent list and the lead's pending questions", async () => {
  const kit = await setup();
  try {
    kit.t.askLead("T1", "Which build?");
    kit.clock.ms += 1000;
    const answer = await kit.answer("tool-only");
    kit.receipt(answer, "delivered");
    await kit.ended();
    kit.receipt(answer, "unacknowledged");
    const lead = { ...kit.lead, agent: { kind: "lead" as const } };
    const listed = await leadCall(kit.hub, kit.t, lead, { op: "task_list", taskId: "T1" });
    expect(stillWaiting(kit.hub.db.conn, new Date(kit.clock.ms).toISOString()).has("T1")).toBe(false);
    expect(listed.pendingQuestions).toBeUndefined();
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("a person's queued steer hides the wait immediately, but a failed send restores it", async () => {
  const kit = await setup();
  try {
    kit.t.askLead("T1", "Which colour?");
    kit.clock.ms += 1000;
    const person = await tools.call(kit.hub, caller("operate", true), "steer_send", {
      target: { taskId: "T1" }, text: "Blue", clientRequestId: "human",
    }) as { output: Steer };
    expect(person.output.stage).toBe("queued");
    await kit.ended();
    const now = new Date(kit.clock.ms).toISOString();
    expect(stillWaiting(kit.hub.db.conn, now).has("T1")).toBe(false);
    expect(kit.t.questions("T1")).toEqual([]);
    kit.receipt(person.output, "failed");
    expect(stillWaiting(kit.hub.db.conn, now).has("T1")).toBe(true);
    expect(kit.t.questions("T1")).toHaveLength(1);
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("a named reply to an earlier ask leaves the newer question open for a separate answer", async () => {
  const k = await setup();
  startSteering(k.hub);
  const lead = { ...k.lead, agent: { kind: "lead" as const } };
  const worker = { ...k.lead, agent: { kind: "task" as const, taskId: "T1" } };
  const ask = async (question: string) => {
    const result = await leadCall(k.hub, k.t, worker, { op: "ask_lead", question });
    const questionId = result.questionId as string;
    expect(questionId).toBeString();
    expect(k.ports.wakes.at(-1)?.text).toContain(`answerTo: "${questionId}"`);
    return questionId;
  };
  const colour = await ask("Which colour?");
  const ordinary = await k.answer("notice");
  k.receipt(ordinary, "acknowledged");
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  k.clock.ms += 1000;
  const zone = await ask("Which timezone?");
  const other = k.t.askLead("T2", "Which version?");
  const asked = k.clock.ms;
  k.clock.ms += 1000;
  expect(zone).not.toBe(colour);
  await expect(k.answer("other", other.questionId)).rejects.toMatchObject({ code: "invalid" });
  await expect(k.answer("notice", colour)).rejects.toMatchObject({ code: "invalid" });
  const call = callOf("lead", "message_agent", { taskId: "T1", message: "Blue", answerTo: colour }) as LeadCall;
  const decoded = decodeFrame({ id: "answer", cwd: "/devbox", call });
  const answer = await leadCalls(k.hub).handler("task_message")!(lead, decoded.call);
  const s = steers.get(k.hub.db, String(answer.steerId))!.steer;
  expect(k.boundary.at(-1)).toContain(colour);
  await expect(k.answer("duplicate", colour)).rejects.toMatchObject({ code: "invalid" });
  k.receipt(s, "acknowledged");
  await expect(k.answer("late", colour)).rejects.toMatchObject({ code: "invalid" });
  expect(k.t.askedAt("T1")).toBe(asked);
  const restored = new Tasks(k.hub, k.ports);
  const listed = await leadCall(k.hub, restored, lead, { op: "task_list", taskId: "T1" });
  expect(listed.pendingQuestions).toEqual([{ questionId: zone, question: "Which timezone?" }]);
  expect((await leadCall(k.hub, restored, worker, { op: "task_list", taskId: "T1" })).pendingQuestions).toBeUndefined();
  const person = await tools.call(k.hub, caller("operate", true), "steer_send", {
    target: { taskId: "T1" }, text: "UTC", clientRequestId: "human", answerTo: zone,
  }) as { output: Steer };
  expect(restored.askedAt("T1")).toBe(asked);
  k.receipt(person.output, "unacknowledged", { seenAt: new Date(k.clock.ms).toISOString() });
  expect(restored.askedAt("T1")).toBeUndefined();
  expect(restored.askedAt("T2")).toBe(asked);
  expect(k.boundary).toHaveLength(3);
  k.hub.shutdown.abort();
});

test("a fresh handoff protects the answer and its peer tag from sweeps during launch and gives the new run its own grace", async () => {
  const k = await setup();
  const { questionId } = k.t.askLead("T1", "Which colour?");
  await k.ended();
  k.ports.claudeRefusal = () => ["Connect your Google Antigravity to start this order.", "Open Settings › AI and sign in with Google."];
  k.ports.sendErrors.push(new PortError(false, "The Google sign-in this agent ran on was removed, and the workspace's Gemini key isn't one it may go on on here."));
  const answer = await k.answer("fresh", questionId);
  await until(() => k.t.get("T1")?.queuedReason?.startsWith("waits for a sign-in") === true);
  const asked = k.clock.ms;
  const peer = steerOf(k as never, (await k.dm(["T1"], "peer FYI")).messageId);
  k.clock.ms += 180_000;
  k.ports.claudeRefusal = () => undefined;
  const launch = k.ports.launch;
  const swept: number[] = [];
  k.ports.launch = async (machine, request) => {
    const result = await launch(machine, request);
    // No thread summary yet. Neither the sign-in delay nor a slow launch consumes the new run's grace.
    swept.push(sweep(k.hub));
    k.clock.ms += RECEIPT_GRACE_MS + 1;
    swept.push(sweep(k.hub));
    return { ...result, threadId: launchIds(machine, request.clientRequestId).sessionId };
  };
  k.t.retrySoon();
  await until(() => k.ports.launches.length === 3 && k.t.get("T1")?.state === "running");
  expect(swept).toEqual([0, 0]);
  k.clock.ms += RECEIPT_GRACE_MS - 1;
  expect(sweep(k.hub)).toBe(0);
  expect(k.ports.launches.at(-1)?.request.prompt.match(/Use the blue one/g)).toHaveLength(1);
  expect(steers.isHeld(k.hub.db, answer.id)).toBe(false);
  const { prompt, steer } = k.ports.launches.at(-1)!.request;
  expect(steer).toEqual({ id: peer.id, riders: [answer.id], text: expect.stringContaining("Use the blue one") });
  expect(prompt).toEndWith(`\n\n${steer!.text}`);
  const rebound = steers.get(k.hub.db, answer.id)!.steer;
  expect(rebound.thread).toEqual(k.t.get("T1")!.threadRef!);
  k.receipt(answer, "acknowledged");
  expect(k.t.askedAt("T1")).toBe(asked);
  k.receipt(rebound, "delivered", { seenAt: new Date(k.clock.ms).toISOString() });
  k.receipt(rebound, "acknowledged");
  expect(k.t.askedAt("T1")).toBeUndefined();
  expect(takeHeld(k.hub, "T1", rebound.thread, "later")).toBeUndefined();
  // The unconfirmed peer still expires: the launch guard must not outlive dispatch.
  k.clock.ms += 1;
  expect(sweep(k.hub)).toBe(1);
  expect(steers.get(k.hub.db, peer.id)?.steer.stage).toBe("failed");
  expect(steers.get(k.hub.db, answer.id)?.steer.stage).toBe("acknowledged");
  k.hub.shutdown.abort();
});

test("an unsent answer expiring in the offline queue after restart leaves its question open", async () => {
  const k = await setup();
  const queue = writeQueue(k.hub);
  queue.writer.isConnected = () => false;
  const asked = k.clock.ms;
  const { questionId } = k.t.askLead("T1", "Which colour?");
  const s = await k.answer("offline", questionId);
  expect(queue.hasSteer(s.id)).toBe(true);
  expect(k.t.askedAt("T1")).toBe(asked);
  queue.stop();
  k.clock.ms += DEFAULT_TTL_MS + 1;
  const restored = new WriteQueue(k.hub, queue.writer);
  restored.onSteerExpired((id, reason) => expired(k.hub, id, reason));
  restored.start();
  try {
    expect(restored.hasSteer(s.id)).toBe(false);
    expect(steers.get(k.hub.db, s.id)?.steer.stage).toBe("expired");
    k.receipt(s, "acknowledged");
    expect(new Tasks(k.hub, k.ports).askedAt("T1")).toBe(asked);
    expect(k.boundary).toHaveLength(0);
  } finally {
    restored.stop();
    k.hub.shutdown.abort();
  }
});

test("message_agent and a peer note reach a queued agent once, in order, in its first prompt", async () => {
  const k = await setup();
  startSteering(k.hub);
  k.ports.usagePaused = "paused";
  const { taskId } = await k.spawn("Layout");
  expect(k.t.get(taskId)?.state).toBe("queued");
  const lead = { ...k.lead, agent: { kind: "lead" as const } };
  const call = callOf("lead", "message_agent", { taskId, message: "Use blue" }) as LeadCall;
  const reply = await leadCalls(k.hub).handler("task_message")!(lead, call);
  const steerId = String(reply.steerId);
  expect(reply.next).toContain("queued for delivery when the agent starts");
  const peer = await k.dm([taskId], "Check spacing");
  expect(peer.to[0]?.outcome).toBe("held");
  expect(k.ports.launches).toHaveLength(2);
  const restored = new Tasks(k.hub, k.ports);
  k.ports.usagePaused = undefined;
  restored.retrySoon();
  await until(() => restored.get(taskId)?.state === "running");
  expect(k.ports.launches).toHaveLength(3);
  const { machineId, request } = k.ports.launches[2]!;
  expect(request.prompt.match(/Layout, please|Use blue|Check spacing/g)).toEqual(["Layout, please", "Use blue", "Check spacing"]);
  const note = steerOf(k as never, peer.messageId);
  expect(request.steer).toEqual({ id: note.id, riders: [steerId], text: expect.stringContaining("Use blue") });
  expect(request.prompt).toEndWith(`\n\n${request.steer!.text}`);
  const { runId, sessionId } = launchIds(machineId, request.clientRequestId);
  expect(steers.get(k.hub.db, steerId)?.steer).toMatchObject({ runId, thread: { machineId, threadId: sessionId } });
  k.receipt(note, "delivered");
  expect(list(k.hub.db, P, taskId, undefined, 1).messages[0]?.to[0]?.outcome).toBe("delivered");
  expect(steers.heldForTask(k.hub.db, taskId)).toEqual([]);
  expect(TaskRecords.get(k.hub.db.conn, taskId)?.pendingMessage).toBeUndefined();
  expect(k.boundary).toEqual([]);
  expect(k.ports.sends).toEqual([]);
  k.hub.shutdown.abort();
});

test.each(["with an earlier steer", "without an earlier steer", "after a second disconnect"])("a lost launch reply sends only later steers to the existing session, %s", async (scenario) => {
  const k = await setup();
  k.ports.usagePaused = "paused";
  const { taskId } = await k.spawn("Layout");
  const earlier = scenario !== "without an earlier steer";
  if (earlier) await k.dm([taskId], "Use blue");
  const sessions = new Map<string, string>();
  k.ports.launch = async (machine, request) => {
    const { sessionId } = launchIds(machine, request.clientRequestId);
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, request.prompt);
      k.ports.connected.delete(machine);
      throw portError(ExecutorError.notConnected(machine, true));
    }
    return { threadId: sessionId };
  };
  k.ports.usagePaused = undefined;
  k.t.retrySoon();
  await until(() => k.t.get(taskId)?.queuedReason?.includes("offline") === true);
  const peer = await k.dm([taskId], "Check spacing");
  expect(peer.to[0]?.outcome).toBe("held");
  let retryId: string | undefined;
  if (scenario === "after a second disconnect") {
    const send = k.ports.sendSteer;
    k.ports.sendSteer = async (thread, _text, id) => {
      retryId = id;
      k.ports.sendSteer = send;
      k.ports.connected.delete(thread.machineId);
      throw portError(ExecutorError.notConnected(thread.machineId));
    };
    k.ports.link(P.machineId);
    await until(() => retryId !== undefined);
    await k.t.startsRecorded();
    expect(k.t.get(taskId)?.state).toBe("queued");
    expect(steerOf(k as never, peer.messageId)).toMatchObject({ stage: "queued", held: true });
  }
  k.ports.link(P.machineId);
  await until(() => k.t.get(taskId)?.state === "running");
  expect(sessions.size).toBe(1);
  expect(k.ports.sends).toHaveLength(1);
  const [sent] = k.ports.sends;
  if (retryId) expect(sent!.id).toBe(retryId);
  expect(sent!.message).toContain("Check spacing");
  expect(sent!.message).not.toContain("Use blue");
  expect([...sessions.values()][0]!.includes("Use blue")).toBe(earlier);
  expect(steerOf(k as never, peer.messageId).runId).toBe(sendRunId(sent!.thread, sent!.id));
  expect(steers.heldForTask(k.hub.db, taskId)).toEqual([]);
  k.hub.shutdown.abort();
});

test("cancelling a queued agent drops its held messages", async () => {
  const k = await setup();
  k.ports.usagePaused = "paused";
  const { taskId } = await k.spawn("Layout");
  const peer = await k.dm([taskId], "Check spacing");
  expect(peer.to[0]?.outcome).toBe("held");
  await k.t.cancel(k.lead, taskId);
  expect(steers.heldForTask(k.hub.db, taskId)).toEqual([]);
  expect(steerOf(k as never, peer.messageId)).toMatchObject({ stage: "failed", detail: expect.stringContaining("cancelled") });
  expect(TaskRecords.get(k.hub.db.conn, taskId)?.pendingMessage).toBeUndefined();
  k.hub.shutdown.abort();
});

test("a held answer and a peer note survive a tasks restart and ride the resumed run once", async () => {
  const k = await setup();
  const { questionId } = k.t.askLead("T1", "Which colour?");
  await k.ended();
  k.ports.usagePaused = "paused";
  const answer = await k.answer("answer", questionId);
  const peer = await k.dm(["T1"], "peer FYI");
  expect(answer.held).toBe(true);
  expect(peer.to[0]?.outcome).toBe("held");
  expect(k.ports.sends).toHaveLength(0);
  const next = new Tasks(k.hub, k.ports);
  steerTasks(k.hub).answered = next.answered.bind(next);
  expect(next.askedAt("T1")).toBe(k.clock.ms);
  k.receipt(answer, "acknowledged");
  expect(next.askedAt("T1")).toBe(k.clock.ms);
  k.ports.usagePaused = undefined;
  next.retrySoon();
  await until(() => next.get("T1")?.state === "running");
  const [sent] = k.ports.sends;
  expect(sent!.message.match(/Use the blue one/g)).toHaveLength(1);
  expect(sent!.message.match(/peer FYI/g)).toHaveLength(1);
  const runId = sendRunId(sent!.thread, sent!.id);
  const note = steerOf(k as never, peer.messageId);
  expect(note.runId).toBe(runId);
  k.receipt(note, "delivered");
  k.receipt(note, "acknowledged");
  expect(next.askedAt("T1")).toBe(k.clock.ms);
  k.receipt(answer, "acknowledged", { runId });
  expect(next.askedAt("T1")).toBeUndefined();
  expect((await k.answer("answer", questionId)).stage).toBe("acknowledged");
  expect(k.ports.sends).toHaveLength(1);
  expect(k.boundary).toHaveLength(0);
  k.hub.shutdown.abort();
});

test("simultaneous peer and lead continuations cannot attach the answer receipt to the peer's run", async () => {
  const k = await setup();
  const { questionId } = k.t.askLead("T1", "Which colour?");
  await k.ended();
  const [peer, answer] = await Promise.all([k.dm(["T1"], "peer FYI"), k.answer("answer", questionId)]);
  const note = steerOf(k as never, peer.messageId);
  expect(k.ports.sends).toHaveLength(2);
  const [first, second] = k.ports.sends;
  expect(first!.message).toContain("peer FYI");
  expect(first!.message).not.toContain("Use the blue one");
  expect(second!.message).toContain("Use the blue one");
  expect(note.runId).toBe(sendRunId(first!.thread, first!.id));
  expect(answer.runId).toBe(sendRunId(second!.thread, second!.id));
  k.receipt(answer, "acknowledged", { runId: note.runId });
  expect(k.t.askedAt("T1")).toBe(k.clock.ms);
  k.receipt(answer, "acknowledged");
  expect(k.t.askedAt("T1")).toBeUndefined();
  k.hub.shutdown.abort();
});

test("a message to a done writer in an open order wakes it, with what else is sent within the batch, at most one wake a gap", async () => {
  const k = await setup();
  await k.ended();
  const sent = await k.dm(["T1"], "Use 1001, not 1012");
  expect(sent.to[0]?.outcome).toBe("woke");
  expect(sent.to[0]?.detail).toBe("T1 has finished: this wakes it within 1 s, together with what else is sent to it by then");
  expect(sent.next).toContain("this wakes it within 1 s");
  const also = await k.dm(["T1"], "and port 4790");
  expect(also.to[0]?.outcome).toBe("woke");
  // The batch's window: nothing yet.
  expect(k.ports.sends).toEqual([]);
  await until(() => k.ports.sends.length > 0);
  // One wake, in its own thread, carries both, in the order they came.
  expect(k.ports.sends.length).toBe(1);
  const woke = k.ports.sends[0]!;
  expect(woke.thread.threadId).toBe("s1");
  expect(woke.message.indexOf("'Use 1001, not 1012'")).toBeGreaterThan(-1);
  expect(woke.message.indexOf("'and port 4790'")).toBeGreaterThan(woke.message.indexOf("'Use 1001, not 1012'"));
  await until(() => k.t.get("T1")?.state === "running");
  expect(k.t.get("T1")?.attempt).toBe(2);
  expect(steers.heldForTask(k.hub.db, "T1")).toEqual([]);
  // Done again right away, its next wake waits out the gap since the last one, so two agents can't ping-pong faster.
  const r2 = sendRunId({ machineId: "lab-a", threadId: "s1" }, woke.id);
  k.ports.runs.set("s1", r2);
  k.threadRow("s1", "completed", "done");
  k.thread("thread.completed", "s1", { runId: r2, endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  const later = await k.dm(["T1"], "Thanks!");
  expect(later.to[0]?.outcome).toBe("woke");
  expect(later.to[0]?.detail).toBe(`T1 has finished: this wakes it within ${k.t.wakeGapMs / 1000} s, together with what else is sent to it by then`);
  expect(k.ports.sends.length).toBe(1);
  k.hub.shutdown.abort();
});

test("a message to an agent that failed, a review that filed its verdict or a cancelled agent wakes none of them", async () => {
  const k = await setup();
  // T1 failed.
  k.ports.runs.set("s1", "r1");
  k.threadRow("s1", "failed", "", { lastError: { class: "auth", message: "signed out" } });
  k.thread("thread.failed", "s1", { runId: "r1", endCause: "failed", error: { class: "auth", message: "signed out" } });
  await until(() => k.t.get("T1")?.state === "failed");
  // T3, a review, filed its verdict and ended.
  await k.spawn("Review #42", "review");
  k.threadRow("s3", "completed", "done");
  k.thread("thread.completed", "s3", { runId: "r3", endCause: "completed" });
  await until(() => k.t.get("T3")?.state === "done");
  // T4 was cancelled.
  await k.spawn("Old idea");
  await k.t.cancel(k.lead, "T4");
  k.ports.sends.length = 0;
  const sent = await k.dm(["T1", "T3", "T4"], "Rebased on #42");
  expect(sent.to.map((t) => [t.taskId, t.outcome])).toEqual([
    ["T1", "not_woken"],
    ["T3", "not_woken"],
    ["T4", "refused"],
  ]);
  expect(sent.to[0]?.detail).toBe("T1 has failed and isn't woken by agents: it gets this only if its lead continues it");
  expect(sent.to[1]?.detail).toBe("T3 has finished its review and isn't woken by agents: it gets this only if its lead continues it");
  expect(sent.next).toContain("If you need T1 now, ask your lead with ask_lead.");
  expect(["T1", "T3", "T4"].map((id) => k.t.wakeDue(id))).toEqual([false, false, false]);
  expect(k.ports.sends).toEqual([]);
  expect(k.t.get("T1")).toMatchObject({ state: "failed", attempt: 1 });
  expect(k.t.get("T3")).toMatchObject({ state: "done", attempt: 1 });
  expect(k.t.get("T4")?.state).toBe("cancelled");
  // The failed one keeps it for its lead's turn, and its lead hears so.
  expect(steers.heldForTask(k.hub.db, "T1").length).toBe(1);
  k.hub.shutdown.abort();
});

test("a wake a restart cut goes after it, and a message older than this rule, that didn't wake its agent, still doesn't", async () => {
  const k = await setup();
  await k.ended();
  // This hub's wake never goes: it stops first.
  k.t.wakeBatchMs = 60_000;
  const sent = await k.dm(["T1"], "Use 1001, not 1012");
  expect(sent.to[0]?.outcome).toBe("woke");
  // T3 ended with a message an older hub held without waking it.
  await k.spawn("Search");
  k.threadRow("s3", "completed", "done");
  k.thread("thread.completed", "s3", { runId: "r3", endCause: "completed" });
  await until(() => k.t.get("T3")?.state === "done");
  k.ports.sends.length = 0;
  const old = await k.dm(["T3"], "FYI");
  k.hub.db.conn.query("UPDATE agent_message_to SET outcome = 'not_woken' WHERE message_n = ?").run(Number(old.messageId.slice(1)));
  // The next hub's tasks start: the wake T1 was told of goes, T3's message waits for its lead.
  const next = new Tasks(k.hub, k.ports);
  next.wakeBatchMs = 40;
  void next.run();
  expect(next.wakeDue("T1")).toBe(true);
  expect(next.wakeDue("T3")).toBe(false);
  await until(() => k.ports.sends.some((s) => s.message.includes("'Use 1001, not 1012'")));
  expect(k.ports.sends.some((s) => s.message.includes("'FYI'"))).toBe(false);
  expect(steers.heldForTask(k.hub.db, "T3").length).toBe(1);
  k.hub.shutdown.abort();
});

const CI = "https://github.com/acme/shop/actions/runs/42";
const waitOn = (k: { hub: { db: { conn: any } }; clock: { ms: number } }) =>
  k.hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES ('T1', ?, ?)").run(CI, k.clock.ms);
const waits = (k: { hub: { db: { conn: any } } }) => k.hub.db.conn.query("SELECT url FROM ci_waits WHERE task_id = 'T1'").all() as { url: string }[];

for (const wait of ["Monitor", "wait_ci", "ask_lead", "no wait"]) {
  test(`stop_agent permanently stops a finished agent with ${wait}`, async () => {
    const kit = await setup();
    const prUrl = "https://github.com/acme/shop/pull/42";
    kit.ports.branchPr = async () => prUrl;
    if (wait === "ask_lead") kit.t.askLead("T1", "Which build?");
    await kit.ended();
    await until(() => kit.t.get("T1")?.result?.prUrl === prUrl);
    if (wait === "Monitor") kit.threadRow("s1", "completed", "done", { watchingUntil: new Date(kit.clock.ms + 60_000).toISOString() });
    if (wait === "wait_ci") waitOn(kit);
    if (wait === "no wait") {
      await kit.dm(["T1"], "One more thing");
      expect(kit.t.wakeDue("T1")).toBe(true);
    }
    const finished = kit.t.get("T1")!;
    const stopped = await leadCall(kit.hub, kit.t, { ...kit.lead, agent: { kind: "lead" } }, { op: "task_cancel", taskId: "T1" });
    const sent = await kit.dm(["T1"], "The checks passed");
    expect(sent.to[0]?.outcome).toBe("refused");
    expect(kit.t.wakeDue("T1")).toBe(false);
    expect(stopped.next).toContain("stopped for good");
    expect(kit.t.get("T1")).toMatchObject({ state: "cancelled", attempt: 1, branch: finished.branch, result: { status: "cancelled", prUrl } });
    expect(kit.ports.stops).toEqual(wait === "Monitor" ? [finished.threadRef!] : []);
    expect(waits(kit)).toEqual([]);
    expect(kit.t.questions("T1")).toEqual([]);
    await expect(kit.answer("after-stop")).rejects.toThrow("was cancelled");
    expect(kit.ports.sends).toEqual([]);
    kit.hub.shutdown.abort();
  });
}

test("a peer message racing the recipient's completion waits for a slot", async () => {
  const kit = await setup();
  const board = slots(kit.hub);
  board.setCap({ cap: 1 });
  kit.threadRow("s1", "completed");
  kit.thread("thread.completed", "s1");
  await kit.dm(["T1"], "Use the new pin");
  expect(kit.boundary).toEqual([]);
  expect(kit.ports.sends).toEqual([]);
  expect(kit.t.get("T1")?.state).toBe("queued");
  kit.thread("thread.completed", "s2");
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(kit.ports.sends).toHaveLength(1);
  expect(kit.ports.sends[0]?.message).toContain("Use the new pin");
  kit.hub.shutdown.abort();
});

test("a message to a finished agent that waits on wait_ci wakes it once, and its wait still fires later", async () => {
  const k = await setup();
  await k.ended();
  waitOn(k);
  const sent = await k.dm(["T1"], "Pin sha is 9f38ac6");
  expect(sent.to[0]?.outcome).toBe("woke");
  expect(sent.to[0]?.detail).toBe(
    `T1 has finished but waits on wait_ci on ${CI}: this wakes it within 1 s, together with what else is sent to it by then, and its wait stays armed`,
  );
  expect(sent.next).toContain("this wakes it within 1 s");
  // The batch's window: nothing yet.
  expect(k.ports.sends).toEqual([]);
  await until(() => k.ports.sends.length > 0);
  expect(k.ports.sends.length).toBe(1);
  expect(k.ports.sends[0]!.message).toContain("'Pin sha is 9f38ac6'");
  expect(k.ports.sends[0]!.thread.threadId).toBe("s1");
  expect(k.t.get("T1")?.attempt).toBe(2);
  expect(steers.heldForTask(k.hub.db, "T1")).toEqual([]);
  expect(list(k.hub.db, P, undefined, undefined, 50).messages[0]?.to[0]?.outcome).toBe("woke");
  // Its wait is still armed, and wakes it when the run finishes.
  expect(waits(k)).toEqual([{ url: CI }]);
  k.threadRow("s1", "running");
  expect(k.ports.sends.length).toBe(1);
  const reads = { read: async () => ({ kind: "finished" as const, conclusion: "success", label: "ci", failing: [], total: 3 }), merge: async () => ({ kind: "pending" as const }) };
  expect(await pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads)).toBe(1);
  expect(k.ports.sends).toHaveLength(1);
  k.threadRow("s1", "completed");
  k.thread("thread.completed", "s1");
  await k.t.sweep();
  await k.t.startsRecorded();
  expect(k.ports.sends.at(-1)?.message).toStartWith(`CI you waited on (wait_ci) finished: ${CI}`);
  expect(waits(k)).toEqual([]);
  k.hub.shutdown.abort();
});

test("a message to a finished agent of a closed order is refused, saying why, never held", async () => {
  const k = await setup();
  await k.ended();
  k.hub.db.conn.query("UPDATE workstreams SET state = 'done', data = json_set(data, '$.state', 'done') WHERE n = 1").run();
  const sent = await k.dm(["T1"], "Use 1001, not 1012");
  expect(sent.to[0]?.outcome).toBe("refused");
  expect(sent.to[0]?.detail).toContain("T1 can't go on: its order W1 is done, and its variables (its GitHub token among them) went with it.");
  expect(steers.heldForTask(k.hub.db, "T1")).toEqual([]);
  expect(k.ports.sends).toEqual([]);
  expect(k.t.get("T1")).toMatchObject({ state: "done", attempt: 1 });
  k.hub.shutdown.abort();
});

test("one message reaches each recipient, refuses those outside the bot, and caps 20 a minute", async () => {
  const k = await setup();
  const sent = await k.dm(["T1", "T1", "T9", "T2"], "rebase on #42");
  expect(sent.to.map((t) => [t.taskId, t.outcome])).toEqual([
    ["T1", "queued"],
    ["T9", "refused"],
    ["T2", "refused"],
  ]);
  expect(sent.to[1]?.detail).toContain("No task T9");
  for (let i = 1; i < PER_MINUTE - 2; i++) await k.dm(["T1"], `note ${i}`);
  await expect(k.dm(["T1"], "one more")).rejects.toMatchObject({ code: "forbidden" });
  // The person reads them page by page, newest first; another project's key sees none.
  const reader = caller("read");
  const first = (await tools.call(k.hub, reader, "agent_messages", { projectRef: P, limit: 5 })) as { output: any };
  expect(first.output).toMatchObject({ more: true, total: PER_MINUTE - 2 });
  expect(first.output.messages[0].id).toBe(`M${PER_MINUTE - 2}`);
  const rest = (await tools.call(k.hub, reader, "agent_messages", { projectRef: P, before: first.output.messages.at(-1).id, limit: 50 })) as { output: any };
  expect(rest.output.messages.length).toBe(PER_MINUTE - 2 - 5);
  const mine = (await tools.call(k.hub, reader, "agent_messages", { projectRef: P, taskId: "T9" })) as { output: any };
  expect(mine.output.total).toBe(1);
  k.hub.shutdown.abort();
});


// The launch's reply is lost with the node's link, the hub launches again once it is back and hands on the message held
// meanwhile before the task has its thread: that message carries the servers again, by the bot the launch was for.
test.each([["ask", "yolo"], ["yolo", "unset"]] as const)(
  "a message held over a lost launch reply reaches an agent in an added repo by its bot's Ask me before it acts (bot %s, added folder %s)",
  async (botMode, folderMode) => {
    const k = await setup();
    const lib = { machineId: P.machineId, projectId: "lib" };
    project(k.hub, lib);
    k.hub.db.conn.run("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) VALUES (?, ?, 'lib', ?, 'lib')", [P.machineId, P.projectId, P.machineId]);
    setApprovals(k.hub.db.conn, P, botMode);
    if (folderMode !== "unset") setApprovals(k.hub.db.conn, lib, folderMode);
    mcpServers(k.hub).put({ name: "crm", scope: { kind: "project", ...P }, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://crm.example/mcp" }, updatedAt: "2026-10-17T10:00:00.000Z" } as never);
    const ex = executors(k.hub);
    ex.rememberRunner(P.machineId, { runner: "claude", supported: ">=2", versionOk: true, login: "logged_in" });
    const wire: { op: string; project?: string; asking?: string[] }[] = [];
    let lost = true;
    (ex as any).settled = async () => {};
    (ex as any).callPatient = async (m: string, _op: string, call: any) => {
      wire.push({ op: call.op, project: call.projectId, ...(call.mcp ? { asking: call.mcp.asking ?? [] } : {}) });
      if (call.op === "launch") {
        if (lost) {
          lost = false;
          k.ports.connected.delete(m);
          throw ExecutorError.notConnected(m, true);
        }
        return { kind: "launched", summary: { sessionId: call.sessionId, projectId: call.projectId, title: "x", status: "running", runtimeMode: call.runtimeMode, model: call.model, effort: call.effort, createdAt: "", updatedAt: "" } };
      }
      return { kind: "sent", runId: call.runId, queued: false };
    };
    k.ports.launch = async (m, q) => {
      try {
        return await hubLaunch(k.hub, m, { projectId: q.projectId, prompt: q.prompt, profile: q.profile, runtimeMode: "full-access", title: q.title, clientRequestId: q.clientRequestId } as never, { usageProjectRef: q.projectRef, role: "worker", mcpRole: "writer" });
      } catch (e) {
        throw portError(e);
      }
    };
    k.ports.send = async (t, text, id) => void (await hubSend(k.hub, t, text, id));
    k.ports.sendSteer = k.ports.send as never;
    k.ports.usagePaused = "paused";
    const { taskId } = await k.spawn("Layout", "write", { repo: "lib" });
    k.ports.usagePaused = undefined;
    k.t.retrySoon();
    await until(() => k.t.get(taskId)?.queuedReason?.includes("offline") === true);
    await k.dm([taskId], "Check spacing");
    k.ports.link(P.machineId);
    await until(() => k.t.get(taskId)?.state === "running");
    const want = botMode === "yolo" ? [] : ["crm"];
    // Both launches carry the servers; the message that follows carries them only if they changed, and never by the folder.
    expect(wire.map((w) => w.op)).toEqual(["launch", "launch", "send"]);
    expect(wire.filter((w) => w.asking).map((w) => w.asking)).toEqual([want, want]);
    k.hub.shutdown.abort();
  },
);

for (const [when, steps] of [
  ["told so before the cancel", ["held", "row", "cancel"]],
  ["told so after the cancel", ["cancel", "held", "row"]],
  ["whose turn had begun", ["delivered", "held", "row", "cancel"]],
  ["whose turn had begun, told so after the cancel", ["delivered", "cancel", "held", "row"]],
] as const)
  test(`a task cancelled while it waits to be resumed: the sender of a message its node holds for that run is told (${when})`, async () => {
    const k = await setup();
    const s = steerOf(k as never, (await k.dm(["T1"], "first")).messageId);
    k.threadRow("s1", "running");
    const step = {
      delivered: () => k.receipt(s, "delivered", { how: "turn" }),
      held: () => k.receipt(s, "queued", { heldForRecovery: true }),
      row: () => k.threadRow("s1", "interrupted"),
      cancel: async () => {
        await until(() => k.t.get("T1")?.state === "queued");
        await k.t.cancel(k.lead, "T1");
      },
    };
    if (steps[0] === "delivered") step.delivered();
    k.thread("thread.failed", "s1", { runId: s.runId, reason: "stalled", error: { class: "stalled", message: "stalled at startup" } });
    if ((steps as readonly string[]).indexOf("cancel") < (steps as readonly string[]).indexOf("row")) k.threadRow("s1", "interrupted");
    for (const name of steps) if (name !== "delivered") await step[name]();
    expect(list(k.hub.db, P, undefined, undefined, 50).messages[0]!.to[0]).toMatchObject({ outcome: "refused", detail: "T1 was cancelled." });
    k.hub.shutdown.abort();
  });

test("a message its node holds after its turn began is worked on with the next one: its receipts go on from there", async () => {
  const k = await setup();
  const s = steerOf(k as never, (await k.dm(["T1"], "first")).messageId);
  k.threadRow("s1", "running");
  k.receipt(s, "delivered", { how: "turn" });
  k.receipt(s, "queued", { heldForRecovery: true });
  expect(steers.get(k.hub.db, s.id)?.steer).toMatchObject({ stage: "queued", held: true });
  k.receipt(s, "delivered", { how: "joined" });
  k.receipt(s, "acknowledged", { messageId: "m1", excerpt: "On it." });
  const after = steers.get(k.hub.db, s.id)!.steer;
  expect(after).toMatchObject({ stage: "acknowledged", how: "joined" });
  expect(after.held).toBeUndefined();
  k.hub.shutdown.abort();
});

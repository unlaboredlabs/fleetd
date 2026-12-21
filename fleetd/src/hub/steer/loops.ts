// The steer area's start (`run_sweep`): node receipts and the offline
// queue's expiries reach the steers, the lead's `task message` goes through them, tasks reach the steers held for
// their next run and send a helper's answer (`taskHooks(hub).steer`), and once a minute the sweep closes steers whose
// receipt can't come.
import type { Hub } from "../api/hub.ts";
import { executors } from "../executor/index.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { ToolError } from "../../shared/errors.ts";
import { events } from "../store/events.ts";
import { taskHooks } from "../tasks/ports.ts";
import { TaskRecords } from "../tasks/records.ts";
import { writeQueue } from "../queue/index.ts";
import type { Task } from "../../shared/contracts.ts";
import { list, sendMessage } from "./dm.ts";
import { checkPendingAcks, expired, holdUnrun, onReceipt, QUEUED_AT_START, rehold, send, steersSince, steerTasks, sweep, takeHeld, waitingOn } from "./index.ts";

export function start(hub: Hub): void {
  // One agent's message to another, as a steer by it.
  const deliver = (sender: Task, message: string, taskId: string, body: string, crid: string) =>
    send(hub, { kind: "agent", from: sender, message }, { target: { taskId }, text: body, mode: "queue", refs: [], attached: [], clientRequestId: crid });
  steersSince(hub);
  executors(hub).sinks.steer = (machineId, receipt) => onReceipt(hub, machineId, receipt);
  const off = events(hub).subscribe((e) => {
    if (!["thread.completed", "thread.failed", "thread.interrupted", "thread.usage_limited"].includes(e.type)) return;
    const run = (e.data as { runId?: string } | undefined)?.runId;
    if (run) checkPendingAcks(hub, run);
  });
  hub.shutdown.signal.addEventListener("abort", off, { once: true });
  // A task's next run takes the steers held for it; one that never went out, or a cut run's unrun ones, are held again.
  // Set here, whichever area starts first: tasks read the hook at each call.
  taskHooks(hub).steer = {
    takeHeld: (...args) => takeHeld(hub, ...args),
    rehold: (id, failure) => rehold(hub, id, failure),
    holdUnrun: (taskId, runId) => holdUnrun(hub, taskId, runId),
    tell: async (from, to, text) => void (await sendMessage(hub, deliver, (id) => steerTasks(hub).askedAt(id), from, [to], text)),
  };
  // Steers the offline queue gave up on are closed.
  writeQueue(hub).onSteerExpired((id, reason) => expired(hub, id, reason));
  // One the node may have, past the queue's limit, says it waits for its machine, not "until" a time long past.
  writeQueue(hub).onSteerWaiting((id, machineId) => waitingOn(hub, id, machineId));
  // `fleetd task message T88 "<text>" [--now]`: the lead steers its own task, with the same modes and receipts.
  leadCalls(hub).register("task_message", async (caller, call) => {
    const { taskId, message, now, answerTo } = call;
    if (typeof taskId !== "string" || typeof message !== "string" || !message) throw new ToolError("invalid", "Not a task message.");
    const crid = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const thread = caller.via && caller.threadId ? { machineId: caller.via, threadId: caller.threadId } : undefined;
    const steer = await send(hub, { kind: "lead", project: caller.projectRef, agent: caller.agent, thread }, {
      target: { taskId },
      text: message,
      ...(typeof answerTo === "string" ? { answerTo } : {}),
      mode: now === true ? "now" : "queue",
      refs: [],
      attached: [],
      clientRequestId: crid,
    });
    const task = TaskRecords.get(hub.db.conn, taskId)?.task;
    if (!task) throw new ToolError("not_found", `No task ${taskId}.`, "Call orders_board to see open orders and their agents.");
    // The task as the lead needs it to follow the steer, not its whole record (its prompt and result are agents' to read).
    const { taskId: id, title, kind, state, branch, workstreamId } = task;
    const prUrl = task.result?.prUrl;
    const slim = { taskId: id, title, kind, state, workstreamId, ...(branch !== undefined ? { branch } : {}), ...(prUrl !== undefined ? { prUrl } : {}) };
    const next = steer.held && !task.threadRef ? QUEUED_AT_START : `${steer.id} ${steer.stage}${steer.detail ? `: ${steer.detail}` : ""}.`;
    return { task: slim, next, steerId: steer.id };
  });
  // A task's agent writes to others of its project; a lead reads what they wrote.
  leadCalls(hub).register("agent_message", async (caller, call) => {
    if (caller.agent.kind !== "task") {
      throw new ToolError("invalid", "agent_message is one agent's message to others, and this call comes from no task.", "A lead steers its agents with message_agent.");
    }
    const { to, text } = call as { to?: unknown; text?: unknown };
    if (!Array.isArray(to) || typeof text !== "string" || !text) throw new ToolError("invalid", "Not an agent message.");
    const from = TaskRecords.get(hub.db.conn, caller.agent.taskId)?.task;
    if (!from) throw new ToolError("not_found", `No task ${caller.agent.taskId}.`, "Call orders_board to see open orders and their agents.");
    return await sendMessage(hub, deliver, (id) => steerTasks(hub).askedAt(id), from, to.map(String), text);
  });
  leadCalls(hub).register("agent_messages", async (caller, call) => {
    const { taskId, before, limit } = call as { taskId?: unknown; before?: unknown; limit?: unknown };
    const page = list(hub.db, caller.projectRef, typeof taskId === "string" ? taskId : undefined, typeof before === "string" ? before : undefined, typeof limit === "number" ? limit : 20);
    return { ...page, ...(page.more ? { next: "Older ones remain: call again with before, the id of the oldest here." } : {}) };
  });
  const timer = setInterval(() => {
    const closed = sweep(hub);
    if (closed > 0) console.info(`${closed} steers closed without a final receipt`);
  }, 60_000);
  hub.shutdown.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

// Steering (the hub's hub/steer): a person's, a lead's or another agent's words to an agent, sent straight
// to its thread through the write queue as one short message, never through the wake debounce. `queue` lands at the
// agent's next tool boundary, `now` stops its current step. Every steer has a receipt the node decides from claude's
// own frames, stored here and told as `steer.*` events.
//
// What the hub keeps in memory or wires at its start, and where it is here:
// - The write queue's `onSteerExpired` and `onSteerWaiting` callbacks. Here the queue's `onSteer` hook, set as the
//   instance starts, calls `expired` in the transaction that expires the steer's write, and `waitingOn` in the one that
//   says it waits for its machine (src/tasks/queue).
// - The executor's receipt sink. Here `executors(service).sinks.steer`, set as the instance starts, runs `onReceipt` in
//   the transaction that writes the machine's event.
// - A sweep every minute. Here `leads.steer_sweep`, one job per team while any of its steers waits for a receipt.
// - The tasks area's hook for the steers held for a task's next run (`taskHooks(hub).steer`). Here src/tasks/steers.ts,
//   filled as the instance starts: `takeHeld`, `rehold` and `holdUnrun`, each in the tasks area's transaction.
// - The tasks area's part (src/tasks/tasks.ts): a task's next-run message (`message`, `hold`, `takeBack`). An ended
//   task the message continues starts once the steer's transaction commits. Only a matching receipt of a lead or human steer
//   answers an open question. Peer messages have their own wake rules (src/tasks/message_wake.ts).
import { computerRuns } from "../plugs.ts";
import { currentReviewer, isReviewer } from "../train/plan.ts";
import type { HumanRequest, IntakeRef, ProjectRef, Steer, SteerBy, SteerMode, SteerSendInput, SteerSendOutput, SteerStage, SteerTarget, SteerWithdrawInput, SteerWithdrawOutput, Task, ThreadRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { launchIds } from "fleetd/hub/executor/launch_call";
import { requestId } from "fleetd/hub/tasks/launch";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { requestOutcome } from "fleetd/hub/approvals/outcome";
import { renderEvent } from "fleetd/hub/leads/events";
import { isoMs } from "fleetd/hub/store/time";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SteerReceipt } from "fleetd/shared/sessions";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { jsTake } from "fleetd/hub/chat/rules";
import { addJob, afterCommit, allows, append, type Caller, eventsFirst, isUuid, numberOf, outside, perInstance, requireHuman, requireRole, type Run, type Service, type Tx } from "../area.ts";
import { deliver } from "../artifacts/attachments.ts";
import { getOn as browserSession } from "../browser/store.ts";
import { providerOfModel } from "../tasks/model_provider.ts";
import { getKey } from "../keys/index.ts";
import { unknownOrder } from "../orders/board.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { answered } from "../tasks/calls/question.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { starts } from "../tasks/launch.ts";
import { checkQueuedWake } from "./wakes.ts";
import { wakeDue, wakeForMessage } from "../tasks/message_wake.ts";
import { hasSteer, onSteer as queueSteer, send as queueSend, withdrawSteer as queueWithdraw } from "../tasks/queue/index.ts";
import { stopSteerWrites } from "../tasks/queue/queue.ts";
import { steers as taskSteers } from "../tasks/steers.ts";
import { closedOrder, hold as holdForTask, type Messaged, message as messageTask, takeBack as takeBackFromTask } from "../tasks/tasks.ts";
import { onSteer } from "./dm.ts";
import { bindSend, orderSender as leadSender, requireOrderAccount } from "./requester.ts";
import { leadGet, threadOf, wakeLead } from "./lead_wakes.ts";
import { ports } from "./ports.ts";
import { prompts } from "./prompts.ts";

export const STEER_TEXT_MAX = 20_000;
/** How long a steer may wait for its next receipt on a thread that is no longer running. */
const RECEIPT_GRACE_MS = 120_000;
export const SWEEP_JOB = "leads.steer_sweep";
const SWEEP_SECONDS = 60;

/**
 * Who sends a steer: a person's key, a lead for a task of its own project, or a task's agent for another agent of its
 * project (one recipient of its agent message, ./dm.ts).
 */
export type By = { kind: "human"; caller: Caller } | { kind: "lead"; project: ProjectRef; caller?: LeadCaller; settled?: true } | { kind: "agent"; from: Task; message: string };
const stored = (by: By) => (by.kind === "human" ? `key:${by.caller.keyId}` : by.kind === "lead" ? "lead" : `agent:${by.from.taskId}`);
const steerBy = (by: By): SteerBy =>
  by.kind === "human" ? { kind: "human", keyName: by.caller.name } : by.kind === "lead" ? { kind: "lead" } : { kind: "agent", taskId: by.from.taskId, messageId: by.message };

export type SteerRequest = { target: SteerTarget; text: string; mode: SteerMode; refs: string[]; attached: string[]; clientRequestId: string; answerTo?: unknown };

/** What the tasks area does for a steer to a task that isn't running (the hub's `steerTasks`), in the steer's transaction. */
export type SteerTasks = {
  /** Holds `text` for the task's next run: a queued task's start, an ended one's continuation. */
  message(tx: Tx, clock: Clock, r: ProjectRef, taskId: string, text: string): Promise<Messaged>;
  /** Keeps another agent's message for the task's next run without starting one. */
  hold(tx: Tx, taskId: string, text: string): Promise<void>;
  /** Takes `message` back out of the task's pending message; false once it went out. */
  takeBack(tx: Tx, taskId: string, message: string): Promise<boolean>;
  /** A message is held for the ended task: what it still waits on (wait_ci, a Monitor), if anything, and in how long it is woken, the wake due by then; undefined when it isn't woken (it failed, or is a review that waits on nothing). */
  wakeForMessage(tx: Tx, clock: Clock, task: Task): Promise<{ on?: string; inMs: number } | undefined>;
  /** Whether a wake of the task is due. */
  wakeDue(tx: Tx, taskId: string): Promise<boolean>;
  /** A task, as its row has it. */
  task(tx: Tx, taskId: string, lock?: boolean): Promise<Task | undefined>;
  /** Why the ended task can't run again (its order closed): the line and its fix (tasks `closedOrder`). */
  closedOrder(tx: Tx, task: Task): Promise<[string, string] | undefined>;
};

export const TASKS: SteerTasks = {
  message: (tx, clock, project, taskId, text) => messageTask(tx, clock, project, taskId, text, "steer"),
  hold: holdForTask,
  takeBack: takeBackFromTask,
  wakeForMessage: (tx, clock, task) => wakeForMessage(tx, clock, task),
  wakeDue: (tx, taskId) => wakeDue(tx, taskId),
  task: async (tx, taskId, lock) => {
    const n = numberOf("T", taskId);
    if (n === undefined) return undefined;
    const [row] = await (lock ? tx<{ data: Task }[]>`select data from tasks where n = ${n} for update` : tx<{ data: Task }[]>`select data from tasks where n = ${n}`);
    return row?.data;
  },
  closedOrder: (tx, task) => closedOrder(tx, task),
};

/** The tasks area's part this instance goes through: its own, or a test's. */
export const steerTasks = perInstance((): { tasks: SteerTasks } => ({ tasks: TASKS }));

/** A steer's transaction: the tasks it continued start once it commits (`steering`). */
export type SendRun = { tx: Tx; clock: Clock; team: string; service: Service; continued: string[] };

type Resolved = { projectRef?: ProjectRef; workstreamId: string; title: string; task?: Task; thread: ThreadRef };

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);
const notFound = (what: string) => new ToolError("not_found", `No ${what}.`, "Call orders_board to see open orders and their agents.");
const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const steerN = (id: string) => (/^S[0-9]+$/.test(id) ? Number(id.slice(1)) : undefined);

async function resolve(tx: Tx, service: Service, by: By, target: SteerTarget, answering: boolean): Promise<Resolved> {
  const direct = by.kind === "human" ? by.caller.person?.personId ?? null : by.kind === "lead" && !answering ? await leadSender(tx, by.caller) : undefined;
  if ("workstreamId" in target) {
    const w = await workstreamGet(tx, target.workstreamId);
    if (!w) throw notFound(`order ${target.workstreamId}`);
    const r = w.projectRef;
    if (by.kind === "human") {
      if (!allows(by.caller, "read", r.machineId)) throw notFound(`order ${target.workstreamId}`);
      requireRole(by.caller, "operate", r.machineId);
    }
    if (w.state !== "open") throw invalid(`${target.workstreamId} has ended; its lead no longer works on it.`, "Tell the bot's lead in its chat (chat_send).");
    await requireOrderAccount(tx, w, direct);
    // An archived project's lead takes no turn: this says why first.
    const note = await ports(service).sources.archived(tx, r);
    if (note) throw invalid(note.message, note.fix);
    // The steer's own event comes after: the counter before the lead's row (./lead_wakes.ts `leadStill`).
    await eventsFirst(tx);
    const lead = await leadGet(tx, r, "share");
    if (!lead) throw invalid(`${target.workstreamId}'s bot has no lead running yet.`, "Start it with lead_start, then steer it.");
    return { projectRef: r, workstreamId: w.workstreamId, title: w.title, thread: threadOf(lead) };
  }
  // Serialize the routing decision with asks, starts and ends, not just the eventual hold.
  const task = await steerTasks(service).tasks.task(tx, target.taskId, true);
  if (!task) throw notFound(`task ${target.taskId}`);
  const r = task.projectRef;
  if (by.kind === "human") {
    if (!allows(by.caller, "read", r.machineId)) throw notFound(`task ${target.taskId}`);
    requireRole(by.caller, "operate", r.machineId);
  } else if (by.kind === "lead") {
    if (!sameRef(by.project, r)) throw notFound(`task ${target.taskId} in this bot`);
  } else if (!sameRef(by.from.projectRef, r)) {
    throw new ToolError("not_found", `There is no agent ${target.taskId} in your bot.`, "Call `agents` to see your bot's agents and their ids.");
  } else if (by.from.taskId === target.taskId) {
    throw invalid(`${target.taskId} is you.`, "Call `agents` to find the agent you mean, or ask your lead with ask_lead.");
  }
  // An agent cannot steer a train reviewer, including via the direct answer path for a held ask.
  // The lead can provide context; review decisions and rechecks go through the gate.
  if (by.kind === "agent" && task.kind === "review" && (await isReviewer(tx, task.taskId))) {
    throw new ToolError("forbidden", "Train reviewers work independently.", "Send evidence to your lead with ask_lead.");
  }
  if (task.state === "cancelled") throw invalid(`${target.taskId} was cancelled.`, "Spawn a new task for the remaining work.");
  if (!task.threadRef && (by.kind === "human" || task.state !== "queued")) throw invalid(`${target.taskId} has not started yet.`, "Wait for it to start, or cancel it and spawn it with the new prompt.");
  const w = await workstreamGet(tx, task.workstreamId);
  if (!w || !sameRef(w.projectRef, r)) throw notFound(`order ${task.workstreamId} in this bot`);
  if (by.kind !== "lead" || !by.settled) await requireOrderAccount(tx, w, direct, task);
  const thread = task.threadRef ?? { machineId: r.machineId, threadId: launchIds(r.machineId, requestId(task, [String(task.attempt)])).sessionId };
  return { workstreamId: task.workstreamId, title: w.title, task, thread };
}

export function oneLine(text: string, max: number): string {
  const flat = text.split(/\s+/u).filter(Boolean).join(" ");
  return [...flat].length > max ? `${jsTake(flat, max - 1)}…` : flat;
}

function references(refs: string[], attached: string[]): string {
  let out = "";
  if (refs.length > 0) out += `\nReferences:\n${refs.join("\n")}`;
  if (attached.length > 0) out += `\nAttached:\n${attached.join("\n")}`;
  return out;
}

/** What the agent receives (`steer.message`, editable like every prompt), from the texts its session started with. */
async function message(tx: Tx, steer: Steer, to: Resolved, by: By, req: SteerRequest): Promise<string> {
  const scope = to.task ? `${to.task.taskId} (${to.task.kind}) for ${to.workstreamId}` : `${to.workstreamId} '${oneLine(to.title, 80)}'`;
  const set = to.task && !to.task.threadRef ? await prompts(tx).current(to.task.projectRef) : await prompts(tx).forThread(to.thread.machineId, to.thread.threadId);
  if (by.kind === "agent") {
    return set.render("agent.message", { id: by.message, from: by.from.taskId, fromTitle: oneLine(by.from.title, 80), scope, text: oneLine(req.text, STEER_TEXT_MAX) });
  }
  return set.render("steer.message", {
    id: steer.id,
    who: by.kind === "human" ? "the human" : "your lead",
    scope,
    text: oneLine(req.text, STEER_TEXT_MAX),
    references: references(req.refs, req.attached),
  });
}

const hhmm = (iso: string) => iso.slice(11, 16) || iso;

type SteerRow = { data: Steer; by: string };

async function get(tx: Tx, id: string): Promise<SteerRow | undefined> {
  const n = steerN(id);
  if (n === undefined) return undefined;
  const [row] = await tx<SteerRow[]>`select data, by from steers where n = ${n} for update`;
  return row;
}

async function put(tx: Tx, steer: Steer, deliveredMs?: number, ackedMs?: number, timedOut = false): Promise<void> {
  await tx`update steers set stage = ${steer.stage}, delivered_ms = coalesce(${deliveredMs ?? null}::bigint, delivered_ms), acked_ms = coalesce(${ackedMs ?? null}::bigint, acked_ms),
    receipt_timeout = ${timedOut}, pending_ack = case when ${steer.stage === "queued" && !steer.held} then pending_ack end,
    data = ${steer}::jsonb where n = ${steerN(steer.id) ?? 0}`;
}

async function orderSender(tx: Tx, bot: ProjectRef, steer: Steer, by: string, destination: string): Promise<boolean> {
  if (!by.startsWith("key:") || steer.by.kind !== "human" || !("workstreamId" in steer.target) || steer.target.workstreamId !== steer.workstreamId) return false;
  const order = await workstreamGet(tx, steer.workstreamId);
  if (!order || order.workstreamId !== steer.workstreamId || order.state !== "open" || !sameRef(order.projectRef, bot)) return false;
  if ((await tx`select 1 from project_settings where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and archived_ms is not null`).length) return false;
  const keyId = by.slice(4);
  const [device] = await tx<{ person_id: string | null }[]>`select person_id from agent_keys where key_id = ${keyId} and revoked_ms is null for share`;
  if (!device) return false;
  if (device.person_id && !(await tx`select 1 from people where person_id = ${device.person_id} and removed_ms is null for share`).length) return false;
  const caller = await getKey(tx, keyId);
  if (caller?.kind !== "human" || !allows(caller, "operate", bot.machineId) || !allows(caller, "operate", destination)) return false;
  const [bound] = await tx<{ kind: string; person: string | null }[]>`select input::jsonb ->> 'kind' as kind, input::jsonb ->> 'personId' as person
    from lead_run_inputs where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and thread_machine = ${steer.thread.machineId}
      and thread_id = ${steer.thread.threadId} and run_id = ${steer.runId}`;
  if (bound ? bound.kind !== "steer" || bound.person !== device.person_id : device.person_id !== null) return false;
  try {
    await requireOrderAccount(tx, order, device.person_id);
  } catch (error) {
    if (error instanceof ToolError) return false;
    throw error;
  }
  return true;
}

export async function moveOrderSteer(tx: Tx, clock: Clock, bot: ProjectRef, from: ThreadRef, to: ThreadRef, id: string, request: string, uncertain: boolean, removing: boolean): Promise<boolean> {
  const old = sendRunId(from, request);
  const [row] = await tx<SteerRow[]>`select s.data, s.by from steers s join workstreams w on 'W' || w.n = s.workstream_id
    where s.n = ${steerN(id) ?? 0} and s.task_id is null and s.held = 0 and s.rides_with is null and s.request = ${request}
      and s.machine_id = ${from.machineId} and s.thread_id = ${from.threadId} and s.run_id = ${old}
      and w.machine_id = ${bot.machineId} and w.project_id = ${bot.projectId} and w.state = 'open' and s.stage = 'queued'
      and s.workstream_id = s.data ->> 'workstreamId'
    for update of s for share of w`;
  const steer = row?.data;
  if (!steer || steer.id !== id || steer.runId !== old || steer.thread.machineId !== from.machineId || steer.thread.threadId !== from.threadId ||
    !("workstreamId" in steer.target) || steer.target.workstreamId !== steer.workstreamId || steer.stage !== "queued" || steer.held) return false;
  if (uncertain) {
    if (removing) await tx`update steers set machine_id = ${to.machineId} where n = ${steerN(id)!}`;
    const done: Steer = { ...steer, stage: "unacknowledged", detail: "Delivery was not confirmed before the lead moved. Check what ran before sending again." };
    await put(tx, done, undefined, undefined, true);
    await emit(tx, clock, done, "steer.unacknowledged");
    return true;
  }
  const destination = removing && bot.machineId === from.machineId ? RUNNER_ID : bot.machineId;
  const [stop] = await tx`select 1 from jobs where kind = 'leads.stop' and data -> 'projectRef' = ${bot}::jsonb limit 1`;
  if (stop || !(await orderSender(tx, bot, steer, row.by, destination))) {
    const done: Steer = { ...steer, stage: "failed", detail: stop ? "The order is being stopped." : "The original sender can no longer steer this order." };
    await put(tx, done);
    await emit(tx, clock, done, "steer.failed");
    return false;
  }
  const runId = sendRunId(to, request);
  const next = { ...steer, runId, thread: to };
  delete next.detail;
  if (removing) next.detail = "Waiting for the bot's next computer.";
  await tx`update steers set machine_id = ${to.machineId}, thread_id = ${to.threadId}, run_id = ${runId}, data = ${next}::jsonb where n = ${steerN(id)!}`;
  return true;
}

/** Holds a steer for its task's next run; `body` is the text it added to the task's pending message. */
async function hold(tx: Tx, id: string, body?: string): Promise<void> {
  await tx`update steers set held = 1, rides_with = null, message = coalesce(${body ?? null}, message) where n = ${steerN(id) ?? 0}`;
}

/**
 * Sends a steer: stored as `queued`, then to the agent's thread through the write queue, all in the caller's
 * transaction. A retried request (the same key and clientRequestId) returns the stored steer and sends nothing.
 */
export async function send(run: SendRun, by: By, req: SteerRequest): Promise<Steer> {
  const { tx, clock, service } = run;
  const to = await resolve(tx, service, by, req.target, req.answerTo !== undefined && by.kind === "lead" && by.caller?.agent.kind === "lead");
  // An ended task of a closed order never runs again, so nothing would ever carry this to it.
  const closed = to.task && (to.task.state === "done" || to.task.state === "failed") ? await steerTasks(service).tasks.closedOrder(tx, to.task) : undefined;
  if (closed) throw invalid(...closed);
  const crid = `steer:${stored(by)}:${req.clientRequestId}`;
  const now = clock.now();
  const text = jsTake(req.text, STEER_TEXT_MAX);
  if (!text) throw invalid("The steer has no text.");
  const [existing] = await tx<{ data: Steer }[]>`select data from steers where request = ${crid}`;
  if (existing) return existing.data;
  if (to.task?.kind === "review" && to.task.state === "done") {
    // A standalone review has no train assignment. Its verdict still closes it.
    const [verdict] = await tx`select 1 from review_verdicts where task_id = ${to.task.taskId} limit 1`;
    if (verdict || !(await currentReviewer(tx, to.task.taskId, now))) {
      throw invalid("This reviewer has finished and can't take more questions.", "Use review_read for its evidence or start a new read agent to investigate.");
    }
  }
  const draft: Omit<Steer, "id"> = {
    target: req.target,
    workstreamId: to.workstreamId,
    thread: to.thread,
    runId: sendRunId(to.thread, crid),
    by: steerBy(by),
    mode: req.mode,
    text,
    stage: "queued",
    queuedAt: isoMs(now),
    ...(to.task && to.task.state !== "running" ? { held: true } : {}),
  };
  // The target has been authorized and locked. Message content never decides what is an answer.
  const { answerTo } = req;
  if (answerTo !== undefined) {
    if (!to.task || by.kind === "agent" || typeof answerTo !== "string" || !isUuid(answerTo)) throw invalid("answerTo must name a question to this task's lead.");
    const [question] = await tx`select 1 from task_questions where task_id = ${to.task.taskId} and question_id = ${answerTo}`;
    if (!question) throw invalid(`That question is not open for ${to.task.taskId}.`);
  }
  const [row] = await tx<{ n: string }[]>`
    insert into steers (workstream_id, task_id, machine_id, thread_id, run_id, by, mode, stage, queued_ms, request, data, answer_to)
    values (${to.workstreamId}, ${to.task?.taskId ?? null}, ${to.thread.machineId}, ${to.thread.threadId}, ${draft.runId}, ${stored(by)}, ${req.mode}, 'queued', ${now}, ${crid}, '{}', ${answerTo ?? null})
    returning n`;
  let steer: Steer = { id: `S${row?.n}`, ...draft } as Steer;
  await put(tx, steer);
  const seam = steerTasks(service).tasks;
  await emit(tx, clock, steer, "steer.queued");
  await sweepDue(tx, SWEEP_SECONDS + RECEIPT_GRACE_MS / 1000);
  if (by.kind === "human" && to.task) {
    // A person steered a task directly: its lead hears it at its next wake, so its plan doesn't fork from it.
    const line = renderEvent({ kind: "agent_steered", task: to.task.taskId, steerKind: to.task.kind, steer: steer.id, text: steer.text });
    await wakeLead(tx, clock, to.task.projectRef, { kind: "line", line: "human", workstreamId: to.task.workstreamId, text: line, funding: [by.caller.person?.personId ?? null] });
  }
  const body = await message(tx, steer, to, by, req);
  await tx`update steers set message = ${body} where n = ${steerN(steer.id) ?? 0}`;
  // Another agent's message never answers ask_lead. Hold it for the next run under the normal peer wake rules. A
  // done one of an open order is woken with it, and with whatever else is sent by then, at most one wake per gap, a
  // wait_ci or Monitor of its own left armed; one that failed, or a review that waits on nothing, gets it when its lead
  // continues it.
  if (by.kind === "agent" && to.task && ["done", "failed", "idle"].includes(to.task.state)) {
    const id = to.task.taskId;
    const wake = await seam.wakeForMessage(tx, clock, to.task);
    const within = wake && `this wakes it within ${Math.max(1, Math.ceil(wake.inMs / 1000))} s, together with what else is sent to it by then`;
    steer = {
      ...steer,
      detail:
        wake === undefined
          ? `${id} ${to.task.state === "failed" ? "has failed" : to.task.state === "idle" ? "is idle" : "has finished its review"} and isn't woken by agents: it gets this only if its lead continues it`
          : wake.on !== undefined
            ? `${id} has finished but waits on ${wake.on}: ${within}, and its wait stays armed`
            : `${id} has finished: ${within}`,
    };
    await put(tx, steer);
    await hold(tx, steer.id, body);
    await seam.hold(tx, id, body);
    return (await get(tx, steer.id))?.data ?? steer;
  }
  // A task that is not running gets it with its next run: held until then, and sent tagged with that run.
  if (to.task && to.task.state !== "running") {
    steer = { ...steer, detail: `queued until ${to.task.taskId} starts; it gets this with its next run` };
    await put(tx, steer);
    await hold(tx, steer.id, body);
    const { how } = await seam.message(tx, clock, to.task.projectRef, to.task.taskId, body);
    if (how === "starts") run.continued.push(to.task.taskId);
    return (await get(tx, steer.id))?.data ?? steer;
  }
  if (to.projectRef && by.kind === "human" && by.caller.person) {
    const { personId } = by.caller.person;
    await bindSend(tx, to.projectRef, to.thread, crid, { kind: "steer", personId });
  }
  const sent = await queueSend({ tx, clock }, to.thread, body, crid, undefined, { mode: req.mode === "now" ? "now" : "boundary", steer: steer.id, riders: [] }).catch((error: unknown) => {
    throw new ToolError("failed", error instanceof Error ? error.message : String(error));
  });
  if (sent.queued) {
    steer = { ...steer, detail: `waiting for ${to.thread.machineId} (until ${sent.queuedUntil ? hhmm(sent.queuedUntil) : ""})` };
    await put(tx, steer);
  }
  return steer;
}

/** The lead digest's line under an order: the human's latest direct steers to its tasks, and how each landed. */
export async function digestLine(tx: Tx, workstreamId: string): Promise<string | undefined> {
  const list = (await tx<{ data: Steer }[]>`select data from steers where workstream_id = ${workstreamId} order by n desc limit 20`).map((r) => r.data);
  const parts = list
    .filter((s) => s.by.kind === "human" && "taskId" in s.target)
    .slice(0, 3)
    .map((s) => `${s.id} → ${(s.target as { taskId: string }).taskId} ${s.stage === "unacknowledged" ? "not acknowledged" : s.stage}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** An order's steers, newest first: what orders' board reads. */
export async function steersOf(tx: Tx, workstreamId: string, limit: number): Promise<Steer[]> {
  return (await tx<{ data: Steer }[]>`select data from steers where workstream_id = ${workstreamId} order by n desc limit ${limit}`).map((r) => r.data);
}

/**
 * The tasks area is about to send a task's next run, whose message carries every held steer in the order they came.
 * All become that run's: the newest is the tag and the older ones its riders. The same answer for the same request:
 * an instance that sends a dead one's start again asks again. Reads and writes the steers' rows only.
 */
async function takeHeld(tx: Tx, taskId: string, thread: ThreadRef, request: string | { runId: string }, through?: string): Promise<{ id: string; riders: string[] } | undefined> {
  const runId = typeof request === "string" ? sendRunId(thread, request) : request.runId;
  const bound = await tx<{ n: string; rides_with: string | null }[]>`
    select n, rides_with from steers where task_id = ${taskId} and run_id = ${runId} and held = 0 order by n`;
  const lead = bound.find((b) => b.rides_with === null);
  if (lead) return { id: `S${lead.n}`, riders: bound.filter((b) => b.rides_with === lead.n).map((b) => `S${b.n}`) };
  const held = (await tx<{ data: Steer }[]>`
    select data from steers where task_id = ${taskId} and held = 1 and stage = 'queued'
      and n <= ${through ? steerN(through) ?? 0 : Number.MAX_SAFE_INTEGER} order by n`).map((r) => r.data);
  const last = held.pop();
  if (!last) return undefined;
  await sweepDue(tx, SWEEP_SECONDS);
  const leader: Steer = { ...last, runId, thread };
  delete leader.detail;
  delete leader.held;
  await tx`update steers set machine_id = ${thread.machineId}, thread_id = ${thread.threadId}, run_id = ${runId}, held = 0, rides_with = null, data = ${leader}::jsonb where n = ${steerN(leader.id) ?? 0}`;
  const riders: string[] = [];
  for (const r of held) {
    const rider: Steer = { ...r, runId, thread, detail: `sent with ${taskId}'s next run, together with ${leader.id}` };
    delete rider.held;
    await tx`update steers set machine_id = ${thread.machineId}, thread_id = ${thread.threadId}, held = 0, rides_with = ${steerN(leader.id) ?? 0}, run_id = ${runId}, data = ${rider}::jsonb where n = ${steerN(rider.id) ?? 0}`;
    riders.push(rider.id);
  }
  return { id: leader.id, riders };
}

async function launched(tx: Tx, clock: Clock, id: string): Promise<void> {
  const leader = steerN(id) ?? 0;
  await tx`update steers set queued_ms = ${clock.now()} where (n = ${leader} or rides_with = ${leader}) and held = 0 and stage = 'queued'`;
}

const onTheWay = "still on the way when the agent stopped";
const UNKNOWN_DELIVERY = "Delivery is unknown. The agent stopped without confirming receipt.";

function stoppedLine(s: Steer): string {
  const to = targetName(s);
  if (s.deliveredAt) return `${s.id} reached ${to}.`;
  if (s.stage === "withdrawn") return `${s.id} to ${to} was withdrawn.`;
  if (s.detail === `${to} was cancelled.`) return `${s.id} never reached ${to}.`;
  return `${s.id} to ${to}: ${oneLine(s.detail ?? UNKNOWN_DELIVERY, 400)}`;
}

/** A steer event updates the person's board and a peer's message. A lead needs a line of its own. */
async function tellStopped(tx: Tx, clock: Clock, steer: Steer): Promise<void> {
  if (steer.by.kind !== "lead" || !("taskId" in steer.target)) return;
  const [task] = await tx<{ project: ProjectRef; stopped: boolean }[]>`select t.data -> 'projectRef' as project, w.state = 'stopped' as stopped
    from tasks t join workstreams w on w.n = ${numberOf("W", steer.workstreamId) ?? null}
    where t.n = ${numberOf("T", steer.target.taskId) ?? null} and t.state = 'cancelled'`;
  // A person who stopped the whole project stopped its lead too. Keep this for its next wake.
  if (task) await wakeLead(tx, clock, task.project, { kind: "line", line: task.stopped ? "quiet" : "event", text: stoppedLine(steer), workstreamId: steer.workstreamId });
}

/** Stop and the machine's receipts can arrive in either order. Include the ones that answered during the stop. */
async function cancelled(tx: Tx, clock: Clock, task: Task, pending: string[]): Promise<string | undefined> {
  // If the follower wrote the cancel, only read the latest receipts for the stop reply.
  const reporting = task.state === "cancelled";
  const unsent = reporting ? undefined : await stopSteerWrites(tx, task.workstreamId, task.taskId);
  const rows = await tx<{ data: Steer; hub_held: boolean; rides_with: string | null }[]>`select data, held = 1 as hub_held, rides_with from steers
    where workstream_id = ${task.workstreamId} and task_id = ${task.taskId} and (stage = 'queued' or n = any(${tx.array(pending, "int8")})) order by n for update`;
  const lines: string[] = [];
  const waiting: string[] = [];
  for (const { data, hub_held, rides_with } of rows) {
    let steer = data;
    if (steer.stage === "queued") {
      // The node's recovery hold stays visible until its receipt arrives, even after the next run starts.
      const stillHeld = hub_held || (task.state === "queued" && steer.held);
      if (unsent && (stillHeld || unsent.has(rides_with ? `S${rides_with}` : steer.id))) {
        await tx`update steers set held = 0 where n = ${steerN(steer.id)!}`;
        steer = await drop(tx, clock, steer, `${task.taskId} was cancelled.`);
      } else {
        waiting.push(steer.id);
        if (!reporting) await tx`update steers set queued_ms = ${clock.now()}, data = ${{ ...steer, detail: onTheWay }}::jsonb where n = ${steerN(steer.id)!}`;
        continue;
      }
    }
    lines.push(stoppedLine(steer));
    if (!reporting) await tellStopped(tx, clock, steer);
  }
  if (waiting.length) {
    // The first sweep may be three minutes away. Allow for the job clock starting at transaction open.
    if (!reporting) await addJob(tx, SWEEP_JOB, {}, SWEEP_SECONDS + 1);
    lines.push(`${waiting.join(", ")} ${waiting.length === 1 ? "was" : "were"} ${onTheWay}. You'll get an update within about a minute.`);
  }
  return lines.join(" ") || undefined;
}

/** Those its node holds for the task's next run (`onReceipt`) too. */
async function dropHeld(tx: Tx, clock: Clock, task: Task): Promise<void> {
  const dropped = await tx<{ data: Steer }[]>`update steers set held = 0 where task_id = ${task.taskId} and stage = 'queued'
    and (held = 1 or (data ->> 'held')::boolean or ${!task.threadRef}) returning data`;
  for (const { data } of dropped) await drop(tx, clock, data, task.state === "failed" ? `${task.taskId} failed to start.` : `${task.taskId} was cancelled.`);
}

async function drop(tx: Tx, clock: Clock, steer: Steer, detail: string): Promise<Steer> {
  const done: Steer = { ...steer, stage: "failed", detail };
  delete done.held;
  await put(tx, done);
  await emit(tx, clock, done, "steer.failed");
  return done;
}

/** The run it was bound to never went out (the machine was away): it and its riders are held again. */
export async function rehold(tx: Tx, id: string): Promise<void> {
  const n = steerN(id) ?? 0;
  for (const { data } of await tx<{ data: Steer }[]>`select data from steers where n = ${n} or rides_with = ${n} order by n for update`) {
    if (!("taskId" in data.target) || data.stage !== "queued") continue;
    await put(tx, { ...data, held: true, detail: `queued until ${data.target.taskId} starts; it gets this with its next run` });
    await hold(tx, data.id);
  }
}

/** A task's run was cut for steer run `runId`, which never ran: its steers claude never took in are held again; their words. */
export async function holdUnrun(tx: Tx, taskId: string, runId: string): Promise<string[]> {
  const out: string[] = [];
  for (const { data, message: m } of await tx<{ data: Steer; message: string | null }[]>`select data, message from steers where task_id = ${taskId} and run_id = ${runId} and held = 0 order by n for update`) {
    if (data.held || data.deliveredAt !== undefined || (data.stage !== "queued" && data.stage !== "failed")) continue;
    const text = m ?? data.text;
    await put(tx, { ...data, stage: "queued", held: true, detail: `its run never began; it goes again with ${taskId}'s resumed run` });
    await hold(tx, data.id, text);
    out.push(text);
  }
  return out;
}

/** The queue gave up on a steer's write: past its limit (`ttl`), or the node refused it. */
export async function expired(tx: Tx, clock: Clock, id: string, reason: "ttl" | "refused"): Promise<void> {
  const got = await get(tx, id);
  if (!got || got.data.stage !== "queued" || got.data.held) return;
  const steer: Steer = {
    ...got.data,
    stage: reason === "ttl" ? "expired" : "failed",
    detail: reason === "ttl" ? `${got.data.thread.machineId} stayed offline past the queue's limit` : "the node refused it",
  };
  await put(tx, steer);
  await emit(tx, clock, steer, "steer.failed");
}

/** A queued steer the node may have, past the queue's limit: it waits for its machine to come back online (the hub's `waitingOn`). */
export async function waitingOn(tx: Tx, id: string, machineId: string): Promise<void> {
  const got = await get(tx, id);
  if (!got || got.data.stage !== "queued") return;
  await put(tx, { ...got.data, detail: `waiting for ${machineId} to come back online` });
}

const rankOf = (stage: SteerStage) => (stage === "queued" ? 0 : stage === "delivered" ? 1 : 2);
const isFinal = (stage: SteerStage) => !["queued", "delivered"].includes(stage);

export async function checkPendingAcks(tx: Tx, clock: Clock, runId?: string): Promise<void> {
  const rows = await tx<{ machine_id: string; pending_ack: string }[]>`
    select machine_id, pending_ack from steers where pending_ack is not null
      and (${runId ?? null}::text is null or run_id = ${runId ?? null}) order by n for update`;
  for (const row of rows) await onReceipt(tx, clock, row.machine_id, JSON.parse(row.pending_ack) as SteerReceipt);
}

/** A node's receipt, in the transaction that writes its machine's event. Receipts replay after a link drop: one that doesn't move the steer forward is passed over. */
export async function onReceipt(tx: Tx, clock: Clock, machineId: string, r: SteerReceipt): Promise<void> {
  const holds = r.stage === "queued" && r.heldForRecovery === true;
  // Before the steer's row, as a cancel takes them: it sees this hold, or this sees the cancel.
  const [task] = holds ? await tx<{ state: string }[]>`select state from tasks where 'T' || n = (select task_id from steers where n = ${steerN(r.steerId) ?? null}) for share` : [];
  const [got] = await tx<{ data: Steer; held: string; answer_to: string | null; receipt_timeout: boolean; pending: boolean }[]>`
    select data, held, answer_to, receipt_timeout, pending_ack is not null as pending from steers where n = ${steerN(r.steerId) ?? null} for update`;
  if (!got) return void console.warn(`a receipt for an unknown steer ${r.steerId}`);
  const steer = { ...got.data };
  if (steer.id !== r.steerId || steer.thread.machineId !== machineId || steer.thread.threadId !== r.sessionId || steer.runId !== r.runId) return void console.warn(`a receipt for ${r.steerId} from another thread`);
  // Held again for its task's resumed run: what its earlier run says of it is over.
  if (Number(got.held) === 1) return;
  // A sweep is a timeout, not a node refusal. A link can replay proof after that deadline.
  if (got.receipt_timeout) {
    steer.stage = steer.deliveredAt === undefined ? "queued" : "delivered";
    delete steer.detail;
  }
  if (isFinal(steer.stage)) return;
  // The node holds this input for the session's next run, whatever became of its first one: said on the displayed steer
  // only, as `takeHeld` must not send it too, and the later run's receipts count.
  if (holds) {
    if (steer.held) return;
    const { deliveredAt: _d, how: _h, stoppedTool: _t, seenAt: _s, ...rest } = steer;
    const kept: Steer = { ...rest, stage: "queued", held: true };
    await put(tx, kept);
    // A cancel came first: no run comes that would bring it.
    if (task?.state === "cancelled" && "taskId" in steer.target) {
      const dropped = await drop(tx, clock, kept, `${steer.target.taskId} was cancelled.`);
      await tellStopped(tx, clock, dropped);
    }
    return;
  }
  if (rankOf(r.stage) <= rankOf(steer.stage)) return;
  // A late failure of the run cannot take back an input already delivered.
  if (steer.deliveredAt && "taskId" in steer.target && (r.stage === "failed" || r.stage === "expired" || r.stage === "withdrawn")) return;
  // Older linked OpenAI nodes report RunStarted before even a refused prompt. Keep the steer
  // pending until a receipt carries Seen or a reply. Other providers keep their existing contract.
  const unconfirmed = r.stage === "acknowledged" && "taskId" in steer.target && !steer.held && steer.seenAt === undefined;
  if (machineId !== RUNNER_ID && (r.stage === "delivered" || unconfirmed) && r.seenAt === undefined) {
    const [thread] = await tx<{ model: string | null; last_run_id: string | null; last_run_status: string | null }[]>`
      select data ->> 'model' as model, last_run_id, last_run_status from threads where machine_id = ${machineId} and thread_id = ${r.sessionId}`;
    if (got.pending || providerOfModel(thread?.model ?? "") === "openai") {
      // A linked stop is reported only here, before Seen. Keep that verified boundary for this run
      // without marking the steer delivered, closing its question or crediting it to a later run.
      if (r.how === "stopped" && steer.mode === "now" && "workstreamId" in steer.target) {
        await tx`update steers set data = jsonb_set(data, '{how}', '"stopped"'::jsonb) where n = ${steerN(r.steerId) ?? null} and run_id = ${r.runId}`;
      }
      if (r.stage === "delivered") return;
      const [end] = await tx<{ type: string }[]>`select type from events where machine_id = ${machineId} and thread_id = ${r.sessionId}
        and type in ('thread.failed', 'thread.interrupted', 'thread.completed') and data #>> '{data,runId}' = ${r.runId} order by seq desc limit 1`;
      if (!end && !(thread?.last_run_id === r.runId && thread.last_run_status === "completed")) {
        if (!got.pending) {
          await tx`update steers set pending_ack = ${JSON.stringify(r)} where n = ${steerN(r.steerId) ?? null}`;
          await sweepDue(tx, SWEEP_SECONDS);
        }
        return;
      }
      if (end && end.type !== "thread.completed") r = { ...r, stage: "failed", reason: "the run ended without confirming the input" };
    }
  }
  delete steer.held;
  if (steer.detail === onTheWay) delete steer.detail;
  const first = steer.stage === "queued";
  const alreadyObserved = steer.seenAt !== undefined;
  const at = clock.now();
  let delivered: number | undefined;
  let acked: number | undefined;
  steer.stage = r.stage;
  if (steer.seenAt === undefined && r.seenAt !== undefined) steer.seenAt = r.seenAt;
  if (r.stage === "delivered") {
    steer.deliveredAt = r.at;
    if (r.how !== undefined) steer.how = r.how;
    else delete steer.how;
    if (r.stoppedTool !== undefined) steer.stoppedTool = r.stoppedTool;
    else delete steer.stoppedTool;
  } else if (r.stage === "acknowledged") {
    steer.ackedAt = r.at;
    if (r.excerpt !== undefined) steer.ackExcerpt = r.excerpt;
    else delete steer.ackExcerpt;
    acked = at;
  } else if (r.stage === "failed" || r.stage === "expired") {
    if (r.reason !== undefined) steer.detail = jsTake(r.reason, 400);
    else delete steer.detail;
  }
  // A replayed ACK or Seen can skip delivery. A bare end proves neither delivery nor observation.
  const observed = r.stage === "acknowledged" || (r.seenAt !== undefined && (r.stage === "delivered" || r.stage === "unacknowledged"));
  if (observed) steer.deliveredAt ??= r.at;
  // A replayed hosted tool-only completion can establish delivery without an ACK or Seen.
  // Do not infer the time of a model request or resolve a question from that alone.
  if (!steer.deliveredAt && r.stage === "unacknowledged" && machineId === RUNNER_ID) {
    const [completed] = await tx`select 1 from ${computerRuns(tx)} r where session_id = ${r.sessionId} and run_id = ${r.runId}
      and info ->> 'startedAt' is not null and info ->> 'status' = 'completed'`;
    if (completed) steer.deliveredAt = r.at;
  }
  if (observed && !alreadyObserved && steer.by.kind !== "agent" && "taskId" in steer.target) await answered(tx, steer.target.taskId, got.answer_to, Date.parse(steer.queuedAt));
  if (first && steer.deliveredAt !== undefined) {
    delivered = at;
    if (got.receipt_timeout && steer.stage === "delivered") await sweepDue(tx, SWEEP_SECONDS);
  }
  await put(tx, steer, delivered, acked);
  await emit(tx, clock, steer, eventType(r.stage));
  if (first) await tellStopped(tx, clock, steer);
}

function eventType(stage: SteerStage) {
  switch (stage) {
    case "queued":
      return "steer.queued" as const;
    case "delivered":
      return "steer.delivered" as const;
    case "acknowledged":
      return "steer.acknowledged" as const;
    case "unacknowledged":
      return "steer.unacknowledged" as const;
    case "withdrawn":
      return "steer.withdrawn" as const;
    default:
      return "steer.failed" as const;
  }
}

const targetName = (s: Steer) => ("workstreamId" in s.target ? `the lead of ${s.target.workstreamId}` : s.target.taskId);

function summary(s: Steer): string {
  const to = targetName(s);
  switch (s.stage) {
    case "queued":
      return s.by.kind === "agent" ? `${s.id} from ${s.by.taskId} to ${to}: '${oneLine(s.text, 120)}'` : `${s.id} to ${to}: '${oneLine(s.text, 120)}'`;
    case "delivered":
      return s.how === "stopped" && s.stoppedTool !== undefined ? `${s.id} reached ${to}: it stopped \`${oneLine(s.stoppedTool, 80)}\`` : `${s.id} reached ${to}`;
    case "acknowledged":
      return `${to} acknowledged ${s.id}`;
    case "unacknowledged":
      return `${to} did not acknowledge ${s.id}`;
    case "withdrawn":
      return `${s.id} to ${to} withdrawn`;
    case "failed":
      return `${s.id} to ${to} failed`;
    default:
      return `${s.id} to ${to} expired undelivered`;
  }
}

async function emit(tx: Tx, clock: Clock, steer: Steer, type: ReturnType<typeof eventType>): Promise<void> {
  const queued = type === "steer.queued";
  const data: Record<string, unknown> = { steerId: steer.id, workstreamId: steer.workstreamId };
  if ("taskId" in steer.target) data.taskId = steer.target.taskId;
  data.stage = steer.stage;
  if (steer.how !== undefined) data.how = steer.how;
  if (steer.ackExcerpt !== undefined) data.excerpt = steer.ackExcerpt;
  if (queued) {
    data.text = jsTake(steer.text, 120);
    data.mode = steer.mode;
    data.by = steer.by;
  }
  if (type === "steer.failed" && steer.detail !== undefined) data.reason = steer.detail;
  if (steer.held !== undefined) data.held = steer.held;
  await append(tx, clock, { at: isoMs(clock.now()), type, machineId: steer.thread.machineId, threadId: steer.thread.threadId, summary: jsTake(summary(steer), 200), data });
  if (steer.by.kind === "agent" && !queued) await onSteer(tx, clock, steer);
}

/** Withdraws a steer still queued: from the write queue, or from claude's own queue. Only its sender may. Waits on the machine, so it holds no transaction while it does. */
export async function withdraw(service: Service, team: string, caller: Caller, id: string): Promise<Steer> {
  const { db, clock } = service;
  const taken = (s: Steer) =>
    invalid(`${id} was already delivered${s.deliveredAt === undefined ? "" : ` at ${s.deliveredAt.slice(11, 19)}`}.`, "Once delivered it cannot be unsaid; send another steer saying what changed.");
  const first = await db.transaction(team, async (tx) => {
    const got = await get(tx, id);
    if (!got || !allows(caller, "read", got.data.thread.machineId)) throw notFound(`steer ${id}`);
    const steer = got.data;
    if (got.by !== `key:${caller.keyId}`) throw new ToolError("forbidden", `${id} was sent from another device; only its sender can withdraw it.`);
    if (steer.stage === "withdrawn") return { done: steer };
    // Its receipt's own words, as the agent may have got it.
    if (steer.stage === "failed" && steer.detail) throw invalid(`${id} can't be withdrawn: ${steer.detail}`);
    if (steer.stage === "failed" || steer.stage === "expired") throw invalid(`${id} never reached the agent; there is nothing to withdraw.`);
    if (steer.stage !== "queued") throw taken(steer);
    // Held for a task's next run: take its text back out of the task's pending message.
    const [heldRow] = await tx<{ message: string | null }[]>`select message from steers where n = ${steerN(id) ?? 0} and held = 1`;
    if (heldRow?.message != null && "taskId" in steer.target) {
      if (!(await steerTasks(service).tasks.takeBack(tx, steer.target.taskId, heldRow.message))) throw taken(steer);
      await tx`update steers set held = 0 where n = ${steerN(id) ?? 0}`;
      const done: Steer = { ...steer, stage: "withdrawn" };
      delete done.detail;
      delete done.held;
      await put(tx, done);
      await emit(tx, clock, done, "steer.withdrawn");
      return { done };
    }
    // A resumed run can carry other senders' words too. Neither the queue nor a machine can
    // withdraw just one part of that run. Never drop it on the authority of one sender.
    const [shared] = await tx`select 1 from steers where run_id = ${steer.runId} and n <> ${steerN(id) ?? null} and held = 0 limit 1`;
    if (shared) throw invalid(`${id} is bundled with other messages and cannot be withdrawn separately.`);
    if (await queueWithdraw(tx, clock, id)) return { withdrawn: steer };
    return { fromRun: steer };
  });
  if ("done" in first) return first.done as Steer;
  if ("fromRun" in first) {
    // Not in the queue any more: claude's own queue may still hold it.
    const steer = first.fromRun as Steer;
    let dropped = false;
    try {
      const out = await executors(service).call(team, steer.thread.machineId, "send", { op: "withdraw", sessionId: steer.thread.threadId, runId: steer.runId }, READ_TIMEOUT_MS);
      dropped = out.kind === "withdrawn" && out.cancelled;
    } catch (error) {
      throw new ToolError("failed", error instanceof Error ? error.message : String(error));
    }
    if (!dropped) throw taken((await db.transaction(team, (tx) => get(tx, id)))?.data ?? steer);
  }
  return await db.transaction(team, async (tx) => {
    const now = (await get(tx, id))?.data;
    if (!now) throw notFound(`steer ${id}`);
    if (now.stage === "withdrawn") return now;
    const done: Steer = { ...now, stage: "withdrawn" };
    await put(tx, done);
    await emit(tx, clock, done, "steer.withdrawn");
    return done;
  });
}

/**
 * `leads.steer_sweep`: closes steers whose receipt can no longer come, their thread stopped running at least
 * RECEIPT_GRACE ago without one; one still in the write queue is left to the queue's own expiry. Comes again while any
 * of the team's steers waits.
 */
export async function sweep({ tx, clock, service }: Run): Promise<void> {
  await checkPendingAcks(tx, clock);
  const now = clock.now();
  // A stopped task cannot start another run. A stale thread, start lease or unverified ACK must not keep it waiting.
  const stopped = await tx<{ data: Steer }[]>`select data from steers s where stage = 'queued' and queued_ms <= ${now - SWEEP_SECONDS * 1000}
    and exists (select 1 from tasks t where t.n = substr(s.task_id, 2)::bigint and t.state = 'cancelled') order by n for update`;
  for (const { data } of stopped) {
    const done: Steer = { ...data, stage: "failed", detail: UNKNOWN_DELIVERY };
    delete done.held;
    await put(tx, done, undefined, undefined, true);
    await emit(tx, clock, done, "steer.failed");
    await tellStopped(tx, clock, done);
  }
  const open = await tx<{ data: Steer; rides_with: string | null }[]>`
    select data, rides_with from steers where stage in ('queued', 'delivered') and held = 0 and pending_ack is null
      and not exists (select 1 from leases where name = 'start:' || steers.task_id and expires_at > now())
      and coalesce(delivered_ms, queued_ms) <= ${now - RECEIPT_GRACE_MS} order by n for update`;
  for (const { data: steer, rides_with } of open) {
    if (steer.held) continue;
    if (await hasSteer(tx, rides_with === null ? steer.id : `S${rides_with}`)) continue;
    const status = (await ports(service).sources.thread(tx, steer.thread))?.status;
    if (status === "running" || status === "waiting") continue;
    const m = steer.thread.machineId;
    const [stage, why]: [SteerStage, string] =
      steer.stage === "delivered"
        ? ["unacknowledged", `no reply came back from ${m}: its node restarted, or is older than this workspace`]
        : ["failed", `${m}'s node lost it before the agent took it in: it restarted, or is older than this workspace`];
    const done: Steer = { ...steer, stage, detail: why };
    await put(tx, done, undefined, undefined, true);
    await emit(tx, clock, done, eventType(stage));
  }
  const [left] = await tx`select 1 from steers where (stage in ('queued', 'delivered') and held = 0) or pending_ack is not null limit 1`;
  if (left) await sweepDue(tx, SWEEP_SECONDS);
}

/** The team's sweep, unless one already waits: a sweep that runs comes again while any steer is open. */
async function sweepDue(tx: Tx, inSeconds: number): Promise<void> {
  await tx`
    insert into jobs (kind, data, due_at) select ${SWEEP_JOB}, '{}'::jsonb, now() + make_interval(secs => ${inSeconds})
    where not exists (select 1 from jobs where kind = ${SWEEP_JOB} and leased_until is null)`;
}

/** The "References:" lines for an agent: file paths verbatim, orders by id, title and state, PRs by URL. */
async function renderRefs(tx: Tx, caller: Caller, refs: IntakeRef[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of refs) {
    if (r.kind === "file") out.push(`  - \`${r.path}\``);
    else if (r.kind === "order") {
      const w = await workstreamGet(tx, r.workstreamId);
      if (!w || !allows(caller, "read", w.projectRef.machineId)) throw new ToolError("not_found", `No order ${r.workstreamId}.`, "Call orders_board to see open orders.");
      out.push(`  - ${w.workstreamId} '${oneLine(w.title, 120)}' (${w.state})`);
    } else out.push(`  - ${r.url}`);
  }
  return out;
}

const nextOf = (stage: SteerStage) => (stage === "queued" ? "Watch for steer.delivered, then steer.acknowledged or steer.unacknowledged, with events_wait." : undefined);

/**
 * Runs `work` in a transaction of the team's, then starts the ended tasks its steers continued: the tasks area's
 * retry passes over a closed order's tasks, so the start is asked for here. One that doesn't start stays queued.
 */
export async function steering<T>(service: Service, team: string, work: (run: SendRun) => Promise<T>): Promise<T> {
  const continued: string[] = [];
  const out = await service.db.transaction(team, (tx) => work({ tx, clock: service.clock, team, service, continued }));
  for (const taskId of continued) {
    await starts(service)
      .start(team, taskId)
      .catch((error: unknown) => console.warn(`steer: ${taskId} not started now, it stays queued: ${error instanceof Error ? error.message : String(error)}`));
  }
  return out;
}

/** `steer_send`: a person's words to an agent. */
export const steerSend = outside<"steer_send">(async (call, input: SteerSendInput): Promise<SteerSendOutput> => {
  const { caller, team, service } = call;
  requireHuman(caller, "steer_send");
  // The references first, as the hub renders them: a steer refused for one has put no file on the machine.
  const refs = input.refs?.length ? await service.db.transaction(team, (tx) => renderRefs(tx, caller, input.refs ?? [])) : [];
  const ids = input.attachments ?? [];
  let attached: string[] = [];
  if (ids.length > 0) {
    // The files go to the agent's machine, under the order's folder, before the steer is written.
    const target = input.target;
    const w = await service.db.transaction(team, async (tx) => {
      let workstreamId: string;
      let agent: Task | undefined;
      if ("workstreamId" in target) workstreamId = target.workstreamId;
      else {
        const task = await steerTasks(service).tasks.task(tx, target.taskId);
        if (!task) throw new ToolError("not_found", `No task ${target.taskId}.`);
        workstreamId = task.workstreamId;
        agent = task;
      }
      const found = await workstreamGet(tx, workstreamId);
      if (!found || !allows(caller, "read", found.projectRef.machineId)) throw unknownOrder(workstreamId);
      requireRole(caller, "operate", found.projectRef.machineId);
      await requireOrderAccount(tx, found, caller.person?.personId ?? null, agent);
      return found;
    });
    attached = await deliver(call, ids, w.projectRef, w.workstreamId, w.workstreamId);
  }
  const steer = await steering(service, team, (run) =>
    send(run, { kind: "human", caller }, { target: input.target, text: input.text, mode: input.mode ?? "queue", refs, attached, clientRequestId: input.clientRequestId, answerTo: (input as SteerSendInput & { answerTo?: string }).answerTo }),
  );
  const next = nextOf(steer.stage);
  return { ...steer, ...(next === undefined ? {} : { next }) } as SteerSendOutput;
});

/** `steer_withdraw`: only its sender, while it is still queued; waits on the machine. */
export const steerWithdraw = outside<"steer_withdraw">(async ({ caller, team, service }, input: SteerWithdrawInput): Promise<SteerWithdrawOutput> => {
  requireHuman(caller, "steer_withdraw");
  return { ...(await withdraw(service, team, caller, input.steerId)) } as SteerWithdrawOutput;
});

/** The lead's `task message`: the lead steers its own task, with the same modes and receipts. */
export async function taskMessage(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { taskId, message: text, now } = call as { taskId?: unknown; message?: unknown; now?: unknown };
  if (typeof taskId !== "string" || typeof text !== "string" || !text) throw invalid("Not a task message.");
  const crid = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  return await steering(service, team, async (run) => {
    const steer = await send(run, { kind: "lead", project: caller.projectRef, caller }, { target: { taskId }, text, mode: now === true ? "now" : "queue", refs: [], attached: [], clientRequestId: crid, answerTo: call.answerTo });
    const task = await steerTasks(service).tasks.task(run.tx, taskId);
    if (!task) throw new ToolError("not_found", `No task ${taskId}.`, "Call orders_board to see open orders and their agents.");
    const next = !task.threadRef ? "Message queued for delivery when the agent starts." : `${steer.id} ${steer.detail ?? "queued"}; awaiting a delivery receipt.`;
    return { task, next, steerId: steer.id };
  });
}

/**
 * A settled sign-in form of a task's browser session: the task is told at once, as its lead's message, in the caller's
 * transaction (the hub's `signInSettled`). False when the session is the lead's, which is woken as any request's.
 */
export async function signInTold(service: Service, tx: Tx, r: HumanRequest): Promise<boolean> {
  const sessionId = r.secureInput?.sessionId;
  const s = sessionId !== undefined ? await browserSession(tx, sessionId) : undefined;
  const same = s !== undefined && s.projectRef.machineId === r.projectRef.machineId && s.projectRef.projectId === r.projectRef.projectId;
  if (!s || s.taskId === undefined || !same) return false;
  const taskId = s.taskId;
  const state = (await steerTasks(service).tasks.task(tx, taskId))?.state;
  if (state !== "running" && state !== "idle" && state !== "done") return true;
  const [{ team }] = (await tx<{ team: string }[]>`select current_setting('fleetd.team')::uuid::text as team`) as [{ team: string }];
  const run: SendRun = { tx, clock: service.clock, team, service, continued: [] };
  try {
    await tx`savepoint sign_in_told`;
    await send(run, { kind: "lead", project: r.projectRef, settled: true }, { target: { taskId }, text: `${r.requestId}: ${requestOutcome(r).outcome}`, mode: "queue", refs: [], attached: [], clientRequestId: r.requestId });
    await tx`release savepoint sign_in_told`;
  } catch (error) {
    await tx`rollback to savepoint sign_in_told`;
    console.warn(`steer: sign-in ${r.requestId}: ${taskId} not told: ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
  // A task that had ended is continued by the steer: started once this commits, as `steering` starts one.
  startContinued(service, tx, run.continued);
  return true;
}

export async function commandRan(service: Service, tx: Tx, r: HumanRequest, taskId: string, text: string): Promise<void> {
  const { how } = await messageTask(tx, service.clock, r.projectRef, taskId, text);
  if (how === "starts") startContinued(service, tx, [taskId]);
}

function startContinued(service: Service, tx: Tx, continued: string[]): void {
  afterCommit(tx, (_db, at) => {
    for (const id of continued) {
      void starts(service)
        .start(at, id)
        .catch((error: unknown) => console.warn(`steer: ${id} not started now, it stays queued: ${error instanceof Error ? error.message : String(error)}`));
    }
  });
}

/**
 * The executor's receipts reach the steers, set once per instance beside the sinks other areas set; and the tasks
 * area's starts reach the steers held for a task's next run, and the write queue's expiries close their steers.
 */
export function steerSink(service: Service): void {
  const sinks = executors(service).sinks;
  if (sinks.steer === undefined) sinks.steer = (tx, machineId, receipt) => onReceipt(tx, service.clock, machineId, receipt);
  Object.assign(taskSteers, { takeHeld, launched, cancelled, dropHeld, rehold, holdUnrun });
  queueSteer(service).authorize = async (tx, thread, wake, steer) => {
    if (wake) await checkQueuedWake(tx, ports(service), thread, wake);
    if (!steer) return;
    const [row] = await tx<(SteerRow & { task_id: string | null })[]>`select task_id, data, by from steers where n = ${steerN(steer.id) ?? 0}`;
    const target = await ports(service).directory.agentOf(tx, thread);
    if (target?.agent.kind === "task" && target.agent.taskId !== row?.task_id) throw notFound(`steer ${steer.id}`);
    if (target?.agent.kind === "lead" && (!row || row.task_id || !(await orderSender(tx, target.projectRef, row.data, row.by, target.projectRef.machineId)))) {
      throw notFound(`steer ${steer.id}`);
    }
    if (!row?.task_id) return;
    const task = await steerTasks(service).tasks.task(tx, row.task_id);
    if (!task) throw notFound(`task ${row.task_id}`);
    if (row.by.startsWith("key:")) {
      const caller = await getKey(tx, row.by.slice(4));
      const order = await workstreamGet(tx, task.workstreamId);
      if (!caller || caller.revokedAt || !order) throw notFound(`steer ${steer.id}`);
      await requireOrderAccount(tx, order, caller.person?.personId ?? null, task);
    }
  };
  queueSteer(service).expired = (tx, clock, id, reason) => expired(tx, clock, id, reason);
  // One the node may have, past the queue's limit, says it waits for its machine, not "until" a time long past.
  queueSteer(service).waiting = (tx, _clock, id, machineId) => waitingOn(tx, id, machineId);
}

// Steering: a person's (or a lead's) words to a running agent, sent straight to
// its thread as one short message, never through the wake debounce or with the digest. `queue` is read once
// the agent's running tool calls finish and never cuts one; `now` stops its current step. Every steer has a receipt the node decides from
// claude's own frames, stored here and emitted as `steer.*` events.
import type { KnownHubEventType, ProjectRef, Steer, SteerBy, SteerMode, SteerStage, SteerTarget, Task, ThreadRef } from "../../shared/contracts.ts";
import { companyOf } from "../../shared/ai_models.ts";
import type { SteerReceipt } from "../../shared/sessions.ts";
import { diskFull, NotImplemented, ToolError } from "../../shared/errors.ts";
import { allows } from "../auth/index.ts";
import type { Hub } from "../api/hub.ts";
import { requireRole } from "../api/grants.ts";
import type { Caller } from "../api/registry.ts";
import { jsTake } from "../chat/index.ts";
import { uuidFrom } from "../executor/index.ts";
import { launchIds } from "../executor/launch_call.ts";
import { withdraw as withdrawRun } from "../executor/sessions.ts";
import { renderEvent } from "../leads/events.ts";
import type { CallerAgent } from "../lead_calls/types.ts";
import { requireOrderAccount, requireTaskAccount, requireTurnAccount } from "../leads/order_account.ts";
import { bindInput } from "../leads/inputs.ts";
import { leads } from "../leads/index.ts";
import { isClosed } from "../leads/records.ts";
import { threadOf } from "../leads/stored.ts";
import { leadWakes } from "../leads/seams.ts";
import { prompts } from "../prompts/store.ts";
import { writeQueue } from "../queue/index.ts";
import * as repos from "../repos/store.ts";
import { events, THREAD_END_TYPES_SQL } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { requestId } from "../tasks/launch.ts";
import { TaskRecords } from "../tasks/records.ts";
import { askAnswered, oneLine, onSteer } from "./dm.ts";
import * as steers from "./store.ts";

export const STEER_TEXT_MAX = 20_000;
export const QUEUED_AT_START = "Message queued for delivery when the agent starts.";
/** How long a steer may wait for its next receipt on a thread that is no longer running. */
export const RECEIPT_GRACE_MS = 120_000;

/** Who sends a steer: a person's key, a lead for a task of its own project, or a task's agent for another agent of its
 * project (one recipient of its agent message, `dm.ts`). */
export type By = { kind: "human"; caller: Caller } | { kind: "lead"; project: ProjectRef; agent: CallerAgent; thread?: ThreadRef } | { kind: "agent"; from: Task; message: string };

const stored = (by: By) => (by.kind === "human" ? `key:${by.caller.keyId}` : by.kind === "lead" ? "lead" : `agent:${by.from.taskId}`);
const steerBy = (by: By): SteerBy =>
  by.kind === "human" ? { kind: "human", keyName: by.caller.name } : by.kind === "lead" ? { kind: "lead" } : { kind: "agent", taskId: by.from.taskId, messageId: by.message };

export type SteerRequest = {
  answerTo?: string;
  target: SteerTarget;
  text: string;
  mode: SteerMode;
  /** Rendered "References:" lines and delivered attachment paths. */
  refs: string[];
  attached: string[];
  clientRequestId: string;
};

/** What the tasks area does for a steer to a task that isn't running (hub/tasks `message`, `take_back`). */
export type SteerTasks = {
  hasSlot?(taskId: string): boolean;
  /** Adds `text` to the task's next run (a queued task's start, an ended one's continuation). */
  message(caller: { projectRef: ProjectRef; by: string }, taskId: string, text: string, hold?: () => void): Promise<void>;
  /** Takes `message` back out of the task's pending message; false once it went out. */
  takeBack(taskId: string, message: string): Promise<boolean>;
  /** Keeps another agent's message for a task's next run without starting one (tasks `holdMessage`). */
  holdMessage(taskId: string, text: string, hold?: () => void): Promise<void>;
  /** When the task asked the `ask_lead` question no message has answered yet. */
  askedAt(taskId: string): number | undefined;
  answered(taskId: string, answerTo?: string, queuedMs?: number): void;
  /** A done task of an open order is woken by other agents' messages, batched: a wake is due for it (if one isn't
   * yet), and this says what it still waits on, if anything (its wait_ci, a Monitor), and in how many ms the wake goes.
   * Undefined: it isn't woken: it failed, or is a review that waits on nothing (tasks `wakeForMessage`). */
  wakeForMessage(taskId: string): { on?: string; inMs: number } | undefined;
  /** What the ended task still waits on, which wakes it by itself (its wait_ci, a Monitor); undefined: nothing. */
  waitingOn(taskId: string): string | undefined;
  /** Whether a message wake is due for the task. */
  wakeDue(taskId: string): boolean;
  /** Why the ended task can't run again (its order closed): the line and its fix (tasks `closedOrder`). */
  closedOrder(taskId: string): [string, string] | undefined;
};

/** The tasks area's part: set by it when it starts; until then a steer to a task that isn't running can't be held. */
export const steerTasks = (hub: Hub) =>
  hub.area<SteerTasks>("steer_tasks", () => ({
    message: async () => {
      throw new NotImplemented("src/hub/tasks (a task's next-run message)");
    },
    takeBack: async () => false,
    holdMessage: async () => {
      throw new NotImplemented("src/hub/tasks (a task's next-run message)");
    },
    askedAt: () => undefined,
    answered: () => {},
    wakeForMessage: () => undefined,
    waitingOn: () => undefined,
    wakeDue: () => false,
    closedOrder: () => undefined,
  }));

type Resolved = { projectRef: ProjectRef; workstreamId: string; title: string; task?: Task; thread: ThreadRef };

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);
const notFound = (what: string) => new ToolError("not_found", `No ${what}.`, "Call orders_board to see open orders and their agents.");

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

export function resolveSteer(hub: Hub, by: By, target: SteerTarget): Resolved {
  const records = leads(hub).records;
  if ("workstreamId" in target) {
    const w = records.workstreamGet(target.workstreamId);
    if (!w) throw notFound(`order ${target.workstreamId}`);
    const r = w.projectRef;
    if (by.kind === "human") {
      if (!allows(by.caller, "read", r.machineId)) throw notFound(`order ${target.workstreamId}`);
      requireRole(by.caller, "operate", r.machineId);
    }
    if (isClosed(w.state)) throw invalid(`${target.workstreamId} has ended; its lead no longer works on it.`, "Tell the bot's lead in its chat (chat_send).");
    // A steer into an order is its sender's own word to its agents: theirs to give on the order's account.
    if (by.kind === "human") requireOrderAccount(hub, r, w.workstreamId, by.caller);
    // An archived project's lead takes no turn (W79): this says why first.
    const holder = repos.holders(hub.db.conn, r)[0];
    if (holder) {
      throw invalid(
        `This bot is archived: its directory is repo ${holder.repo.name} of bot ${holder.project.projectId} on ${holder.project.machineId}.`,
        "Write to that bot's lead instead; project_repo_remove takes the repo out of it and brings this bot back.",
      );
    }
    const lead = records.leadGet(r);
    if (!lead) throw invalid(`${target.workstreamId}'s bot has no lead running yet.`, "Start it with lead_start, then steer it.");
    return { projectRef: r, workstreamId: w.workstreamId, title: w.title, thread: threadOf(lead) };
  }
  const task = TaskRecords.get(hub.db.conn, target.taskId)?.task;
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
  const order = requireTaskAccount(hub, task, by.kind === "human" ? by.caller : undefined);
  if (task.state === "cancelled") throw invalid(`${target.taskId} was cancelled.`, "Spawn a new task for the remaining work.");
  if (isClosed(order.state)) {
    const closed = steerTasks(hub).closedOrder(task.taskId);
    if (closed) throw invalid(...closed);
    throw invalid(`${task.workstreamId} has ended.`, "Open a new order for the remaining work.");
  }
  let thread = task.threadRef;
  if (!thread) {
    if (task.state !== "queued" || by.kind === "human") throw invalid(`${target.taskId} has not started yet.`, "Wait for it to start.");
    const { sessionId } = launchIds(r.machineId, requestId(task, [String(task.attempt)]));
    thread = { machineId: r.machineId, threadId: sessionId };
  }
  return { projectRef: r, workstreamId: task.workstreamId, title: order.title, task, thread };
}

function references(refs: string[], attached: string[]): string {
  let out = "";
  if (refs.length > 0) out += `\nReferences:\n${refs.join("\n")}`;
  if (attached.length > 0) out += `\nAttached:\n${attached.join("\n")}`;
  return out;
}

/** What the agent receives (`steer.message`, editable like every prompt). */
function message(hub: Hub, steer: Steer, to: Resolved, by: By, req: SteerRequest): string {
  const scope = to.task ? `${to.task.taskId} (${to.task.kind}) for ${to.workstreamId}` : `${to.workstreamId} '${oneLine(to.title, 80)}'`;
  const set = to.task && !to.task.threadRef ? prompts(hub.db).current(to.projectRef) : prompts(hub.db).forThread(to.thread.machineId, to.thread.threadId);
  if (by.kind === "agent") {
    return set.render("agent.message", { id: by.message, from: by.from.taskId, fromTitle: oneLine(by.from.title, 80), scope, text: oneLine(req.text, STEER_TEXT_MAX) });
  }
  return set.render("steer.message", {
    id: steer.id,
    who: by.kind === "human" ? "the human" : "your lead",
    scope: req.answerTo ? `${scope}, answer to ${req.answerTo}` : scope,
    text: oneLine(req.text, STEER_TEXT_MAX),
    references: references(req.refs, req.attached),
  });
}

const hhmm = (iso: string) => iso.slice(11, 16) || iso;

/** A send's run id, as the executor derives it (executor `send_run_id`). */
export const sendRunId = (r: ThreadRef, clientRequestId: string) => uuidFrom(`send\n${r.machineId}\n${r.threadId}\n${clientRequestId}`);

/** When this hub process started taking steers (the steer loops' start, else its first send). */
export const steersSince = (hub: Hub): number => hub.area("steer_since", (h) => nowMs(h.clock));

/**
 * Whether a stored steer's first send may have been cut (the hub that stored it died before the node answered): stored
 * by an earlier hub process, still queued under its own request's run, neither held for a run nor waiting in the
 * offline queue. A retry sends it then; were it sent already, the node knows its run id and answers as it did. One
 * this process stored was sent, or is being sent, by the call that stored it.
 */
function cut(hub: Hub, steer: Steer, crid: string): boolean {
  if (steer.stage !== "queued" || steer.held || steer.runId !== sendRunId(steer.thread, crid)) return false;
  const stored = hub.db.all<{ queued_ms: number }>("SELECT queued_ms FROM steers WHERE n = ?", [steers.steerN(steer.id) ?? 0])[0]?.queued_ms;
  return stored !== undefined && stored < steersSince(hub) && !steers.isHeld(hub.db, steer.id) && !writeQueue(hub).hasSteer(steer.id);
}

/**
 * Sends a steer: stored as `queued`, then straight to the agent's thread (or the offline queue). A retried request (the
 * same key and clientRequestId) returns the stored steer and sends nothing.
 */
export async function send(hub: Hub, by: By, req: SteerRequest): Promise<Steer> {
  const to = resolveSteer(hub, by, req.target);
  // The lead passing on what one person alone asked. Its answer to its agent's own question is the order's own work
  // (the store takes `answerTo` only for a question that agent still has open).
  if (by.kind === "lead" && to.task && req.answerTo === undefined) {
    requireTurnAccount(hub, { projectRef: by.project, agent: by.agent, threadId: by.thread?.threadId }, to.workstreamId, to.task);
  }
  const crid = `steer:${stored(by)}:${req.clientRequestId}`;
  const now = nowMs(hub.clock);
  const text = jsTake(req.text, STEER_TEXT_MAX);
  if (!text) throw invalid("The steer has no text.");
  const seam = steerTasks(hub);
  const needsSlot = to.task && (to.task.state !== "running" || seam.hasSlot?.(to.task.taskId) === false);
  const draft: Steer = {
    id: "S1",
    target: req.target,
    workstreamId: to.workstreamId,
    thread: to.thread,
    runId: sendRunId(to.thread, crid),
    by: steerBy(by),
    mode: req.mode,
    text,
    stage: "queued",
    queuedAt: isoMs(now),
    ...(needsSlot ? { held: true } : {}),
  };
  const ins = steers.insert(hub.db, {
    steer: draft, by: stored(by), queuedMs: now, request: crid,
    ...(req.answerTo !== undefined ? { answerTo: req.answerTo } : {}),
    ...(to.task ? { taskId: to.task.taskId } : {}),
  });
  let steer = ins.steer;
  if (!ins.created && !to.task && (steer.thread.machineId !== to.thread.machineId || steer.thread.threadId !== to.thread.threadId)) return steer;
  if (!ins.created && !cut(hub, steer, crid)) return steer;
  if (ins.created) {
    emit(hub, steer, "steer.queued");
    if (by.kind === "human" && to.task) tellLead(hub, steer, to.task);
  }
  const body = message(hub, steer, to, by, req);
  steers.keepMessage(hub.db, steer.id, body);
  // Only make this steer eligible for takeHeld under the task lock, alongside its text: a concurrent
  // continuation must not collect its receipt tag without the message.
  const hold = () => steers.hold(hub.db, steer.id, body);
  // A peer can continue a task waiting on its lead, without answering its question. A done task of an open order
  // is woken with it, together with whatever else agents send it within the wake's batch, at most one wake per gap, and
  // so is a reply to one that still waits (a wait_ci or Monitor of its own): that wake keeps its wait armed, and wakes
  // it once, not twice. A failed one, or a review that waits on nothing, keeps it for a run its lead starts.
  const answers = (id: string) => by.kind === "agent" && askAnswered(hub.db, id, by.from.taskId, by.message) !== undefined && seam.waitingOn(id) === undefined;
  if (by.kind === "agent" && to.task && ["done", "failed", "idle"].includes(to.task.state) && seam.askedAt(to.task.taskId) === undefined && !answers(to.task.taskId)) {
    const id = to.task.taskId;
    await seam.holdMessage(id, body, hold);
    const current = steers.get(hub.db, steer.id)?.steer;
    if (current && (!current.held || current.stage !== "queued")) return current;
    const wake = seam.wakeForMessage(id);
    const within = wake && `this wakes it within ${Math.ceil(wake.inMs / 1000)} s, together with what else is sent to it by then`;
    steer = {
      ...steer,
      detail:
        wake === undefined
          ? `${id} ${to.task.state === "failed" ? "has failed" : to.task.state === "idle" ? "is idle" : "has finished its review"} and isn't woken by agents: it gets this only if its lead continues it`
          : wake.on !== undefined
            ? `${id} has finished but waits on ${wake.on}: ${within}, and its wait stays armed`
            : `${id} has finished: ${within}`,
    };
    steers.put(hub.db, steer);
    return steers.get(hub.db, steer.id)?.steer ?? steer;
  }
  // A task that is not running gets it with its next run: held until then, and sent tagged with that run.
  if (to.task && needsSlot) {
    steer = { ...steer, detail: `queued until ${to.task.taskId} starts; it gets this with its next run` };
    steers.put(hub.db, steer);
    try {
      await seam.message({ projectRef: to.task.projectRef, by: stored(by) }, to.task.taskId, body, hold);
      return steers.get(hub.db, steer.id)?.steer ?? steer;
    } catch (error) {
      const current = steers.get(hub.db, steer.id)?.steer ?? steer;
      if (current.stage !== "queued") return current;
      fail(hub, current, (error as Error).message);
      throw error;
    }
  }
  try {
    if (!to.task && by.kind === "human" && by.caller.person && steer.runId) {
      bindInput(hub, to.projectRef, to.thread, steer.runId, { kind: "steer", personId: by.caller.person.personId });
    }
    const sent = await writeQueue(hub).send(to.thread, body, crid, undefined, { mode: req.mode === "now" ? "now" : "boundary", steer: steer.id, riders: [] });
    // A receipt can race the transport response (including a timeout).
    steer = steers.get(hub.db, steer.id)?.steer ?? steer;
    if (sent.queued && steer.stage === "queued" && !steer.held) {
      steer = { ...steer, detail: `waiting for ${to.thread.machineId} (until ${sent.queuedUntil ? hhmm(sent.queuedUntil) : ""})` };
      steers.put(hub.db, steer);
    }
    return steer;
  } catch (error) {
    const why = (error as Error).message;
    const current = steers.get(hub.db, steer.id)?.steer;
    if (current && current.stage !== "queued") return current;
    fail(hub, steer, why);
    throw new ToolError("failed", why);
  }
}

/** A person steered a task directly: its lead hears it at its next wake, so its plan doesn't fork from it. */
function tellLead(hub: Hub, steer: Steer, task: Task): void {
  const line = renderEvent({ kind: "agent_steered", task: task.taskId, steerKind: task.kind, steer: steer.id, text: steer.text });
  leadWakes(hub).trigger(task.projectRef, { kind: "line", line: "human", workstreamId: task.workstreamId, text: line });
}

/** The lead digest's line under an order: the human's latest direct steers to its tasks, and how each landed. */
export function digestLine(hub: Hub, workstreamId: string): string | undefined {
  let list: Steer[];
  try {
    list = steers.list(hub.db, workstreamId, 20);
  } catch {
    return undefined;
  }
  const parts = list
    .filter((s) => s.by.kind === "human" && "taskId" in s.target)
    .slice(0, 3)
    .map((s) => `${s.id} → ${(s.target as { taskId: string }).taskId} ${s.stage === "unacknowledged" ? "not acknowledged" : s.stage}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

// A replacement worker has no thread summary yet. Protect its run from the sweep, not from
// receipts: a fast node may already have confirmed the prompt before launch returns.
const launching = (hub: Hub) => hub.area("steer_launching", () => new Set<string>());

export function guardHandoff(hub: Hub, runId: string): () => void {
  const active = launching(hub);
  active.add(runId);
  return () => {
    active.delete(runId);
    // Only the sweep clock changes; the original queuedAt and any early receipts stay intact.
    hub.db.conn.query("UPDATE steers SET queued_ms = ? WHERE run_id = ? AND held = 0 AND stage = 'queued'").run(nowMs(hub.clock), runId);
  };
}

export function takeHeld(hub: Hub, taskId: string, thread: ThreadRef, clientRequestId: string | { runId: string }, message?: string): { id: string; riders: string[] } | undefined {
  const held = steers.heldForTask(hub.db, taskId, message);
  const last = held.pop();
  if (!last) return undefined;
  const runId = typeof clientRequestId === "string" ? sendRunId(thread, clientRequestId) : clientRequestId.runId;
  const leader: Steer = { ...last, runId, thread };
  delete leader.detail;
  delete leader.held;
  steers.bind(hub.db, leader);
  const riders: string[] = [];
  for (const r of held) {
    const rider: Steer = { ...r, runId, thread, detail: `sent with ${taskId}'s next run, together with ${leader.id}` };
    delete rider.held;
    try {
      steers.ride(hub.db, rider, leader.id);
      riders.push(rider.id);
    } catch {
      // A rider not bound stays held, as the Rust hub leaves it.
    }
  }
  return { id: leader.id, riders };
}

/** A task's run was cut for steer run `runId`, which never ran: its steers claude never took in are held again. */
export function holdUnrun(hub: Hub, taskId: string, runId: string): string[] {
  const out: string[] = [];
  for (const { steer, message: m } of steers.ofRun(hub.db, taskId, runId)) {
    if (steer.held || steer.deliveredAt !== undefined || (steer.stage !== "queued" && steer.stage !== "failed")) continue;
    const text = m ?? steer.text;
    const again: Steer = { ...steer, stage: "queued", held: true, detail: `its run never began; it goes again with ${taskId}'s resumed run` };
    try {
      steers.put(hub.db, again);
      steers.hold(hub.db, again.id, text);
      out.push(text);
    } catch (error) {
      console.warn(`unrun steer ${steer.id} not held again:`, error);
    }
  }
  return out;
}

/** A continuation never went out. Rehold the tags only when the task keeps the corresponding text. */
export function rehold(hub: Hub, id: string, failure?: string): void {
  for (const one of [id, ...steers.riders(hub.db, id).map((r) => r.id)]) {
    const got = steers.get(hub.db, one);
    if (!got || got.steer.stage !== "queued" || !("taskId" in got.steer.target)) continue;
    if (failure !== undefined) {
      fail(hub, got.steer, failure);
      continue;
    }
    const steer: Steer = { ...got.steer, held: true, detail: `queued until ${got.steer.target.taskId} starts; it gets this with its next run` };
    try {
      steers.put(hub.db, steer);
      steers.hold(hub.db, steer.id);
    } catch {
      // As the Rust hub: a steer not held again stays as it was.
    }
  }
}

/** The offline queue gave up on a steer's write: past its limit (`ttl`), or the node refused it. */
export function expired(hub: Hub, id: string, reason: "ttl" | "refused"): void {
  const got = steers.get(hub.db, id);
  if (!got || isFinal(got.steer.stage)) return;
  const steer: Steer = {
    ...got.steer,
    stage: reason === "ttl" ? "expired" : "failed",
    detail: reason === "ttl" ? `${got.steer.thread.machineId} stayed offline past the queue's limit` : "the node refused it",
  };
  try {
    steers.put(hub.db, steer);
    emit(hub, steer, "steer.failed");
  } catch {
    // As the Rust hub: a steer not stored stays as it was.
  }
}

/** A queued steer the node may have, past the queue's limit: it waits for its machine to come back online. */
export function waitingOn(hub: Hub, id: string, machineId: string): void {
  const got = steers.get(hub.db, id);
  if (!got || got.steer.stage !== "queued") return;
  try {
    steers.put(hub.db, { ...got.steer, detail: `waiting for ${machineId} to come back online` });
  } catch {
    // A steer not stored stays as it was.
  }
}

export function cancelHeld(hub: Hub, taskId: string): void {
  // Those its node holds for the task's next run (`onReceipt`) too: no run comes that would bring them.
  const kept = steers.open(hub.db).flatMap(({ steer }) => (steer.held && "taskId" in steer.target && steer.target.taskId === taskId ? [steer] : []));
  for (const steer of [...steers.heldForTask(hub.db, taskId), ...kept]) fail(hub, steer, `${taskId} was cancelled.`);
}

function fail(hub: Hub, steer: Steer, why: string): void {
  const { detail: _, held, ...rest } = steer;
  if (held) steers.unhold(hub.db, steer.id);
  const failed: Steer = { ...rest, stage: "failed", ...(why ? { detail: jsTake(why, 400) } : {}) };
  steers.put(hub.db, failed);
  emit(hub, failed, "steer.failed");
}

const rankOf = (stage: SteerStage) => (stage === "queued" ? 0 : stage === "delivered" ? 1 : 2);
const isFinal = (stage: SteerStage) => !["queued", "delivered"].includes(stage);

/** Legacy OpenAI nodes emit a run receipt before the prompt RPC succeeds, and even an HTTP refusal
 * can be streamed as assistant text. Correlate that ACK with the exact successful end, in either order.
 * No text matching; a Seen receipt already carries stronger evidence and need not wait for an end. */
function confirmed(hub: Hub, steer: Steer, r: SteerReceipt): SteerReceipt | undefined {
  if (r.seenAt || steer.seenAt || !("taskId" in steer.target) || (r.stage !== "delivered" && r.stage !== "acknowledged")) return r;
  const stored = store(hub).threadGet(steer.thread);
  if (companyOf(stored?.thread.model ?? "") !== "openai") return r;
  if (r.stage === "delivered") return undefined;
  const end = hub.db.conn.query<{ type: string }, [string, string, string]>(
    `SELECT type FROM events WHERE ${THREAD_END_TYPES_SQL} AND machine_id = ? AND json_extract(data, '$.threadId') = ?
       AND json_extract(data, '$.data.runId') = ? ORDER BY seq DESC LIMIT 1`,
  ).get(steer.thread.machineId, r.sessionId, r.runId);
  if (end?.type === "thread.completed" || (!end && stored?.lastRunId === r.runId && stored.lastRunStatus === "completed")) return r;
  if (end) return { ...r, stage: "failed", reason: "the run ended without confirming the input" };
  hub.db.conn.query("UPDATE steers SET pending_ack = ? WHERE n = ?").run(JSON.stringify(r), steers.steerN(steer.id)!);
  return undefined;
}

/** A delayed run end (or a restart) can now confirm or reject a pending receipt. Never send the input again. */
export function checkPendingAcks(hub: Hub, runId?: string): void {
  const rows = hub.db.all<{ machine_id: string; pending_ack: string }>(
    `SELECT machine_id, pending_ack FROM steers WHERE pending_ack IS NOT NULL${runId === undefined ? "" : " AND run_id = ?"}`,
    runId === undefined ? [] : [runId],
  );
  for (const row of rows) onReceipt(hub, row.machine_id, JSON.parse(row.pending_ack) as SteerReceipt);
}

/** A node's receipt. Receipts replay after a link drop, so one that does not move the steer forward is ignored. */
export function onReceipt(hub: Hub, machineId: string, r: SteerReceipt): void {
  const got = steers.get(hub.db, r.steerId);
  if (!got) return void console.warn(`a receipt for an unknown steer ${r.steerId}`);
  const steer = { ...got.steer };
  if (steer.thread.machineId !== machineId || steer.thread.threadId !== r.sessionId || steer.runId !== r.runId) return void console.warn(`a receipt for ${r.steerId} from another thread`);
  // Held again for its task's resumed run: what its earlier run says of it is over.
  if (isFinal(steer.stage) || steers.isHeld(hub.db, steer.id)) return;
  // The node holds this input for the session's next run, whatever became of its first one. Record that on the displayed
  // steer only: unlike the hub's held queue it must neither resend the input nor ignore this run's later receipts.
  if (r.stage === "queued" && r.heldForRecovery) {
    if (steer.held) return;
    const { deliveredAt: _d, how: _h, stoppedTool: _t, seenAt: _s, ...rest } = steer;
    const kept: Steer = { ...rest, stage: "queued", held: true };
    steers.put(hub.db, kept);
    // A cancel came first: no run comes that would bring it.
    const task = "taskId" in steer.target ? TaskRecords.get(hub.db.conn, steer.target.taskId)?.task : undefined;
    if (task?.state === "cancelled") fail(hub, kept, `${task.taskId} was cancelled.`);
    return;
  }
  if (rankOf(r.stage) <= rankOf(steer.stage)) return;
  // Recovery-capable nodes acknowledge the original run id, not the carrier that completed.
  const receipt = steer.held && r.stage === "acknowledged" ? r : confirmed(hub, steer, r);
  if (!receipt) return;
  r = receipt;
  if (steer.held && "workstreamId" in steer.target) delete steer.detail;
  delete steer.held;
  // When the hub heard it, so the sweep's grace runs on the hub's own clock.
  const at = nowMs(hub.clock);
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
    delivered = at;
  } else if (r.stage === "acknowledged") {
    steer.ackedAt = r.at;
    if (r.excerpt !== undefined) steer.ackExcerpt = r.excerpt;
    else delete steer.ackExcerpt;
    acked = at;
  } else if (r.stage === "failed" || r.stage === "expired") {
    if (r.reason !== undefined) steer.detail = jsTake(r.reason, 400);
    else delete steer.detail;
  }
  // A reply (or an observed model request) can arrive before `delivered`. A bare end cannot prove delivery.
  const observed = r.stage === "acknowledged" || (r.seenAt !== undefined && (r.stage === "delivered" || r.stage === "unacknowledged"));
  if (observed) steer.deliveredAt ??= r.at;
  try {
    hub.db.transaction(() => {
      steers.put(hub.db, steer, delivered, acked);
      // A run can start and be interrupted before its first model request. The answer needs evidence
      // from that request or a reply, not the queue, dispatch, or a peer's message on the same run.
      if (observed && !got.steer.seenAt && steer.by.kind !== "agent" && "taskId" in steer.target) {
        steerTasks(hub).answered(steer.target.taskId, got.answerTo, parseMs(steer.queuedAt));
      }
    });
  } catch (error) {
    if (diskFull(error)) throw error;
    return void console.error("steer receipt not stored:", error);
  }
  emit(hub, steer, eventType(r.stage));
}

function eventType(stage: SteerStage): KnownHubEventType {
  switch (stage) {
    case "queued":
      return "steer.queued";
    case "delivered":
      return "steer.delivered";
    case "acknowledged":
      return "steer.acknowledged";
    case "unacknowledged":
      return "steer.unacknowledged";
    case "withdrawn":
      return "steer.withdrawn";
    default:
      return "steer.failed";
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

function emit(hub: Hub, steer: Steer, type: KnownHubEventType): void {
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
  try {
    events(hub).append({
      at: isoMs(nowMs(hub.clock)),
      type,
      machineId: steer.thread.machineId,
      threadId: steer.thread.threadId,
      summary: jsTake(summary(steer), 200),
      data,
    });
  } catch (error) {
    console.error("steer event append failed:", error);
  }
  if (steer.by.kind === "agent" && !queued) onSteer(hub, steer);
}

/** Withdraws a steer still queued: from the hub's offline queue, or from claude's own queue. Only its sender may. */
export async function withdraw(hub: Hub, caller: Caller, id: string): Promise<Steer> {
  const got = steers.get(hub.db, id);
  if (!got || !allows(caller, "read", got.steer.thread.machineId)) throw notFound(`steer ${id}`);
  let steer = got.steer;
  if (got.by !== `key:${caller.keyId}`) throw new ToolError("forbidden", `${id} was sent from another device; only its sender can withdraw it.`);
  const taken = (s: Steer) =>
    invalid(
      `${id} was already delivered${s.deliveredAt === undefined ? "" : ` at ${s.deliveredAt.slice(11, 19)}`}.`,
      "Once delivered it cannot be unsaid; send another steer saying what changed.",
    );
  if (steer.stage === "withdrawn") return steer;
  // Its receipt's own words, as the agent may have got it.
  if (steer.stage === "failed" && steer.detail) throw invalid(`${id} can't be withdrawn: ${steer.detail}`);
  if (steer.stage === "failed" || steer.stage === "expired") throw invalid(`${id} never reached the agent; there is nothing to withdraw.`);
  if (steer.stage !== "queued") throw taken(steer);
  // Held for a task's next run: take its text back out of the task's pending message.
  const held = steers.heldMessage(hub.db, id);
  if (held !== undefined && "taskId" in steer.target) {
    if (!(await steerTasks(hub).takeBack(steer.target.taskId, held))) throw taken(steer);
    steers.unhold(hub.db, id);
    steer = { ...steer, stage: "withdrawn" };
    delete steer.detail;
    delete steer.held;
    steers.put(hub.db, steer);
    emit(hub, steer, "steer.withdrawn");
    return steer;
  }
  let dropped = writeQueue(hub).withdrawSteer(id);
  if (!dropped) {
    try {
      dropped = await withdrawRun(hub, steer.thread, steer.runId);
    } catch (error) {
      throw new ToolError("failed", (error as Error).message);
    }
  }
  if (!dropped) throw taken(steers.get(hub.db, id)?.steer ?? steer);
  const now = steers.get(hub.db, id)?.steer;
  if (now?.stage === "withdrawn") return now;
  steer = { ...steer, stage: "withdrawn" };
  steers.put(hub.db, steer);
  emit(hub, steer, "steer.withdrawn");
  return steer;
}

/**
 * Closes steers whose receipt can no longer come: their thread stopped running at least RECEIPT_GRACE ago without
 * one. A steer still in the hub's offline queue is left to the queue's own expiry. Returns how many it closed.
 */
export function sweep(hub: Hub): number {
  checkPendingAcks(hub);
  const now = nowMs(hub.clock);
  let closed = 0;
  let list: { steer: Steer; at: number }[];
  try {
    list = steers.open(hub.db);
  } catch {
    return 0;
  }
  for (const { steer, at } of list) {
    if (steer.held || launching(hub).has(steer.runId) || now - at < RECEIPT_GRACE_MS || writeQueue(hub).hasSteer(steer.id)) continue;
    const status = store(hub).threadGet(steer.thread)?.thread.status;
    if (status === "running" || status === "waiting") continue;
    const m = steer.thread.machineId;
    const [stage, why]: [SteerStage, string] =
      steer.stage === "delivered"
        ? ["unacknowledged", `no reply came back from ${m}: its node restarted, or is older than this workspace`]
        : ["failed", `${m}'s node lost it before the agent took it in: it restarted, or is older than this workspace`];
    const done: Steer = { ...steer, stage, detail: why };
    try {
      steers.put(hub.db, done);
      emit(hub, done, eventType(stage));
      closed += 1;
    } catch {
      // Tried again on the next sweep.
    }
  }
  return closed;
}

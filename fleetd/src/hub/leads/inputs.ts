// What actually entered the lead's current turn. Dispatch supplies the references, the node says which runs
// started together. Neither the model's calls nor chat's recipient hints can select a person or an order here.
import type { ChatMessage, PersonRef, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { routineGroup } from "../../shared/lead_groups.ts";
import { unambiguousChips } from "../../shared/model_chips.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { executors } from "../executor/index.ts";
import { uuidFrom } from "../executor/ids.ts";
import { getOn, refOf } from "../people/store.ts";
import { approvals, mailOpen } from "../project_lead/checker.ts";
import { checkerSeams } from "../project_lead/checker_turn.ts";
import { TaskRecords } from "../tasks/records.ts";
import type { CallerAgent } from "../lead_calls/types.ts";
import { LeadRecords, readWorkstream, threadOf } from "./records.ts";

// An internal follow-up can continue specific existing orders without acting as their starters or
// carrying a confirmed automation's standing instructions.
type Unattended = { kind: "order"; workstreamId: string } | { kind: "background"; continuations?: string[] } | { kind: "unknown"; unanswered?: string[]; asked?: string[]; askOnly?: true; cutOff?: string[]; startRetry?: true };
export type LeadInput = (Unattended & { intents?: string[]; wakeTemplate?: string; wakeEvents?: { fromEnd: number; length: number; intent?: string }[] })
  | { kind: "chat"; messageIds: string[] } | { kind: "steer"; personId: string }
  // A wake a person scheduled on the lead's thread: their word (`turnPeople`), but no go-ahead and no requester.
  | { kind: "wake"; personId: string };
export type LeadOrigin = Unattended | { kind: "person"; person: PersonRef; messages: ChatMessage[] } | { kind: "relayed"; person: PersonRef };

export const chatInput = (...messages: ChatMessage[]): LeadInput => ({ kind: "chat", messageIds: messages.map((m) => m.messageId) });

/**
 * A chat dispatch's input: its messages, and another person's ask a Send Now among them carried (`interrupted`), so a
 * turn that takes that ask in has no single requester (`leadOrigin`) on every path it goes in by, a send, a resend, a
 * fresh session or a move.
 */
export function sentInput(hub: Hub, ...messages: ChatMessage[]): LeadInput {
  const c = chat(hub);
  const carried = messages.flatMap((m) =>
    ((c.byId(m.messageId) ?? m).interrupted ?? []).flatMap((x) => c.byId(x) ?? []).filter((x) => x.person?.personId !== m.person?.personId),
  );
  return chatInput(...messages, ...carried);
}

/** A retry of the same dispatch keeps its input. Conflicting references never transfer authority. */
export function bindInput(hub: Hub, r: ProjectRef, thread: ThreadRef, runId: string, input: LeadInput): void {
  hub.db.conn.query(`INSERT INTO lead_run_inputs (machine_id, project_id, thread_machine, thread_id, run_id, input)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET input = '{"kind":"unknown"}' WHERE input <> excluded.input`)
    .run(r.machineId, r.projectId, thread.machineId, thread.threadId, runId, JSON.stringify(input));
}

export function replaceUnsentInput(hub: Hub, project: ProjectRef, thread: ThreadRef, runId: string, previous: LeadInput, next: LeadInput): boolean {
  return hub.db.conn.query(`UPDATE lead_run_inputs SET input = ? WHERE machine_id = ? AND project_id = ?
    AND thread_machine = ? AND thread_id = ? AND run_id = ? AND input = ?`)
    .run(JSON.stringify(next), project.machineId, project.projectId, thread.machineId, thread.threadId, runId, JSON.stringify(previous)).changes === 1;
}

/** Copy only a dispatch the offline queue never handed to a runner. A recap or a partial/mixed turn is not proof
 * that a person authorized a new call. Never infer a requester from the text. */
export function moveInput(hub: Hub, r: ProjectRef, from: ThreadRef, prior: string, to: ThreadRef, next: string): void {
  const row = hub.db.all<{ input: string }>(`SELECT input FROM lead_run_inputs
    WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`,
    [r.machineId, r.projectId, from.machineId, from.threadId, prior])[0];
  if (row) bindInput(hub, r, to, next, JSON.parse(row.input) as LeadInput);
}

/** Outstanding questions passed to this session by a prior handoff. These IDs describe recovery work only, never
 * authority. Once the session has posted a reply the normal chat tail determines what still waits. */
export function recoveryQuestions(hub: Hub, r: ProjectRef, thread: ThreadRef, runs?: ReadonlySet<string>): string[] {
  const row = hub.db.all<{ ids: string }>(`SELECT json_extract(input, '$.unanswered') AS ids FROM lead_run_inputs
    WHERE machine_id = ?1 AND project_id = ?2 AND thread_machine = ?3 AND thread_id = ?4
      AND json_extract(input, '$.kind') = 'unknown' AND json_type(input, '$.unanswered') = 'array'
      AND CASE WHEN ?6 IS NOT NULL THEN run_id IN (SELECT value FROM json_each(?6))
        ELSE NOT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
          AND substr(source, 1, length(?5)) = ?5 AND json_extract(data, '$.state') = 'final') END LIMIT 1`,
    [r.machineId, r.projectId, thread.machineId, thread.threadId, `lead:${thread.threadId}:`, runs ? JSON.stringify([...runs]) : null])[0];
  return row ? JSON.parse(row.ids) as string[] : [];
}

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

export function localOrder(hub: Hub, r: ProjectRef, id: string): boolean {
  const w = readWorkstream(hub.db.conn, id);
  return w?.workstreamId === id && same(w.projectRef, r);
}

const groupOf = (project: ProjectRef, personId: string) => uuidFrom(JSON.stringify([project.machineId, project.projectId, personId]));

/** The person whose message or steer `input` alone is, as the group their runs share; none for anything else. */
export function leadGroup(hub: Hub, project: ProjectRef, input: LeadInput | undefined): string | undefined {
  let personId: string | undefined;
  if (input?.kind === "steer") personId = input.personId;
  if (input?.kind === "chat") {
    for (const id of input.messageIds) {
      const message = chat(hub).byId(id);
      if (!message?.person || message.author !== "human" || !same(message.projectRef, project) || message.history || message.turnStopped ||
        message.client === "share" || message.client === "shortcuts" || (personId && message.person.personId !== personId)) return;
      personId = message.person.personId;
    }
  }
  if (personId) return groupOf(project, personId);
}

/**
 * The group a run goes to its node with (shared/lead_groups.ts): a person's, or background work's with whose it is, so
 * that person's message may join its turn. None for work of several people's orders, and for a confirmed automation's
 * run where the checker asks: a message in it would end the go-ahead its person gave it (`standing`). None for work a
 * new mail started either.
 */
export function wireGroup(hub: Hub, project: ProjectRef, input: LeadInput | undefined): string | undefined {
  if (input?.kind !== "order" && input?.kind !== "background") return leadGroup(hub, project, input);
  // A person's word in work a mail started would look like its go-ahead: it waits for a turn of its own.
  if (ordersOf(input).some((id) => fromMail(hub, id))) return undefined;
  if (input.kind === "order" && approvals(hub.db.conn, project).mode === "checker" &&
    checkerSeams(hub).running(project, input.workstreamId).some((a) => a.confirmed)) return undefined;
  const starters = new Set(ordersOf(input).map((id) => readWorkstream(hub.db.conn, id)?.startedBy?.personId));
  starters.delete(undefined);
  if (starters.size > 1) return undefined;
  const [owner] = starters;
  return routineGroup(owner && groupOf(project, owner));
}

export function runInput(hub: Hub, r: ProjectRef, thread: ThreadRef, runId: string): LeadInput | undefined {
  const row = hub.db.all<{ input: string }>(`SELECT input FROM lead_run_inputs
    WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`,
    [r.machineId, r.projectId, thread.machineId, thread.threadId, runId])[0];
  return row ? JSON.parse(row.input) as LeadInput : undefined;
}

/** What entered the lead's current turn on this bot's current session, as dispatch bound it; undefined when the turn
 * can't be read whole. */
function turnInputs(hub: Hub, r: ProjectRef, threadId?: string): LeadInput[] | undefined {
  const records = new LeadRecords(hub.db);
  if (records.handingOff(r)) return undefined;
  const lead = records.leadGet(r);
  if (!lead || lead.removed || (threadId !== undefined && threadId !== lead.threadId)) return undefined;
  const thread = threadOf(lead);
  const active = executors(hub).synchronizedThread(thread);
  const runs = active?.turnRunIds;
  if (!active?.activeRunId || !runs?.length || !runs.includes(active.activeRunId)) return undefined;
  const inputs: LeadInput[] = [];
  for (const id of runs) {
    const input = runInput(hub, r, thread, id);
    if (!input) return undefined;
    inputs.push(input);
  }
  return inputs;
}

/** Whether a new mail started the order `id`, or work a mail started opened it. */
export const fromMail = (hub: Hub, id: string): boolean => readWorkstream(hub.db.conn, id)?.fromMail === true;

/**
 * Whether the lead's current turn is, or may be, work a mail started: any order it is about is such an order, whoever's
 * words entered it too. A turn that can't be read, or holds something nobody can be named for, may be while the bot has
 * such an order open. Nothing goes out from one (automations/mail.ts `MAIL_NEVER_SENDS`).
 */
export function mailTurn(hub: Hub, r: ProjectRef, threadId?: string): boolean {
  const inputs = turnInputs(hub, r, threadId);
  if (inputs?.some((input) => ordersOf(input).some((id) => fromMail(hub, id)))) return true;
  if (inputs?.every((input) => input.kind !== "unknown" && (input.kind !== "background" || ordersOf(input).length > 0))) return false;
  return mailOpen(hub.db.conn, r);
}

/** Whether `agent` of the bot `r` does work a mail started: its lead's turn, or an agent's order. */
export function mailWork(hub: Hub, r: ProjectRef, agent: CallerAgent, threadId?: string): boolean {
  if (agent.kind === "lead") return mailTurn(hub, r, threadId);
  if (agent.kind !== "task") return false;
  const order = TaskRecords.get(hub.db.conn, agent.taskId)?.task.workstreamId;
  return order !== undefined && fromMail(hub, order);
}

/**
 * Whether `call` gives work to an order no mail started, by its id or its agent's, or to every agent of the bot: that
 * order sends as the bot's mode has it. One that names no order opens one, which is a mail's too.
 */
export function leavesMail(hub: Hub, call: Record<string, unknown>): boolean {
  const orders = [call.workstreamId, ...[call.taskId, ...(Array.isArray(call.to) ? call.to : [])].map((id) => (id === "bot" ? id : TaskRecords.get(hub.db.conn, String(id))?.task.workstreamId))];
  return orders.some((id) => typeof id === "string" && !fromMail(hub, id));
}

/** Only an unambiguous dispatch on this bot's current session can act for a person or a scheduled order. */
export function leadOrigin(hub: Hub, r: ProjectRef, threadId?: string): LeadOrigin {
  const inputs = turnInputs(hub, r, threadId);
  return inputs ? inputOrigin(hub, r, inputs) : { kind: "unknown" };
}

const routine = (input: LeadInput) => input.kind === "order" || input.kind === "background";
/** The orders background work is about. */
const ordersOf = (input: LeadInput): string[] =>
  input.kind === "order" ? [input.workstreamId, ...(input.intents ?? [])] : input.kind === "background" ? [...(input.continuations ?? []), ...(input.intents ?? [])] : [];

/**
 * The people whose own words are in the lead's current turn: their chat messages, an order steer, a wake one of them
 * scheduled on its thread. Undefined when anything else entered it too (a reminder, a recovery, another bot's or an
 * agent key's message), when it is background work alone or background work on `order`, or when it can't be read: such
 * a turn is nobody's. Background work on something else doesn't count: what a message that joined it asks of `order` is
 * still only its sender's ask.
 */
export function turnPeople(hub: Hub, r: ProjectRef, order: string, threadId?: string): string[] | undefined {
  const all = turnInputs(hub, r, threadId);
  const inputs = all?.filter((input) => !routine(input));
  if (!inputs?.length || all!.some((input) => ordersOf(input).includes(order))) return undefined;
  const people = new Set<string>();
  for (const input of inputs) {
    if (input.kind === "steer" || input.kind === "wake") people.add(input.personId);
    else if (input.kind === "chat" && input.messageIds.length) {
      for (const id of input.messageIds) {
        const m = chat(hub).byId(id);
        if (!m || !same(m.projectRef, r) || m.author !== "human" || !m.person) return undefined;
        people.add(m.person.personId);
      }
    } else return undefined;
  }
  return [...people];
}

/**
 * The people who asked for something in the lead's current turn: the authors of its people's chat messages and steers,
 * whoever scheduled a wake, and the authors of the messages a recovery hands back, whatever else entered it too (an
 * agent's result, another bot's message). Undefined when the turn can't be read.
 */
export function turnAskers(hub: Hub, r: ProjectRef): string[] | undefined {
  const inputs = turnInputs(hub, r);
  if (!inputs) return undefined;
  const people = new Set<string>();
  for (const input of inputs) {
    if (input.kind === "steer" || input.kind === "wake") people.add(input.personId);
    else if (input.kind === "chat" || input.kind === "unknown") {
      const ids = input.kind === "chat" ? input.messageIds : [...(input.unanswered ?? []), ...(input.cutOff ?? [])];
      for (const id of ids) {
        const m = chat(hub).byId(id);
        if (m && same(m.projectRef, r) && m.author === "human" && m.person && !m.history) people.add(m.person.personId);
      }
    }
  }
  return [...people];
}

export function inputOrigin(hub: Hub, r: ProjectRef, inputs: LeadInput[]): LeadOrigin {
  const unknown = { kind: "unknown" } as const;
  if (!inputs.length) return unknown;
  const first = inputs[0]!;
  if (first.kind === "order" && inputs.every((i) => i.kind === "order" && i.workstreamId === first.workstreamId)) {
    return localOrder(hub, r, first.workstreamId) ? first : unknown;
  }
  if (inputs.every((i) => i.kind === "background" || i.kind === "order")) {
    const orders = new Set(inputs.flatMap((i) => i.kind === "order" ? [i.workstreamId] : (i.continuations ?? [])));
    const continuations = [...orders].filter((id) => localOrder(hub, r, id));
    return continuations.length ? { kind: "background", continuations } : { kind: "background" };
  }
  const messages: ChatMessage[] = [];
  for (const input of inputs) {
    if (input.kind === "steer") continue;
    if (input.kind !== "chat" || !input.messageIds.length) return unknown;
    for (const id of input.messageIds) {
      const m = chat(hub).byId(id);
      if (!m || m.messageId !== id || !same(m.projectRef, r) || m.history || m.turnStopped || chat(hub).isHeld(m)) return unknown;
      messages.push(m);
    }
  }
  if (inputs.every((i) => i.kind === "chat") && messages.every((m) => m.author === "agent")) return { kind: "background" };
  const person = first.kind === "steer" ? first.personId : messages[0]?.person?.personId;
  if (inputs.some((i) => i.kind === "steer" && i.personId !== person)) return unknown;
  if (!person || !messages.every((m) => m.author === "human" && m.person?.personId === person)) return unknown;
  const p = getOn(hub.db.conn, person);
  if (!p || p.removedAt) return unknown;
  // Relays still run on the sender's own account, but don't count as their personal go-ahead.
  if (messages.some((m) => m.client === "share" || m.client === "shortcuts")) return { kind: "relayed", person: refOf(p) };
  return { kind: "person", person: refOf(p), messages };
}

/**
 * The chat messages that entered the lead's current turn on `thread`, as dispatch bound them to the runs the node says
 * started together, and the turn's first run (what keys a reply posted in it). Undefined when no turn runs or the node
 * can't say which runs it holds. A message still queued for the model is in no run of the turn, so it is never here.
 */
export function turnMessages(hub: Hub, r: ProjectRef, thread: ThreadRef): { turn: string; messageIds: string[] } | undefined {
  const active = executors(hub).synchronizedThread(thread);
  const runs = active?.turnRunIds;
  if (!active?.activeRunId || !runs?.length || !runs.includes(active.activeRunId)) return undefined;
  const messageIds: string[] = [];
  for (const id of runs) {
    const row = hub.db.all<{ input: string }>(`SELECT input FROM lead_run_inputs
      WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`,
      [r.machineId, r.projectId, thread.machineId, thread.threadId, id])[0];
    const input = row ? (JSON.parse(row.input) as LeadInput) : undefined;
    // A recovery wake hands the model the person's messages a restart left open: those entered this turn too.
    if (input?.kind === "chat") messageIds.push(...input.messageIds);
    else if (input?.kind === "unknown") messageIds.push(...(input.unanswered ?? []), ...(input.cutOff ?? []));
  }
  return { turn: runs[0]!, messageIds };
}

/** The one person whose messages joined the background work the lead's current turn began as, and those messages. */
export function joinedPerson(hub: Hub, r: ProjectRef, threadId?: string): { person: PersonRef; messages: ChatMessage[] } | undefined {
  const inputs = turnInputs(hub, r, threadId);
  const said = inputs?.filter((input) => !routine(input));
  if (!said?.length || said.length === inputs!.length || !said.every((input) => input.kind === "chat")) return undefined;
  const origin = inputOrigin(hub, r, said);
  return origin.kind === "person" && origin.messages.length ? origin : undefined;
}

export function requester(hub: Hub, r: ProjectRef): PersonRef | undefined {
  const origin = leadOrigin(hub, r);
  return origin.kind === "person" ? origin.person : undefined;
}

export function turnChips(hub: Hub, project: ProjectRef) {
  const lead = new LeadRecords(hub.db).leadGet(project);
  if (!lead || lead.removed) return [];
  const turn = turnMessages(hub, project, threadOf(lead));
  const chips = unambiguousChips((turn?.messageIds ?? []).flatMap(id => {
    const message = chat(hub).byId(id);
    return message?.author === "human" && !message.history && !message.turnStopped && same(message.projectRef, project) ? [message.chips ?? []] : [];
  }));
  if (!chips) throw new ToolError("invalid", "These messages have different model chips. Give requestedBy: the id of the message this order is for.");
  return chips;
}

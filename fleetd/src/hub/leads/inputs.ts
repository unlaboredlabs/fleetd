// What actually entered the lead's current turn. Dispatch supplies the references, the node says which runs
// started together. Neither the model's calls nor chat's recipient hints can select a person or an order here.
import type { ChatMessage, PersonRef, ProjectRef, ThreadRef, Workstream } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { executors } from "../executor/index.ts";
import { uuidFrom } from "../executor/ids.ts";
import type { Funding } from "../executor/launch_call.ts";
import { getOn, refOf } from "../people/store.ts";
import { store } from "../store/hub_store.ts";
import { LeadRecords, readWorkstream, threadOf } from "./records.ts";

// An internal follow-up can continue specific existing orders without acting as their starters or
// carrying a confirmed automation's standing instructions.
type Unattended = { kind: "order"; workstreamId: string } | { kind: "background"; continuations?: string[]; funding?: Funding } | { kind: "unknown"; unanswered?: string[]; asked?: string[]; askOnly?: true; cutOff?: string[]; startRetry?: true };
export type LeadInput = (Unattended & { intents?: string[]; wakeTemplate?: string; wakeEvents?: { fromEnd: number; length: number; intent?: string }[] })
  | { kind: "chat"; messageIds: string[] } | { kind: "steer"; personId: string };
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
  if (personId) return uuidFrom(JSON.stringify([project.machineId, project.projectId, personId]));
}

export function runInput(hub: Hub, r: ProjectRef, thread: ThreadRef, runId: string): LeadInput | undefined {
  const row = hub.db.all<{ input: string }>(`SELECT input FROM lead_run_inputs
    WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`,
    [r.machineId, r.projectId, thread.machineId, thread.threadId, runId])[0];
  return row ? JSON.parse(row.input) as LeadInput : undefined;
}

export function taskMessageContinuation(hub: Hub, thread: ThreadRef, order: Workstream): LeadOrigin | undefined {
  const progress = executors(hub).pendingProgress(thread);
  if (!progress || !order.startedBy) return;
  const starter = getOn(hub.db.conn, order.startedBy.personId);
  if (!starter || starter.removedAt) return;
  const { projectRef, workstreamId } = order;
  const records = new LeadRecords(hub.db);
  const lead = records.leadGet(projectRef);
  if (!lead || lead.removed || records.handingOff(projectRef) || lead.threadId !== thread.threadId || threadOf(lead).machineId !== thread.machineId) return;
  const checkout = store(hub).checkoutGet(projectRef, thread.machineId);
  const projectId = checkout?.nodeProjectId ?? (thread.machineId === projectRef.machineId ? projectRef.projectId : undefined);
  if (!projectId || progress.projectId !== projectId) return;
  const input = runInput(hub, projectRef, thread, progress.runId);
  if ((input?.kind === "order" && input.workstreamId === workstreamId) ||
      (input?.kind === "background" && !input.funding?.length && input.continuations?.length === 1 && input.continuations[0] === workstreamId)) {
    return inputOrigin(hub, projectRef, [input]);
  }
}

/** Only an unambiguous dispatch on this bot's current session can act for a person or a scheduled order. */
export function leadOrigin(hub: Hub, r: ProjectRef, threadId?: string): LeadOrigin {
  const unknown = { kind: "unknown" } as const;
  const records = new LeadRecords(hub.db);
  if (records.handingOff(r)) return unknown;
  const lead = records.leadGet(r);
  if (!lead || lead.removed || (threadId !== undefined && threadId !== lead.threadId)) return unknown;
  const thread = threadOf(lead);
  const active = executors(hub).synchronizedThread(thread);
  const runs = active?.turnRunIds;
  if (!active?.activeRunId || !runs?.length || !runs.includes(active.activeRunId)) return unknown;
  const inputs: LeadInput[] = [];
  for (const id of runs) {
    const input = runInput(hub, r, thread, id);
    if (!input) return unknown;
    inputs.push(input);
  }
  return inputOrigin(hub, r, inputs);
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
    const people = inputs.flatMap(input => input.kind === "background" && input.continuations?.length
      ? input.funding ?? [null] : []);
    return continuations.length ? { kind: "background", continuations, funding: [...new Set(people)] } : { kind: "background" };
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

export function requester(hub: Hub, r: ProjectRef): PersonRef | undefined {
  const origin = leadOrigin(hub, r);
  return origin.kind === "person" ? origin.person : undefined;
}

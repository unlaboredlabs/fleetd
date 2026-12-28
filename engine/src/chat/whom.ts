// Whom a chat message is for and which person's message a lead bubble answers (the hub's hub/chat/about.ts and
// whom.ts), set from what the lead already does, never from a judgement of the lead per message.
//
// - `for`: a lead's final message is for its turn's order's starter, else the person its turn answered; a card
//   is for its order's starter, else the owner; with no order, the person the lead was answering, else the owner.
//   Needs-you, the badge and the push go by it. A bot limited to chosen people asks only them: what waited on
//   someone else goes to the owner if they are on it, else to whoever was put on it first.
// - `answers` (the hub's chat/answers.ts): a lead bubble opening with `[m12]` answers that person's message of the
//   same chat; the marker always goes, and the bubble quotes the message only when it isn't the person's latest before
//   the reply. Once more than one person has written in the chat, the quote names its asker.
//
// What the lead's turn touched the hub keeps in memory; here it is rows (`chat_touches`, kept a day), written as each
// of the lead's calls is answered (src/leads/calls.ts), so any instance reads the same turn. No message is
// about an order: whom it is for is all that is kept.
import type { ChatMessage, HumanRequest, PersonRef, ProjectRef, Workstream, WorkstreamId } from "fleetd/contracts";
import { answerFor, answerIds, answerMarker, answerShown, askedOrders, markAnswers } from "fleetd/hub/chat/answers";
import { parts } from "fleetd/hub/chat/parts";
import { parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { onBot } from "../hidden.ts";
import { runHuman, runWindow } from "../leads/requested.ts";
import { botKey } from "../viewer.ts";

/** The lead calls that act on one order: what the turn did for it. Reading (brief_read, task_list) touches nothing. */
export const TOUCHING_OPS: readonly string[] = ["brief_create", "close", "task_spawn", "task_message", "task_cancel", "request_secret", "gated_run", "gated_task_run"];

/** How long a touch is kept: far longer than any turn. */
const TOUCH_KEPT_MS = 24 * 60 * 60_000;

const ORDER_ID = /^W[1-9][0-9]*$/;

async function workstream(tx: Tx, workstreamId: string): Promise<Workstream | undefined> {
  if (!ORDER_ID.test(workstreamId)) return undefined;
  const [row] = await tx<{ data: Workstream }[]>`select data from workstreams where n = ${Number(workstreamId.slice(1))}`;
  return row?.data;
}

/** The lead of `r` acted on `workstreamId` at `atMs` (one of TOUCHING_OPS). */
export async function touched(tx: Tx, r: ProjectRef, workstreamId: WorkstreamId, atMs: number): Promise<void> {
  await tx`delete from chat_touches where machine_id = ${r.machineId} and project_id = ${r.projectId} and at_ms <= ${atMs - TOUCH_KEPT_MS}`;
  await tx`insert into chat_touches (machine_id, project_id, workstream_id, at_ms) values (${r.machineId}, ${r.projectId}, ${workstreamId}, ${atMs})`;
}

/** The order a lead call names: its result's or its own `workstreamId`, an `order:` sink's, or its task's. */
export async function callOrder(tx: Tx, call: Record<string, unknown>, result: unknown): Promise<WorkstreamId | undefined> {
  const out = result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
  const named = [out?.workstreamId, call.workstreamId].find((w): w is string => typeof w === "string" && ORDER_ID.test(w));
  if (named) return named;
  const sink = typeof call.sink === "string" ? /^order:(W[1-9][0-9]*)\b/.exec(call.sink)?.[1] : undefined;
  if (sink) return sink;
  if (typeof call.taskId !== "string" || !/^T[1-9][0-9]*$/.test(call.taskId)) return undefined;
  const [row] = await tx<{ w: string }[]>`select workstream_id as w from tasks where n = ${Number(call.taskId.slice(1))}`;
  return row?.w;
}

/** The order a request (a secret or approval card) is about: its own, else (a task's tool prompt) its task's. */
export async function requestOrder(tx: Tx, request: HumanRequest): Promise<WorkstreamId | undefined> {
  if (request.workstreamId !== undefined) return request.workstreamId;
  const thread = request.permission?.threadId;
  if (thread === undefined) return undefined;
  const [row] = await tx<{ w: string }[]>`select workstream_id as w from tasks where machine_id = ${request.projectRef.machineId} and thread_id = ${thread} order by n desc limit 1`;
  return row?.w;
}

/** `person` while they are on the team and may be on `r`; undefined once removed, so what was theirs goes as work no person started does. */
async function present(tx: Tx, person: PersonRef | undefined, r: ProjectRef): Promise<PersonRef | undefined> {
  if (person === undefined) return undefined;
  const on = await tx`select 1 from people p where p.person_id = ${person.personId} and p.removed_ms is null and ${onBot(tx, tx`p.person_id`, r)}`;
  return on.length > 0 ? person : undefined;
}

/** Who an order is for: its `startedBy`, else (one no person started: an automation's, the train's; or whose starter was removed) the owner. */
async function orderFor(tx: Tx, workstreamId: WorkstreamId): Promise<PersonRef | undefined> {
  const order = await workstream(tx, workstreamId);
  return (order && (await present(tx, order.startedBy, order.projectRef))) ?? (await owner(tx, order?.projectRef));
}

async function leadThread(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ thread_id: string }[]>`select thread_id from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row?.thread_id;
}

/** The lead's run that holds `atMs`: from when the run before it ended to when it ended (still running: now). */
async function runAt(tx: Tx, clock: Clock, r: ProjectRef, thread: string, atMs: number): Promise<{ fromMs: number; toMs: number }> {
  const { since } = await runWindow(tx, r, thread, atMs);
  const [end] = await tx<{ created_ms: string }[]>`
    select created_ms from events
    where type in ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
      and machine_id in (${r.machineId}, ${RUNNER_ID}) and created_ms > ${atMs} and thread_id = ${thread}
    order by seq + 0 limit 1`;
  return { fromMs: since, toMs: end ? Number(end.created_ms) : Math.max(clock.now(), atMs) };
}

/** The orders the lead's run holding `atMs` touched: its calls' orders, and each wake of it all about one order. */
async function turnOrders(tx: Tx, clock: Clock, r: ProjectRef, atMs: number): Promise<WorkstreamId[]> {
  const thread = await leadThread(tx, r);
  if (thread === undefined) return [];
  const { fromMs, toMs } = await runAt(tx, clock, r, thread, atMs);
  const out = new Set<WorkstreamId>();
  const touches = await tx<{ w: string }[]>`select workstream_id as w from chat_touches
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and at_ms > ${fromMs} and at_ms <= ${toMs} order by at_ms`;
  for (const t of touches) out.add(t.w);
  const wakes = await tx<{ ids: unknown }[]>`select data #> '{data,workstreamIds}' as ids from events
    where type = 'lead.woken' and machine_id = ${r.machineId} and project_id = ${r.projectId} and created_ms > ${fromMs} and created_ms <= ${toMs}`;
  for (const w of wakes) if (Array.isArray(w.ids) && w.ids.length === 1 && typeof w.ids[0] === "string") out.add(w.ids[0]);
  return [...out];
}

/** The one order the lead's run holding `atMs` touched; none or several: undefined. */
async function turnOrder(tx: Tx, clock: Clock, r: ProjectRef, atMs: number): Promise<WorkstreamId | undefined> {
  const orders = await turnOrders(tx, clock, r, atMs);
  return orders.length === 1 ? orders[0] : undefined;
}

/**
 * The team's owner, whom work no person started goes to, and what waited on a removed person. For a bot limited to
 * chosen people, one of them: the owner when they are on it, else who was put on it first.
 */
export async function owner(tx: Tx, r?: ProjectRef): Promise<PersonRef | undefined> {
  const [row] =
    r === undefined
      ? await tx<{ person_id: string; name: string }[]>`select person_id, name from people where role = 'owner' and removed_ms is null order by created_ms limit 1`
      : await tx<{ person_id: string; name: string }[]>`
          select p.person_id, p.name from people p
          left join bot_limits l on l.machine_id = ${r.machineId} and l.project_id = ${r.projectId}
          left join bot_people b on b.machine_id = l.machine_id and b.project_id = l.project_id and b.person_id = p.person_id
          where p.removed_ms is null and case when l.project_id is null then p.role = 'owner' else b.person_id is not null end
          order by p.role = 'owner' desc, b.added_ms, p.created_ms, p.person_id limit 1`;
  return row ? { personId: row.person_id, name: row.name } : undefined;
}

/** An order's landing or stop (the hub's `orderPerson`): its starter, else (an automation's, the train's) the owner. */
export async function orderPerson(tx: Tx, workstreamId: WorkstreamId): Promise<PersonRef | undefined> {
  return await orderFor(tx, workstreamId);
}

/**
 * A lead message said at `atMs` (the hub's `messageFor`): its turn's order's starter (removed since: the owner), else
 * the person the turn answered while they are on the team.
 */
export async function messageFor(tx: Tx, clock: Clock, r: ProjectRef, atMs: number): Promise<PersonRef | undefined> {
  const order = await turnOrder(tx, clock, r, atMs);
  const started = order === undefined ? undefined : (await workstream(tx, order))?.startedBy;
  if (started) return (await present(tx, started, r)) ?? (await owner(tx, r));
  const thread = await leadThread(tx, r);
  return thread === undefined ? undefined : await present(tx, (await runHuman(tx, r, thread, atMs))?.person, r);
}

/**
 * A card (a command to approve, a secret to enter): its order's starter, else the owner; with no order, the person the
 * lead was answering when it opened, else the owner.
 */
export async function requestFor(tx: Tx, clock: Clock, request: HumanRequest): Promise<PersonRef | undefined> {
  const order = await requestOrder(tx, request);
  if (order !== undefined) return (await orderFor(tx, order)) ?? (await owner(tx, request.projectRef));
  return (await messageFor(tx, clock, request.projectRef, parseMs(request.createdAt) ?? clock.now())) ?? (await owner(tx, request.projectRef));
}

/**
 * Batched `requestFor` across many open requests (for `requests_list` and `push_badge`): resolves permission threads'
 * orders, order starters, active people, and team owner in bulk queries instead of 4+ sequential queries per request.
 */
export async function requestForMany(tx: Tx, clock: Clock, requests: readonly HumanRequest[]): Promise<Map<string, PersonRef | undefined>> {
  const out = new Map<string, PersonRef | undefined>();
  if (requests.length === 0) return out;
  const needThread = requests.filter((r) => r.workstreamId === undefined && r.permission?.threadId !== undefined);
  const threadKeys = needThread.map((r) => ({ m: r.projectRef.machineId, t: r.permission!.threadId }));
  const [threadOrders, activePeople, teamOwner, limited] = await together(
    threadKeys.length === 0
      ? Promise.resolve([] as { m: string; t: string; w: string }[])
      : tx<{ m: string; t: string; w: string }[]>`
          select k.m, k.t, t.workstream_id as w
          from jsonb_to_recordset(${threadKeys}::jsonb) as k(m text, t text)
          cross join lateral (
            select workstream_id from tasks where machine_id = k.m and thread_id = k.t order by n desc limit 1
          ) t`,
    tx<{ person_id: string }[]>`select person_id from people where removed_ms is null`,
    owner(tx),
    // Each limited bot's people, as `owner` puts them; a bot with none left asks nobody. No row while none is limited.
    tx<{ bot: string; person_id: string | null; name: string | null }[]>`
      select l.machine_id || '/' || l.project_id as bot, p.person_id, p.name from bot_limits l
      left join (bot_people b join people p on p.person_id = b.person_id and p.removed_ms is null) on b.machine_id = l.machine_id and b.project_id = l.project_id
      order by p.role = 'owner' desc, b.added_ms, p.created_ms, p.person_id`,
  );
  const onLimited = new Map<string, PersonRef[]>();
  for (const { bot, person_id, name } of limited) onLimited.set(bot, [...(onLimited.get(bot) ?? []), ...(person_id === null ? [] : [{ personId: person_id, name: name ?? "" }])]);
  const ownerOf = (r: ProjectRef): PersonRef | undefined => (onLimited.has(botKey(r)) ? onLimited.get(botKey(r))![0] : teamOwner);
  const isOn = (person: PersonRef | undefined, r: ProjectRef) => person !== undefined && (onLimited.get(botKey(r))?.some((p) => p.personId === person.personId) ?? true);
  const presentSet = new Set(activePeople.map((p) => p.person_id));
  const byThread = new Map(threadOrders.map((r) => [`${r.m}\u0000${r.t}`, r.w]));
  const orderByReq = new Map<string, WorkstreamId>();
  const orderNs = new Set<number>();
  for (const r of requests) {
    const w = r.workstreamId ?? (r.permission?.threadId !== undefined ? byThread.get(`${r.projectRef.machineId}\u0000${r.permission.threadId}`) : undefined);
    if (w !== undefined) {
      orderByReq.set(r.requestId, w);
      if (ORDER_ID.test(w)) orderNs.add(Number(w.slice(1)));
    }
  }
  const wsRows =
    orderNs.size === 0
      ? []
      : await tx<{ n: string; started_by: PersonRef | null }[]>`
          select n, data -> 'startedBy' as started_by from workstreams where n = any(${tx.array([...orderNs], "int8")})`;
  const starterByOrder = new Map<string, PersonRef | undefined>();
  for (const row of wsRows) {
    const s = row.started_by;
    if (s && typeof s.personId === "string" && presentSet.has(s.personId)) starterByOrder.set(`W${row.n}`, s);
  }
  const noOrder: HumanRequest[] = [];
  for (const r of requests) {
    const w = orderByReq.get(r.requestId);
    const starter = w === undefined ? undefined : starterByOrder.get(w);
    if (w !== undefined) out.set(r.requestId, isOn(starter, r.projectRef) ? starter : ownerOf(r.projectRef));
    else noOrder.push(r);
  }
  if (noOrder.length > 0) {
    const resolved = await together(...noOrder.map((r) => messageFor(tx, clock, r.projectRef, parseMs(r.createdAt) ?? clock.now())));
    noOrder.forEach((r, i) => out.set(r.requestId, resolved[i] ?? ownerOf(r.projectRef)));
  }
  return out;
}

/**
 * A lead message as it lands, before it is stored (the hub's chat `stampFor` and `answers`): whom it is for, and the
 * person's messages its bubbles answer. History, an item, a reply still streaming and a message a person set get no
 * `for` here.
 */
export async function stamp(tx: Tx, clock: Clock, m: ChatMessage): Promise<void> {
  if (m.author !== "lead" || m.state !== "final") return;
  if (m.history !== undefined) {
    if (m.history === "lead_message" && /\[(?:reply:|closes m)/.test(m.text)) {
      m.parts ??= parts(m.text)?.map(({ start, end }) => ({ start, end }));
      markAnswers(m, () => undefined);
    }
    return;
  }
  const atMs = parseMs(m.createdAt) ?? clock.now();
  if (m.for === undefined && m.item === undefined) {
    const person = await messageFor(tx, clock, m.projectRef, atMs);
    if (person) m.for = person;
  }
  // Read before `answer` strips the markers.
  const addressed = addressedIds(m);
  await answer(tx, m);
  if (addressed !== undefined) (m as Addressed).addressed = addressed;
}

/**
 * A chat message with the ids of the person's messages a final lead message names as the ones it answers (fleetd's
 * `ChatMessage.addressed`). A fleetd without the field drops it as the message is stored, so a reply then
 * answers what the person last said, as before.
 */
export type Addressed = ChatMessage & { addressed?: string[] };

/**
 * The ids a final lead message's bubbles of words open with (`[m12] …`, `[m12] [m14] …`): their union, each once, in
 * order (the hub's chat/answers.ts `addressedIds`). A bubble with no marker adds nothing wherever it sits, so
 * `[m12] Build is green.\n\nAll 12 tests passed.` and `Status.\n\n[m12] Build is green.` both answer m12 alone. With
 * no marker in any bubble of words, undefined: the reply answers what the person last said. A reply of blocks alone
 * names no one (`[]`).
 */
export function addressedIds(m: ChatMessage): string[] | undefined {
  const ids: string[] = [];
  let words = false;
  for (const p of m.parts ?? [{ start: 0, end: m.text.length }]) {
    if (p.block !== undefined) continue;
    words = true;
    for (const id of answerMarker(m.text.slice(p.start, p.end))?.messageIds ?? []) if (!ids.includes(id)) ids.push(id);
  }
  return ids.length || !words ? ids : undefined;
}

/**
 * Strips the `[m12]` markers opening `m`'s bubbles and sets the person's message each answers (the hub's chat
 * `answers`), reading only messages of `m`'s own chat. `keep`: a bubble that has answers keeps them.
 */
async function answer(tx: Tx, m: ChatMessage, keep = false): Promise<void> {
  const ids = answerIds(m);
  const titles = await jobsNamed(tx, m);
  if (ids.length === 0) return markAnswers(m, () => undefined, keep, titles);
  // An id past what a row number holds names no message; its marker still goes.
  const ns = [...new Set(ids.filter((id) => id.length <= 16).map((id) => id.slice(1)))];
  const r = m.projectRef;
  const rows =
    ns.length === 0
      ? []
      : await tx<{ data: ChatMessage }[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and n = any(${tx.array(ns, "text")}::bigint[])`;
  const byId = new Map(rows.map((row) => [row.data.messageId, row.data]));
  const [last] = await tx<{ seq: string | null }[]>`select max(seq) as seq from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq < ${m.seq} and data ->> 'author' = 'human' and data -> 'history' is null`;
  const latest = last?.seq == null ? undefined : Number(last.seq);
  // Once more than one person has written in this chat, a quote names its asker; counted only when one is quoted.
  let many = false;
  if (rows.some((row) => answerShown(m, row.data, latest))) {
    const [people] = await tx<{ n: string }[]>`select count(distinct data #>> '{person,personId}') as n from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and data -> 'history' is null`;
    many = Number(people?.n ?? 0) > 1;
  }
  markAnswers(m, (id) => answerFor(m, byId.get(id), latest, many), keep, titles);
}

/** The titles of those orders `m`'s questions name that are its own bot's. Reads nothing when they name none. */
async function jobsNamed(tx: Tx, m: ChatMessage): Promise<Map<string, string> | undefined> {
  const orders = askedOrders(m);
  if (orders.length === 0) return undefined;
  const { machineId, projectId } = m.projectRef;
  // An id past what a row number holds names no order.
  const ns = orders.filter((id) => id.length <= 16).map((id) => id.slice(1));
  const rows = await tx<{ n: string; title: string }[]>`select n, data ->> 'title' as title from workstreams
    where machine_id = ${machineId} and project_id = ${projectId} and n = any(${tx.array(ns, "text")}::bigint[])`;
  return new Map(rows.map((row) => [`W${row.n}`, row.title]));
}

/**
 * Stored lead replies as a chat's history reads them, in place: an opening `[m12]` an older fleetd left in a bubble
 * (it cut only the first of `[m1] [m2]`) goes, a bubble keeps the quote it was saved with, and one saved without
 * takes the quote a reply posted now would. Reads nothing unless such an id is left.
 */
export async function quoteLeftovers(tx: Tx, ms: ChatMessage[]): Promise<void> {
  for (const m of ms) {
    if (m.author === "lead" && m.state === "final" && m.history === undefined && answerIds(m).length > 0) await answer(tx, m, true);
  }
}

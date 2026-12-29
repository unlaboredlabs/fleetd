// The stamp on the lead reply that closes an order, "Done in 3m 10s · 3 agents" (the hub's chat/closed.ts,
// ChatMessage.closed): written onto the reply as the lead's run ends, from the log (the order's workstream.done inside
// the run) and the order's record (its start, its agents), so it reads the same after a reload as it did live. An order
// that had come to rest and was taken up again counts from the request the reply answers, not from the day it opened.
import type { ChangeState, ChatClosed, ChatMessage, ProjectRef, Task, Workstream } from "fleetd/contracts";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { runHuman, runWindow } from "../leads/requested.ts";
import { announce, byId, update } from "./messages.ts";

const ORDER_ID = /^W[1-9][0-9]*$/;

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** A run of the lead's `thread` on `machineId` (its bot's, or fleetd's computers), its end logged at `endMs`. */
type RunEnd = { machineId: string; thread: string; endMs: number };

/**
 * The order the lead's run closed: the last workstream.done of `r`'s orders logged inside it, from when the order was
 * asked for in the chat, else opened (`startMs`), to when it closed. One closed before the run began, by the train
 * while the lead was idle, isn't its reply's. Undefined when it closed none.
 */
async function runClosed(tx: Tx, r: ProjectRef, run: RunEnd): Promise<{ workstreamId: string; startMs: number; doneMs: number; floor: number; since: number } | undefined> {
  const { floor, since } = await runWindow(tx, r, run.thread, run.endMs);
  const dones = await tx<{ created_ms: string; w: string | null }[]>`
    select created_ms, data #>> '{data,workstreamId}' as w from events
    where type = 'workstream.done' and machine_id = ${r.machineId} and project_id = ${r.projectId}
      and created_ms > ${floor} and created_ms <= ${since}
    order by seq desc`;
  if (dones.length === 0) return undefined;
  const [began] = await tx<{ ms: string | null }[]>`select min(created_ms) as ms from events
    where type = 'thread.started' and machine_id = ${run.machineId} and thread_id = ${run.thread} and created_ms > ${floor} and created_ms <= ${since}`;
  for (const done of dones) {
    const doneMs = Number(done.created_ms);
    if (began?.ms != null && doneMs < Number(began.ms)) break;
    if (done.w === null || !ORDER_ID.test(done.w)) continue;
    const [row] = await tx<{ data: Workstream; asked: string | null }[]>`
      select data, case when requested_basis = 'chat' then requested_ms end as asked from workstreams where n = ${Number(done.w.slice(1))}`;
    const w = row?.data;
    const created = parseMs(w?.createdAt ?? "");
    if (w === undefined || !sameRef(w.projectRef, r) || created === undefined || doneMs < created) continue;
    const startMs = row?.asked == null ? created : Math.min(created, Number(row.asked));
    return { workstreamId: w.workstreamId, startMs, doneMs, floor, since };
  }
  return undefined;
}

/**
 * When the person asked for what `reply` answers: the first message it names, else the first its run took in. One that
 * says it answers none (`[]`: a message still waits behind its turn) has no such moment.
 */
async function askedMs(tx: Tx, r: ProjectRef, reply: ChatMessage, floor: number, since: number): Promise<number | undefined> {
  if (reply.addressed !== undefined) {
    const named: number[] = [];
    for (const id of reply.addressed) {
      const m = await byId(tx, id);
      const at = m && m.author === "human" && sameRef(m.projectRef, r) ? parseMs(m.createdAt) : undefined;
      if (at !== undefined) named.push(at);
    }
    return named.length > 0 ? Math.min(...named) : undefined;
  }
  const [first] = await tx<{ ms: string | null }[]>`select min(created_ms) as ms from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and created_ms > ${floor} and created_ms <= ${since}
      and held = 0 and data ->> 'author' = 'human' and data -> 'history' is null`;
  return first?.ms == null ? undefined : Number(first.ms);
}

/** Whether the lead's thread was in a turn at `atMs`: a message then joins work already going, and restarts nothing. */
async function leadBusy(tx: Tx, run: RunEnd, atMs: number): Promise<boolean> {
  const [last] = await tx<{ type: string }[]>`select type from events
    where machine_id = ${run.machineId} and thread_id = ${run.thread} and created_ms < ${atMs}
      and type in ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
    order by seq desc limit 1`;
  return last?.type === "thread.started";
}

/**
 * How long nothing of an order must have gone on for it to be at rest: its lead is woken a moment after an agent ends or
 * a pull request lands, and a message in that moment still joins the same work.
 */
const REST_MS = 5 * 60_000;

/**
 * The lead's run of `thread` ended with event `seq`: when it closed an order, its reply (the lead's newest message of
 * the run) carries the stamp, announced with a new `updatedAt` so an open chat takes the stamped copy: the order's
 * whole time and its agents (the tasks its lead started and its QA reviews, never the train's other reviews). When a
 * message of the person's took the order up again, the time and the agents count from it: an order left open for weeks
 * and closed in a minute reads "Done in 1m". That is the newest one that came with the order at rest, its lead idle and,
 * for REST_MS, no agent or train review of it at work and no pull request of it on the train, among the one the reply
 * answers and those whose turn started one of its agents (a wake's reply, as they end, names none). A reply already
 * stamped stays as it is, so a later mirror changes nothing.
 */
export async function stampClosed(tx: Tx, clock: Clock, r: ProjectRef, thread: string, seq: number): Promise<void> {
  const [logged] = await tx<{ created_ms: string; machine_id: string }[]>`select created_ms, machine_id from events where seq = ${seq}`;
  if (!logged) return;
  const run = { machineId: logged.machine_id, thread, endMs: Number(logged.created_ms) };
  const order = await runClosed(tx, r, run);
  if (order === undefined) return;
  const [row] = await tx<{ n: string }[]>`select n from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and created_ms > ${order.floor} and created_ms <= ${order.since}
    and source like ${`lead:${thread}:%`} and data ->> 'author' = 'lead' and data -> 'history' is null and data ->> 'state' = 'final'
    order by seq desc limit 1`;
  const reply = row && await byId(tx, `m${row.n}`);
  if (!reply || reply.closed !== undefined) return;
  const rows = await tx<{ data: Pick<Task, "createdAt" | "endedAt">; counts: boolean }[]>`
    select jsonb_build_object('createdAt', data -> 'createdAt', 'endedAt', data -> 'endedAt') as data,
      (data ->> 'kind' is distinct from 'review' or data -> 'qa' = 'true'::jsonb) is true as counts
    from tasks where workstream_id = ${order.workstreamId}`;
  const tasks = rows.map(({ data, counts }) => ({ from: parseMs(data.createdAt ?? "") ?? 0, to: parseMs(data.endedAt ?? "") ?? Infinity, counts }));
  const agents = tasks.filter((t) => t.counts);
  const changes = await tx<{ state: ChangeState; created: string | null; updated: string | null }[]>`
    select state, data ->> 'createdAt' as created, data ->> 'updatedAt' as updated from changes
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${order.workstreamId}`;
  const work = [...tasks, ...changes.map((c) => ({
    from: parseMs(c.created ?? "") ?? 0, to: TERMINAL_STATES.includes(c.state) ? parseMs(c.updated ?? "") ?? 0 : Infinity,
  }))];
  const asks = [await askedMs(tx, r, reply, order.floor, order.since)];
  for (const a of agents) asks.push((await runHuman(tx, r, thread, a.from))?.atMs);
  let asked: number | undefined;
  for (const ms of asks) {
    if (ms === undefined || ms <= Math.max(order.startMs, asked ?? 0) || ms > order.doneMs) continue;
    if (!work.some((t) => t.from <= ms && t.to + REST_MS > ms) && !await leadBusy(tx, run, ms)) asked = ms;
  }
  const closed: ChatClosed = {
    workstreamId: order.workstreamId,
    ms: order.doneMs - (asked ?? order.startMs),
    agents: asked === undefined ? agents.length : agents.filter((a) => a.from > asked).length,
    since: isoMs(order.floor),
    until: isoMs(order.since),
  };
  const out = await update(tx, reply.messageId, (m) => {
    if (m.closed !== undefined) return false;
    m.closed = closed;
    m.updatedAt = isoMs(clock.now());
    return true;
  });
  if (out) await announce(tx, clock, out);
}

/**
 * A lead reply landed late (the hub's `stampLatest`): its machine couldn't be read when its run ended, so it lands with
 * a later mirror, maybe after a next run's end. The run that closed the project's newest closed order is the first run
 * end of the lead's threads (`runWindow`'s set) after that order's workstream.done; its closing reply is stamped as
 * `stampClosed` does, and stays as it is when it already is. No order closed, or no run ended since: nothing.
 */
export async function stampLatest(tx: Tx, clock: Clock, r: ProjectRef, thread: string): Promise<void> {
  const [end] = await tx<{ seq: string }[]>`
    select seq from events
    where type in ('thread.completed', 'thread.failed', 'thread.interrupted') and machine_id = ${r.machineId}
      and seq > (select max(seq) from events where type = 'workstream.done' and machine_id = ${r.machineId} and project_id = ${r.projectId})
      and thread_id in (
        select ${thread}::text union
        select thread_id from events where type = 'lead.started' and machine_id = ${r.machineId} and project_id = ${r.projectId})
    order by seq limit 1`;
  if (end) await stampClosed(tx, clock, r, thread, Number(end.seq));
}

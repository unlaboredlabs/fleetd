// The stamp on the lead reply that closes an order, "Done in 3m 10s · 3 agents" (ChatMessage.closed): written onto the
// reply as the lead's run ends, from the log (the order's workstream.done inside the run) and the order's record (its
// start, its agents), so it reads the same after a reload as it did live. An order that had come to rest and was taken
// up again counts from the request the reply answers, not from the day it opened. Time in which its agents only waited for
// a computer isn't in it: nobody was doing anything.
import type { Change, ChatClosed, ChatMessage, ProjectRef, Task } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { readWorkstream } from "../leads/records.ts";
import { getRequested, runHuman, runWindow } from "../leads/requested.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { chat } from "./index.ts";

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** A thread's run events, word for word as the index `events_thread_runs` names them, so SQLite reads them from it. */
const RUN_TYPES = "type IN ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')";

/** A run of the lead's `thread` on `machineId`, its end logged at `endMs`. */
type RunEnd = { machineId: string; thread: string; endMs: number };

/**
 * The order the lead's run closed: the last workstream.done of `r`'s orders logged inside it, from when the order was
 * asked for (`startMs`) to when it closed. One closed before the run began, by the train while the lead was idle, isn't
 * its reply's. Undefined when it closed none.
 */
function runClosed(hub: Hub, r: ProjectRef, run: RunEnd): { workstreamId: string; startMs: number; doneMs: number; floor: number; since: number } | undefined {
  const { floor, since } = runWindow(hub.db, r, run.thread, run.endMs);
  const dones = hub.db.all<{ created_ms: number; w: string | null }>(
    `SELECT created_ms, json_extract(data, '$.data.workstreamId') AS w FROM events
     WHERE type = 'workstream.done' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
       AND created_ms > ?3 AND created_ms <= ?4
     ORDER BY seq DESC`,
    [r.machineId, r.projectId, floor, since],
  );
  if (dones.length === 0) return undefined;
  const began = hub.db.all<{ ms: number | null }>(
    `SELECT MIN(created_ms) AS ms FROM events
     WHERE ${RUN_TYPES} AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 AND created_ms > ?3 AND created_ms <= ?4
       AND type = 'thread.started'`,
    [run.machineId, run.thread, floor, since],
  )[0]?.ms;
  for (const done of dones) {
    if (began != null && done.created_ms < began) break;
    const w = done.w === null ? undefined : readWorkstream(hub.db.conn, done.w);
    if (w === undefined || !sameRef(w.projectRef, r)) continue;
    const created = parseMs(w.createdAt);
    if (created === undefined || done.created_ms < created) continue;
    const requested = getRequested(hub.db, w);
    const startMs = requested.basis === "chat" && requested.atMs <= created ? requested.atMs : created;
    return { workstreamId: w.workstreamId, startMs, doneMs: done.created_ms, floor, since };
  }
  return undefined;
}

/**
 * When the person asked for what `reply` answers: the first message it names, else the first its run took in. One that
 * says it answers none (`[]`: a message still waits behind its turn) has no such moment.
 */
function askedMs(hub: Hub, r: ProjectRef, reply: ChatMessage, floor: number, since: number): number | undefined {
  if (reply.addressed !== undefined) {
    const c = chat(hub);
    const named = reply.addressed.flatMap((id) => {
      const m = c.byId(id);
      return m && m.author === "human" && sameRef(m.projectRef, r) ? [parseMs(m.createdAt) ?? Infinity] : [];
    });
    return named.length > 0 ? Math.min(...named) : undefined;
  }
  return hub.db.all<{ ms: number | null }>(
    `SELECT MIN(created_ms) AS ms FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4
       AND held = 0 AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL`,
    [r.machineId, r.projectId, floor, since],
  )[0]?.ms ?? undefined;
}

/** Whether the lead's thread was in a turn at `atMs`: a message then joins work already going, and restarts nothing. */
const leadBusy = (hub: Hub, run: RunEnd, atMs: number): boolean =>
  hub.db.all<{ type: string }>(
    `SELECT type FROM events
     WHERE ${RUN_TYPES} AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 AND created_ms < ?3
     ORDER BY created_ms DESC, seq DESC LIMIT 1`,
    [run.machineId, run.thread, atMs],
  )[0]?.type === "thread.started";

/**
 * How long nothing of an order must have gone on for it to be at rest: its lead is woken a moment after an agent ends or
 * a pull request lands, and a message in that moment still joins the same work.
 */
const REST_MS = 5 * 60_000;

type Span = { from: number; to: number };

/** How much of `spans` lies in `within`, counted once where they overlap. */
function covered(spans: readonly Span[], within: Span): number {
  let total = 0;
  let upTo = within.from;
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const from = Math.max(s.from, upTo);
    const to = Math.min(s.to, within.to);
    if (to <= from) continue;
    total += to - from;
    upTo = to;
  }
  return total;
}

/**
 * The lead's run of `thread` ended with event `seq`: when it closed an order, its reply (the lead's newest message of
 * the run) carries the stamp, announced: the order's whole time and its agents (the tasks its lead started, its QA
 * reviews among them, never the train's reviews), without the time in which nothing of it went on but agents waiting to
 * start. When a message of the person's took the order up again, the time and
 * the agents count from it: an order left open for weeks and closed in a minute reads "Done in 1m". That is the newest
 * one that came with the order at rest, its lead idle and, for REST_MS, no agent or train review of it at work and no
 * pull request of it on the train, among the one the reply answers and those whose turn started one of its agents (a
 * wake's reply, as they end, names none). A reply already stamped stays as it is, so a later mirror changes nothing.
 */
export function stampClosed(hub: Hub, r: ProjectRef, thread: string, seq: number): boolean {
  const logged = hub.db.all<{ created_ms: number; machine_id: string }>("SELECT created_ms, machine_id FROM events WHERE seq = ?1", [seq])[0];
  if (!logged) return false;
  const run = { machineId: logged.machine_id, thread, endMs: logged.created_ms };
  const order = runClosed(hub, r, run);
  if (order === undefined) return false;
  const row = hub.db.all<{ n: number }>(
    `SELECT n FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4
       AND source LIKE 'lead:' || ?5 || ':%' AND json_extract(data, '$.author') = 'lead'
       AND json_extract(data, '$.history') IS NULL AND json_extract(data, '$.state') = 'final'
     ORDER BY seq DESC LIMIT 1`,
    [r.machineId, r.projectId, order.floor, order.since, thread],
  )[0];
  const c = chat(hub);
  const reply = row && c.byId(`m${row.n}`);
  if (!reply || reply.closed !== undefined) return false;
  const tasks = hub.db.all<{ data: string }>("SELECT data FROM tasks WHERE workstream_id = ?1", [order.workstreamId])
    .map((t) => JSON.parse(t.data) as Task)
    .map((t) => ({ from: parseMs(t.createdAt) ?? 0, began: parseMs(t.startedAt ?? ""), to: parseMs(t.endedAt ?? "") ?? Infinity, counts: t.kind !== "review" || t.qa === true }));
  const agents = tasks.filter((t) => t.counts);
  const changes = hub.db.all<{ data: string }>(
    `SELECT data FROM changes WHERE +machine_id = ?1 AND +project_id = ?2
       AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3`,
    [r.machineId, r.projectId, order.workstreamId],
  ).map((c) => JSON.parse(c.data) as Change)
    .map((c) => ({ from: parseMs(c.createdAt) ?? 0, to: TERMINAL_STATES.includes(c.state) ? parseMs(c.updatedAt) ?? 0 : Infinity }));
  const work = [...tasks, ...changes];
  let asked: number | undefined;
  for (const ms of [askedMs(hub, r, reply, order.floor, order.since), ...agents.map((a) => runHuman(hub.db, r, thread, a.from)?.atMs)]) {
    if (ms === undefined || ms <= Math.max(order.startMs, asked ?? 0) || ms > order.doneMs) continue;
    if (!work.some((t) => t.from <= ms && t.to + REST_MS > ms) && !leadBusy(hub, run, ms)) asked = ms;
  }
  const whole = { from: asked ?? order.startMs, to: order.doneMs };
  const atWork = [...changes, ...tasks.map((t) => ({ from: t.began ?? t.to, to: t.to }))];
  // An agent that never started waited until it ended.
  const waiting = tasks.map((t) => ({ from: t.from, to: t.began ?? t.to }));
  const waited = covered([...atWork, ...waiting], whole) - covered(atWork, whole);
  const closed: ChatClosed = {
    workstreamId: order.workstreamId,
    ms: whole.to - whole.from - waited,
    agents: asked === undefined ? agents.length : agents.filter((a) => a.from > asked).length,
    since: isoMs(order.floor),
    until: isoMs(order.since),
  };
  const out = c.update(reply.messageId, (m) => {
    if (m.closed !== undefined) return false;
    m.closed = closed;
    // Newer than the copy an open chat already holds (mirror announced it as it landed), so the apps take this one.
    m.updatedAt = isoMs(nowMs(hub.clock));
    return true;
  });
  if (out) c.announce(out);
  return !!out;
}

/**
 * Replies of the lead's thread landed later than their run's end (its machine couldn't be read then: a mirror once it's
 * back): the lead's latest run that closed an order, the first of its runs to end after the project's newest
 * workstream.done, stamps its reply as if it had just ended. Its run end gave no stamp then, its reply not in yet.
 */
export function stampLatest(hub: Hub, r: ProjectRef, thread: string): void {
  const end = hub.db.all<{ seq: number }>(
    `SELECT seq FROM events
     WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted') AND machine_id = $machine
       AND seq > (SELECT MAX(seq) FROM events WHERE type = 'workstream.done' AND machine_id = $machine
         AND json_extract(data, '$.projectId') = $project)
       AND json_extract(data, '$.threadId') IN (
         SELECT $thread UNION SELECT json_extract(data, '$.threadId') FROM events
         WHERE type = 'lead.started' AND machine_id = $machine
           AND json_extract(data, '$.projectId') = $project)
     ORDER BY seq LIMIT 1`,
    { machine: r.machineId, project: r.projectId, thread },
  )[0];
  if (end) stampClosed(hub, r, thread, end.seq);
}

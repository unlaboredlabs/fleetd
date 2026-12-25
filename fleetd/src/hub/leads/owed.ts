// A research order's answer owed to the person, kept in `research_owed` from its last agent's end until a published
// reply attributed to the order settles it, or the person stops the order (owed_rules.ts says when, and why). Raised as
// that end wakes the lead; checked at each mirror that read the lead's session, over every run end since the result
// not looked at yet (`checked_seq`), and logged before that read began: a run that ended while it read is its own
// mirror's to judge, with its reply. The one ask counts once it reached the lead (`askTaken`): one whose send failed or
// expired undelivered, or that was lost with a hub restart, goes again.
import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { chat } from "../chat/index.ts";
import { leads } from "./index.ts";
import type { Trigger } from "../api/leads.ts";
import { askAlone, askOutcome, askSpent, isResearch, OWED_LINE, type OwedTurn, owedLine, settledBy, undeliveredLine } from "./owed_rules.ts";
import { isClosed, readWorkstream, threadOf } from "./records.ts";
import { runWindow } from "./requested.ts";
import { sendRunId } from "../executor/sessions.ts";
import { leadSource } from "../chat/history.ts";

type Row = { workstream_id: string; through_ms: number; raised_ms: number; asked_ms: number | null; ask_request: string | null; checked_seq: number | null; settled: string | null };

/** What `settled` holds of an order still owed (`settled_ms` null) when a reply may have given its answer already: one
 * by a run that had the result among other things, or the one that settled an earlier result. */
const TOLD = "told";

/** How long after its last agent's end a result with no wake to its lead counts as still on its way at a start: one
 * debouncing when the hub stopped for an upgrade. Older ones are history, never replayed. */
const IN_FLIGHT_MS = 60 * 60 * 1000;

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** The order's agents as the rule reads them: their kinds, whether any is still live (a done one waiting on CI or a
 * Monitor too, as the stalled lines read it), and the newest end. */
function agentsOf(hub: Hub, r: ProjectRef, workstreamId: string): { kinds: string[]; live: boolean; endedMs?: number } {
  const rows = hub.db.all<{ kind: string | null; live: number; ended_at: string | null }>(
    `SELECT json_extract(t.data, '$.kind') AS kind, t.ended_at,
       (t.state IN ('queued', 'running', 'idle') OR 'T' || t.n IN (SELECT task_id FROM ci_waits)
        OR (t.state = 'done' AND EXISTS (SELECT 1 FROM threads th
              WHERE th.machine_id = json_extract(t.data, '$.threadRef.machineId') AND th.thread_id = t.thread_id
                AND json_extract(th.data, '$.watchingUntil') > ?4))) AS live
     FROM tasks t WHERE t.machine_id = ?1 AND t.project_id = ?2 AND t.workstream_id = ?3`,
    [r.machineId, r.projectId, workstreamId, isoMs(nowMs(hub.clock))],
  );
  const ends = rows.flatMap((t) => parseMs(t.ended_at ?? "") ?? []);
  return {
    kinds: rows.map((t) => t.kind ?? "write"),
    live: rows.some((t) => t.live === 1),
    ...(ends.length > 0 ? { endedMs: Math.max(...ends) } : {}),
  };
}

/**
 * An agent of order `workstreamId` ended and woke the lead with its result: when the order is research and none of its
 * agents is live any more, the person is owed its answer through that end. A newer end asks again; the same one never.
 */
export function noteResult(hub: Hub, r: ProjectRef, workstreamId: string): void {
  const w = readWorkstream(hub.db.conn, workstreamId);
  if (!w || !same(w.projectRef, r) || isClosed(w.state)) return;
  const agents = agentsOf(hub, r, workstreamId);
  if (agents.live || agents.endedMs === undefined || !isResearch(agents.kinds)) return;
  hub.db.conn
    .query(
      `INSERT INTO research_owed (workstream_id, machine_id, project_id, through_ms, raised_ms) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (workstream_id) DO UPDATE SET through_ms = excluded.through_ms, raised_ms = excluded.raised_ms,
         asked_ms = NULL, ask_request = NULL, checked_seq = NULL, settled_ms = NULL,
         settled = CASE WHEN settled IN ('closed', 'answered', '${TOLD}') THEN '${TOLD}' END WHERE excluded.through_ms > research_owed.through_ms`,
    )
    .run(workstreamId, r.machineId, r.projectId, agents.endedMs, nowMs(hub.clock));
}

/** The project's research orders still owed an answer. */
export function owedOpen(hub: Hub, r: ProjectRef): { workstreamId: string; throughAt: string; askedAt?: string }[] {
  return open(hub, r).map((o) => ({
    workstreamId: o.workstream_id,
    throughAt: isoMs(o.through_ms),
    ...(o.asked_ms === null ? {} : { askedAt: isoMs(o.asked_ms) }),
  }));
}

const open = (hub: Hub, r: ProjectRef) =>
  hub.db.all<Row>(
    "SELECT workstream_id, through_ms, raised_ms, asked_ms, ask_request, checked_seq, settled FROM research_owed WHERE machine_id = ?1 AND project_id = ?2 AND settled_ms IS NULL ORDER BY through_ms, workstream_id",
    [r.machineId, r.projectId],
  );

function settle(hub: Hub, workstreamId: string, how: "closed" | "answered" | "cancelled" | "undelivered"): void {
  hub.db.conn
    .query("UPDATE research_owed SET settled_ms = ?2, settled = ?3 WHERE workstream_id = ?1 AND settled_ms IS NULL")
    .run(workstreamId, nowMs(hub.clock), how);
}

/** When the order was last closed, on the hub's clock. */
const closedAt = (hub: Hub, workstreamId: string) =>
  hub.db.all<{ at: number | null }>(
    "SELECT max(created_ms) AS at FROM events WHERE type = 'workstream.done' AND json_extract(data, '$.data.workstreamId') = ?1",
    [workstreamId],
  )[0]?.at ?? undefined;

/** Asks the lead for the order's answer. It counts as asked once the wake reached the lead (`askTaken`). */
function ask(hub: Hub, r: ProjectRef, workstreamId: string, title: string, state: string, told: boolean): void {
  leads(hub).wakes.trigger(r, {
    kind: "line",
    line: OWED_LINE,
    text: owedLine(workstreamId, title, askAlone(state), told),
    fold: `owed:${workstreamId}`,
    workstreamId,
  });
}

/** The asks for `workstreamIds` reached the lead, in a send of client request id `request` (none: a fresh session's
 * first message): the one ask is spent. */
export function askTaken(hub: Hub, workstreamIds: string[], request: string | undefined): void {
  const q = hub.db.conn.query("UPDATE research_owed SET asked_ms = ?2, ask_request = ?3 WHERE workstream_id = ?1 AND settled_ms IS NULL");
  for (const id of workstreamIds) q.run(id, nowMs(hub.clock), request ?? null);
}

/** A queued send expired undelivered (or the node refused it): an ask in it never reached the lead, and may go again. */
export function askExpired(hub: Hub, request: string): void {
  hub.db.conn.query("UPDATE research_owed SET asked_ms = NULL, ask_request = NULL WHERE ask_request = ?1 AND settled_ms IS NULL").run(request);
}

/**
 * A wake's research asks as they may go (`working`: a turn of the lead runs): each still owed (`stillOwed`) and worded
 * for its order as it is now. A closed order's goes only as the wake's one trigger into no running turn (`askAlone`):
 * otherwise it is held back, not taken, and the next turn's end asks again. Of several alone, the first goes.
 */
export function asksToGo(hub: Hub, r: ProjectRef, triggers: Trigger[], working: boolean): Trigger[] {
  const isAsk = (t: Trigger) => t.kind === "line" && t.line === OWED_LINE && t.workstreamId !== undefined;
  const state = new Map<string, string>();
  const kept = triggers.filter((t) => {
    if (!isAsk(t) || !stillOwed(hub, r, t.workstreamId!)) return !isAsk(t);
    state.set(t.workstreamId!, readWorkstream(hub.db.conn, t.workstreamId!)?.state ?? "open");
    return true;
  });
  const lone = kept.filter((t) => isAsk(t) && askAlone(state.get(t.workstreamId!)!));
  const goes = lone.length === 0 ? undefined : !working && kept.length === lone.length ? lone[0] : null;
  return kept.flatMap((t) => {
    if (!isAsk(t)) return [t];
    if (lone.includes(t) && t !== goes) return [];
    const w = readWorkstream(hub.db.conn, t.workstreamId!);
    return [{ ...t, text: owedLine(t.workstreamId!, w?.title ?? "", t === goes, owedRow(hub, t.workstreamId!)?.settled === TOLD) } as Trigger];
  });
}

/** A run of the lead's session that is over: the event that ended it (its own `thread.completed`, or the start of the
 * run the session went on to with no end between), when, and its run id when the log has it. */
type End = { seq: number; ms: number; run: string | null; next?: true };

/** The lead's run that ended at `end`, from the log: what each wake was bound to (those that joined it once it began
 * too), whether a person's message joined it, when it began, what its input was bound to, which orders it closed, and
 * whether its own reply landed (`replies`: each run's own reply, its last text's chat source, by run id, as the mirror
 * read the session). A run the session went on from with no end of its own is read up to the next run's start. */
function turnOf(hub: Hub, r: ProjectRef, thread: ThreadRef, end: End, replies: ReadonlyMap<string, string>): OwedTurn {
  // A run with no end of its own: from the end before it (the last before the next run's start) to that start.
  const window = runWindow(hub.db, r, thread.threadId, end.ms);
  const floor = end.next ? window.since : window.floor;
  const since = end.next ? end.ms - 1 : window.since;
  const logged = <T>(type: string, what: string) =>
    hub.db.all<T>(
      `SELECT ${what} FROM events WHERE type = ?1 AND machine_id = ?2 AND json_extract(data, '$.projectId') = ?3
         AND created_ms > ?4 AND created_ms <= ?5 ORDER BY seq`,
      [type, r.machineId, r.projectId, floor, since],
    );
  const woken = logged<{ orders: string | null; at: number }>("lead.woken", "json_extract(data, '$.data.orders') AS orders, created_ms AS at").map((x) => ({
    at: x.at,
    wake: x.orders === null ? {} : { orders: JSON.parse(x.orders) as string[] },
  }));
  const wakes = woken.map((x) => x.wake);
  const started = (runId: string) =>
    hub.db.all<{ n: number }>(
      `SELECT 1 AS n FROM events WHERE type = 'thread.started' AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2
         AND json_extract(data, '$.data.runId') = ?3 LIMIT 1`,
      [thread.machineId, thread.threadId, runId],
    ).length > 0;
  // A person's message joined this run unless its own send started a run of its own, another one (chat/flow.ts deliver),
  // or the hub still holds it: never sent, in no run yet.
  const human = hub.db
    .all<{ n: number }>(
      `SELECT n FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4
         AND held = 0 AND json_extract(data, '$.history') IS NULL AND json_extract(data, '$.author') = 'human'`,
      [r.machineId, r.projectId, floor, since],
    )
    .some((m) => {
      const own = sendRunId(thread, `chat:m${m.n}`);
      return own === end.run || !started(own);
    });
  if (end.run === null) return { wakes, human, closed: [], replied: false };
  // When the run began: its own start, else the last start after the run before it ended.
  const begun = (byRun: boolean) =>
    hub.db.all<{ at: number | null }>(
      `SELECT max(created_ms) AS at FROM events WHERE type = 'thread.started' AND machine_id = ?1
         AND json_extract(data, '$.threadId') = ?2 AND seq < ?3 AND ${byRun ? "json_extract(data, '$.data.runId') = ?4" : "created_ms > ?4"}`,
      [thread.machineId, thread.threadId, end.seq, byRun ? end.run! : floor],
    )[0]?.at ?? undefined;
  const beganMs = begun(true) ?? begun(false);
  // The orders the run itself closed: since it began, never a close of a run before it that had no end of its own.
  const closed =
    beganMs === undefined
      ? []
      : logged<{ w: string | null; at: number }>("workstream.done", "json_extract(data, '$.data.workstreamId') AS w, created_ms AS at").flatMap((x) =>
          x.w !== null && x.at >= beganMs ? [x.w] : [],
        );
  // What the run was dispatched for (inputs.ts): one order alone, or anything else.
  const input = hub.db.all<{ input: string }>(
    `SELECT input FROM lead_run_inputs WHERE machine_id = ?1 AND project_id = ?2 AND thread_machine = ?3 AND thread_id = ?4 AND run_id = ?5`,
    [r.machineId, r.projectId, thread.machineId, thread.threadId, end.run],
  )[0];
  const took = input === undefined ? undefined : (JSON.parse(input.input) as { kind: string; workstreamId?: string; continuations?: string[] });
  // Its own reply, by source, never by when it landed: `(quiet)` lands nothing, and another run's late reply isn't its.
  // A bubble its `reply` call posted mid-turn is its own too, by the run its source names (chat/calls.ts), as of when it
  // landed: one posted before a result came answers something else.
  const source = replies.get(end.run);
  const landed = source === undefined ? undefined : chat(hub).bySource(r, source);
  const prefix = `${leadSource(thread.threadId, "reply:")}${end.run}:`;
  const calledMs =
    hub.db.all<{ at: number | null }>(
      `SELECT max(created_ms) AS at FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND substr(source, 1, length(?3)) = ?3
         AND json_extract(data, '$.author') = 'lead'`,
      [r.machineId, r.projectId, prefix],
    )[0]?.at ?? undefined;
  return {
    run: end.run,
    wakes,
    human,
    closed,
    replied: landed !== undefined && landed.author === "lead" && landed.state === "final",
    ...(calledMs === undefined ? {} : { calledMs }),
    ...(beganMs === undefined ? {} : { beganMs, joined: woken.filter((x) => x.at >= beganMs).map((x) => x.wake) }),
    ...(took === undefined ? {} : { took: took.continuations ?? (took.workstreamId === undefined ? [] : [took.workstreamId]), boundTo: took.kind === "order" && took.workstreamId !== undefined ? took.workstreamId : null }),
  };
}

/** The runs over by `ends`, in order: before each end's own run, any the session went on from with no end of their own
 * (each over at the next run's start). */
function runsOver(hub: Hub, thread: ThreadRef, ends: End[]): End[] {
  return ends.flatMap((end) => {
    const starts = hub.db.all<{ seq: number; ms: number; run: string | null }>(
      `SELECT seq, created_ms AS ms, json_extract(data, '$.data.runId') AS run FROM events WHERE type = 'thread.started'
         AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 AND seq < ?3
         AND seq > (SELECT coalesce(max(seq), 0) FROM events WHERE type = 'thread.completed' AND machine_id = ?1
           AND json_extract(data, '$.threadId') = ?2 AND seq < ?3)
       ORDER BY seq`,
      [thread.machineId, thread.threadId, end.seq],
    );
    const before = starts.flatMap((st, k) => {
      const after = starts[k + 1];
      return after !== undefined && st.run !== null && st.run !== end.run ? [{ seq: after.seq, ms: after.ms, run: st.run, next: true as const }] : [];
    });
    return [...before, end];
  });
}

/**
 * How the closed order's ask of its own went (`askOutcome`), once the run it started is over by the log as of `through`;
 * undefined while it isn't. That run is the ask send's own (`sendRunId`), never another run's end: one that ended, was
 * cut, or went on into the next run with no end between. An ask that started no run of its own went into another run:
 * once a run ended after it, it is given back. An ask in a fresh session's first message is its session's first run.
 */
function attempt(hub: Hub, r: ProjectRef, thread: ThreadRef, row: Row, since: End[], through: number, replies: ReadonlyMap<string, string>): "silent" | "disrupted" | undefined {
  const asked = row.asked_ms!;
  const id = row.workstream_id;
  if (row.ask_request === null) {
    const end = since.find((e) => e.ms > asked);
    return end === undefined ? undefined : askOutcome(turnOf(hub, r, thread, end, replies), id, false);
  }
  const run = sendRunId(thread, row.ask_request);
  const of = (types: string, after = 0) =>
    hub.db.all<{ seq: number; ms: number; type: string; run: string | null }>(
      `SELECT seq, created_ms AS ms, type, json_extract(data, '$.data.runId') AS run FROM events WHERE type IN ${types}
         AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 AND seq > ?3 AND seq <= ?4 ORDER BY seq`,
      [thread.machineId, thread.threadId, after, through],
    );
  const start = of("('thread.started')").find((e) => e.run === run);
  if (start === undefined) return since.some((e) => e.ms > asked) ? "disrupted" : undefined;
  // What ended it: its own end, a cut, or the next run's start with no end between (`runsOver`).
  const over = of("('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited', 'thread.started')", start.seq).find(
    (e) => e.run === run || e.type === "thread.started",
  );
  if (over === undefined) return undefined;
  const end: End = over.type === "thread.started" ? { seq: over.seq, ms: over.ms, run, next: true } : { seq: over.seq, ms: over.ms, run };
  return askOutcome(turnOf(hub, r, thread, end, replies), id, over.type !== "thread.completed" && over.type !== "thread.started");
}

/**
 * At each mirror that read the lead's session `thread` (its replies landed; `replies`, each run's own, by run id): every
 * research answer still owed is settled by a published reply attributed to it (owed_rules.ts) in any run that completed
 * since its result was raised and wasn't looked at yet, or asked for once. An end mirrored while the next turn already
 * ran, or one whose machine was away until a reconnect, is looked at here too; one logged after the read began
 * (`through`, the log's newest seq then) is not, its reply maybe not in `replies`: its own mirror looks at it. `later`:
 * a turn of the lead is still to come (it runs): asking waits for its end, which may answer; settling doesn't wait.
 * Never while the order's agents run again, or while its result or ask is still on its way.
 */
export function checkOwed(hub: Hub, r: ProjectRef, thread: ThreadRef, replies: ReadonlyMap<string, string>, later: boolean, through: number): void {
  const rows = open(hub, r);
  if (rows.length === 0) return;
  // The session's completed runs since the oldest result, oldest first, from the oldest end every row has looked at.
  const from = rows.every((o) => o.checked_seq !== null) ? Math.min(...rows.map((o) => o.checked_seq!)) : 0;
  const ends = runsOver(
    hub,
    thread,
    hub.db.all<End>(
      `SELECT seq, created_ms AS ms, json_extract(data, '$.data.runId') AS run FROM events WHERE type = 'thread.completed'
         AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 AND created_ms >= ?3 AND seq > ?4 AND seq <= ?5 ORDER BY seq`,
      [thread.machineId, thread.threadId, Math.min(...rows.map((o) => o.raised_ms)), from, through],
    ),
  );
  const turns = new Map<number, OwedTurn>();
  const turnAt = (end: End) => {
    let t = turns.get(end.seq);
    if (!t) turns.set(end.seq, (t = turnOf(hub, r, thread, end, replies)));
    return t;
  };
  for (const row of rows) {
    const id = row.workstream_id;
    const w = readWorkstream(hub.db.conn, id);
    // The person stopped the order (or it is gone): nothing is owed for it any more.
    if (!w || !same(w.projectRef, r) || w.state === "stopped") {
      settle(hub, id, "cancelled");
      continue;
    }
    const since = ends.filter((e) => e.ms >= row.raised_ms);
    // A closed order's own ask is answered in its own run only; one taken while the order was open, by any reply since,
    // up to the close.
    const closedMs = askAlone(w.state) ? closedAt(hub, id) : undefined;
    const run = row.ask_request === null ? {} : { run: sendRunId(thread, row.ask_request) };
    const askedOpen = row.asked_ms !== null && !(askAlone(w.state) && askSpent(row.asked_ms, closedMs));
    const asked = row.asked_ms === null ? undefined : { ...run, ...(askedOpen ? { fromMs: row.asked_ms } : {}) };
    let told = row.settled === TOLD;
    let how: "closed" | "answered" | undefined;
    for (const end of since) {
      if (row.checked_seq !== null && end.seq <= row.checked_seq) continue;
      const turn = turnAt(end);
      const before = closedMs === undefined || (turn.beganMs !== undefined && turn.beganMs <= closedMs);
      const did = settledBy(turn, id, row.raised_ms, before || !askedOpen ? asked : undefined);
      if (did === "told") told ||= before;
      else if ((how = did) !== undefined) break;
    }
    // A reply may have given it: the close says it did, as does a turn that took the ask and had nothing to add.
    if (how === undefined && told) {
      if (askAlone(w.state)) how = "closed";
      else if (row.asked_ms !== null && since.some((e) => e.ms > row.asked_ms!)) how = "answered";
      else if (row.settled !== TOLD) hub.db.conn.query("UPDATE research_owed SET settled = ?2 WHERE workstream_id = ?1 AND settled_ms IS NULL").run(id, TOLD);
    }
    if (how !== undefined) {
      settle(hub, id, how);
      continue;
    }
    const newest = since.at(-1);
    if (newest !== undefined && newest.seq !== row.checked_seq) {
      hub.db.conn.query("UPDATE research_owed SET checked_seq = ?2 WHERE workstream_id = ?1").run(id, newest.seq);
    }
    // Its result line, or the ask, still on its way: the turn that takes it decides.
    if (leads(hub).wakes.onItsWay(r, (t) => t.kind === "line" && t.workstreamId === id && (t.line === "task_result" || t.line === OWED_LINE))) continue;
    // One ask per newest result, once a turn that took it ended and none is still to come; still owed after it, an open
    // order's lead state lists it, with no ask again. One taken before a silent close goes once more, alone.
    if (askSpent(row.asked_ms, closedAt(hub, id))) {
      // A closed order's ask of its own was taken, and the run it went in is over with no reply that settles it. Its own
      // run, alone and ended: the person is told once where its results are, in a chat line by fleetd that stays in the
      // chat (its lead isn't sent it), and nothing asks again. Cut, or joined by anything else: no attempt, the ask goes
      // again. Another run's end is no attempt.
      const how = askAlone(w.state) && !later ? attempt(hub, r, thread, row, since, through, replies) : undefined;
      if (how === undefined) continue;
      if (how === "silent") {
        chat(hub).add(r, { author: "agent", by: "fleetd", text: undeliveredLine(id, w.title, row.through_ms), source: `owed:${id}:${row.through_ms}` });
        settle(hub, id, "undelivered");
        continue;
      }
      hub.db.conn.query("UPDATE research_owed SET asked_ms = NULL, ask_request = NULL WHERE workstream_id = ?1").run(id);
    }
    // Asked once a turn that took the result ended (`checked_seq`): an ask whose send failed goes at the next check, a
    // reconnect's too, with no new end.
    if (later || (newest === undefined && row.checked_seq === null) || agentsOf(hub, r, id).live) continue;
    ask(hub, r, id, w.title, w.state, told);
  }
}

const owedRow = (hub: Hub, workstreamId: string) =>
  hub.db.all<{ settled: string | null }>("SELECT settled FROM research_owed WHERE workstream_id = ?1 AND settled_ms IS NULL", [workstreamId])[0];

/** Whether an ask for order `workstreamId`'s answer may still go to its lead: owed, the order not stopped, and none of
 * its agents at work again (a follow-up researcher, one waiting on a Monitor), nor closed after a reply that may have
 * given it. */
export function stillOwed(hub: Hub, r: ProjectRef, workstreamId: string): boolean {
  const w = readWorkstream(hub.db.conn, workstreamId);
  if (!w || !same(w.projectRef, r) || w.state === "stopped") return false;
  const owed = owedRow(hub, workstreamId);
  return owed !== undefined && !(askAlone(w.state) && owed.settled === TOLD) && !agentsOf(hub, r, workstreamId).live;
}

/**
 * At a start, after a build that had no `research_owed`: a research order of a lead's project whose agents all ended
 * within IN_FLIGHT_MS, with no wake naming it since, had its result still on its way when the hub stopped, and is owed
 * its answer. One that reached its lead, or older, is history: never replayed.
 */
function inFlight(hub: Hub): void {
  const now = nowMs(hub.clock);
  for (const lead of leads(hub).records.leadsList()) {
    const r = lead.projectRef;
    for (const w of leads(hub).records.workstreamsList({ projectRef: r, state: "open", limit: 500 })) {
      const agents = agentsOf(hub, r, w.workstreamId);
      if (agents.live || agents.endedMs === undefined || agents.endedMs < now - IN_FLIGHT_MS || !isResearch(agents.kinds)) continue;
      const known = hub.db.all<{ n: number }>("SELECT 1 AS n FROM research_owed WHERE workstream_id = ?1", [w.workstreamId]).length > 0;
      const woken =
        hub.db.all<{ n: number }>(
          `SELECT 1 AS n FROM events WHERE type = 'lead.woken' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
             AND created_ms >= ?3 AND EXISTS (SELECT 1 FROM json_each(data, '$.data.workstreamIds') WHERE value = ?4) LIMIT 1`,
          [r.machineId, r.projectId, agents.endedMs, w.workstreamId],
        ).length > 0;
      if (!known && !woken) noteResult(hub, r, w.workstreamId);
    }
  }
}

/**
 * At the hub's start, after the leads' missed replies landed and were checked: a lead's wakes still on their way died
 * with the hub, so each research order still owed whose agents have all ended, and whose ask never reached its lead,
 * asks once more; not one with a run end not yet checked (its machine away), which the mirror that reads it decides. One
 * the lead was asked about stays on its state with no new ask.
 */
export function resumeOwed(hub: Hub): void {
  inFlight(hub);
  // An ask whose queued send expired while the follower was behind (its write.expired never read) never reached the lead.
  hub.db.conn
    .query(
      `UPDATE research_owed SET asked_ms = NULL, ask_request = NULL WHERE settled_ms IS NULL AND ask_request IS NOT NULL
         AND EXISTS (SELECT 1 FROM events WHERE type = 'write.expired' AND json_extract(data, '$.data.clientRequestId') = research_owed.ask_request)`,
    )
    .run();
  const rows = hub.db.all<Row & { machine_id: string; project_id: string }>(
    "SELECT workstream_id, machine_id, project_id, through_ms, raised_ms, asked_ms, checked_seq, settled FROM research_owed WHERE settled_ms IS NULL",
  );
  for (const row of rows) {
    const r = { machineId: row.machine_id, projectId: row.project_id };
    const w = readWorkstream(hub.db.conn, row.workstream_id);
    if (!w || !same(w.projectRef, r) || w.state === "stopped") {
      settle(hub, row.workstream_id, "cancelled");
      continue;
    }
    const lead = leads(hub).records.leadGet(r);
    if (askSpent(row.asked_ms, closedAt(hub, row.workstream_id)) || !lead || agentsOf(hub, r, row.workstream_id).live) continue;
    const unchecked =
      hub.db.all<{ n: number }>(
        `SELECT 1 AS n FROM events WHERE type = 'thread.completed' AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2
           AND created_ms >= ?3 AND seq > ?4 LIMIT 1`,
        [threadOf(lead).machineId, lead.threadId, row.raised_ms, row.checked_seq ?? 0],
      ).length > 0;
    if (unchecked) continue;
    // Marked as asked for at a check (0 when no end was looked at yet: none is skipped), so a send of this ask the node
    // refuses goes again at the next check, a reconnect's too.
    hub.db.conn.query("UPDATE research_owed SET checked_seq = coalesce(checked_seq, 0) WHERE workstream_id = ?1").run(row.workstream_id);
    ask(hub, r, row.workstream_id, w.title, w.state, row.settled === TOLD);
  }
}

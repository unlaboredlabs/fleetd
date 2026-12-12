// A research order's answer owed to the person, kept in `research_owed` from its last agent's end until a published
// reply attributed to the order settles it, or the person stops the order (owed_rules.ts says when, and why). Raised as
// that end wakes the lead; checked at each end of a lead turn, with the turn's replies landed; an ask that never
// reached the lead, lost with a hub restart, goes again at the next start.
import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { chat } from "../chat/index.ts";
import { leads } from "./index.ts";
import { isResearch, type OwedTurn, RESEARCH_OWED, researchOwedLine, settledBy } from "./owed_rules.ts";
import { isClosed, readWorkstream } from "./records.ts";
import { runWindow } from "./requested.ts";

type Row = { workstream_id: string; through_ms: number; raised_ms: number; asked_ms: number | null };

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** The order's agents as the rule reads them: their kinds, whether any is still live, and the newest end. */
function agentsOf(hub: Hub, r: ProjectRef, workstreamId: string): { kinds: string[]; live: boolean; endedMs?: number } {
  const rows = hub.db.all<{ kind: string | null; live: number; ended_at: string | null }>(
    `SELECT json_extract(t.data, '$.kind') AS kind, t.ended_at,
       (t.state IN ('queued', 'running', 'idle') OR 'T' || t.n IN (SELECT task_id FROM ci_waits)) AS live
     FROM tasks t WHERE t.machine_id = ?1 AND t.project_id = ?2 AND t.workstream_id = ?3`,
    [r.machineId, r.projectId, workstreamId],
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
         asked_ms = NULL, settled_ms = NULL, settled = NULL WHERE excluded.through_ms > research_owed.through_ms`,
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
    "SELECT workstream_id, through_ms, raised_ms, asked_ms FROM research_owed WHERE machine_id = ?1 AND project_id = ?2 AND settled_ms IS NULL ORDER BY through_ms",
    [r.machineId, r.projectId],
  );

function settle(hub: Hub, workstreamId: string, how: "closed" | "answered" | "cancelled"): void {
  hub.db.conn
    .query("UPDATE research_owed SET settled_ms = ?2, settled = ?3 WHERE workstream_id = ?1 AND settled_ms IS NULL")
    .run(workstreamId, nowMs(hub.clock), how);
}

function ask(hub: Hub, r: ProjectRef, workstreamId: string, title: string): void {
  hub.db.conn.query("UPDATE research_owed SET asked_ms = ?2 WHERE workstream_id = ?1").run(workstreamId, nowMs(hub.clock));
  leads(hub).wakes.trigger(r, {
    kind: "line",
    line: RESEARCH_OWED,
    text: researchOwedLine(workstreamId, title),
    fold: `owed:${workstreamId}`,
    workstreamId,
  });
}

/** The lead's run of `thread` that ended at `endMs`, from the log: what each wake was bound to, whether a person wrote
 * in it, when it began, which orders it closed, and whether its own reply (`reply`, its last text's chat source) landed. */
function turnOf(hub: Hub, r: ProjectRef, thread: ThreadRef, endMs: number, reply: string | undefined): OwedTurn {
  const { floor, since } = runWindow(hub.db, r, thread.threadId, endMs);
  const logged = <T>(type: string, what: string) =>
    hub.db.all<T>(
      `SELECT ${what} FROM events WHERE type = ?1 AND machine_id = ?2 AND json_extract(data, '$.projectId') = ?3
         AND created_ms > ?4 AND created_ms <= ?5 ORDER BY seq`,
      [type, r.machineId, r.projectId, floor, since],
    );
  const wakes = logged<{ orders: string | null }>("lead.woken", "json_extract(data, '$.data.orders') AS orders").map((x) =>
    x.orders === null ? {} : { orders: JSON.parse(x.orders) as string[] },
  );
  const closed = logged<{ w: string | null }>("workstream.done", "json_extract(data, '$.data.workstreamId') AS w").flatMap((x) => x.w ?? []);
  const human =
    hub.db.all<{ n: number }>(
      `SELECT 1 AS n FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4
         AND json_extract(data, '$.history') IS NULL AND json_extract(data, '$.author') = 'human' LIMIT 1`,
      [r.machineId, r.projectId, floor, since],
    ).length > 0;
  // When the run began: its own start, after the run before it ended.
  const beganMs = hub.db.all<{ at: number | null }>(
    `SELECT max(created_ms) AS at FROM events WHERE type = 'thread.started' AND machine_id = ?1
       AND json_extract(data, '$.threadId') = ?2 AND created_ms > ?3 AND created_ms <= ?4`,
    [thread.machineId, thread.threadId, floor, since],
  )[0]?.at;
  // Its own reply, by source, never by when it landed: `(quiet)` lands nothing, and another run's late reply isn't its.
  const landed = reply === undefined ? undefined : chat(hub).bySource(r, reply);
  const replied = landed !== undefined && landed.author === "lead" && landed.state === "final";
  return { wakes, human, replied, closed, ...(beganMs == null ? {} : { beganMs }) };
}

/**
 * The project's lead ended a run (event `seq`, its own reply's chat source `reply`), its replies landed and no next run
 * going: each research order still owed is settled when the run's own reply closed or answered it (owed_rules.ts); else
 * the lead is asked once. Not while the order's agents run again, or while its result or ask is still on its way.
 */
export function checkOwed(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number, reply: string | undefined): void {
  const rows = open(hub, r);
  if (rows.length === 0) return;
  const endMs = hub.db.all<{ created_ms: number }>("SELECT created_ms FROM events WHERE seq = ?1", [seq])[0]?.created_ms;
  if (endMs === undefined) return;
  let turn: OwedTurn | undefined;
  for (const row of rows) {
    const id = row.workstream_id;
    const w = readWorkstream(hub.db.conn, id);
    // The person stopped the order (or it is gone): nothing is owed for it any more.
    if (!w || !same(w.projectRef, r) || w.state === "stopped") {
      settle(hub, id, "cancelled");
      continue;
    }
    if (agentsOf(hub, r, id).live) continue;
    const onItsWay = leads(hub).wakes.pending(r, (t) => t.kind === "line" && t.workstreamId === id && (t.line === "task_result" || t.line === RESEARCH_OWED));
    if (onItsWay) continue;
    turn ??= turnOf(hub, r, thread, endMs, reply);
    const how = settledBy(turn, id, row.raised_ms);
    if (how !== undefined) settle(hub, id, how);
    // One ask per newest result; still owed after it, the lead's state lists it, with no ask again.
    else if (row.asked_ms === null) ask(hub, r, id, w.title);
  }
}

/** Whether an ask for `workstreamId` reached its lead since `sinceMs`: a `lead.woken` carrying it. */
function askWent(hub: Hub, r: ProjectRef, workstreamId: string, sinceMs: number): boolean {
  return (
    hub.db.all<{ n: number }>(
      `SELECT 1 AS n FROM events WHERE type = 'lead.woken' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
         AND created_ms >= ?3 AND EXISTS (SELECT 1 FROM json_each(data, '$.data.triggers') WHERE value = ?4)
         AND EXISTS (SELECT 1 FROM json_each(data, '$.data.workstreamIds') WHERE value = ?5) LIMIT 1`,
      [r.machineId, r.projectId, sinceMs, RESEARCH_OWED, workstreamId],
    ).length > 0
  );
}

/**
 * At the hub's start: a lead's wakes still on their way died with the hub, so each research order still owed whose
 * agents have all ended, and whose ask never reached its lead, asks once more. One the lead was asked about stays on its
 * state with no new ask.
 */
export function resumeOwed(hub: Hub): void {
  const rows = hub.db.all<Row & { machine_id: string; project_id: string }>(
    "SELECT workstream_id, machine_id, project_id, through_ms, raised_ms, asked_ms FROM research_owed WHERE settled_ms IS NULL",
  );
  for (const row of rows) {
    const r = { machineId: row.machine_id, projectId: row.project_id };
    const w = readWorkstream(hub.db.conn, row.workstream_id);
    if (!w || !same(w.projectRef, r) || w.state === "stopped") {
      settle(hub, row.workstream_id, "cancelled");
      continue;
    }
    if (agentsOf(hub, r, row.workstream_id).live || !leads(hub).records.leadGet(r)) continue;
    if (row.asked_ms !== null && askWent(hub, r, row.workstream_id, row.asked_ms)) continue;
    ask(hub, r, row.workstream_id, w.title);
  }
}

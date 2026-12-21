// When the human asked for an order, for the time from order to merged. A
// submitted order was asked for when it was submitted. One the lead opens was asked for at the earliest human chat
// message its run took in, stamped as it opens; with none, it is when it opened, and says so.
import type { PersonRef, ProjectRef, Workstream } from "../../shared/contracts.ts";
import type { HubDb } from "../store/db.ts";
import { parseMs } from "../store/time.ts";
import { workstreamNumber } from "./records.ts";
import type { Requested, RequestedBasis } from "./stored.ts";

export type { Requested, RequestedBasis } from "./stored.ts";

/** The event log keeps 30 days: a run that ended before then left no event, and no message it took in is newer. */
export const LOG_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export type RunWindow = { floor: number; since: number; interrupted: boolean };

/**
 * Recipient hint only, never for authorization: the earliest human chat message written since
 * the project's lead last ended a run, or the one sent with `now` that interrupted it.
 */
export function runHuman(
  db: HubDb,
  r: ProjectRef,
  thread: string,
  nowMs: number,
  window?: RunWindow,
): { atMs: number; person?: PersonRef } | undefined {
  const { floor, since, interrupted } = window ?? runWindow(db, r, thread, nowMs);
  const found = interrupted
    ? db.all<{ created_ms: number; person: string | null }>(
        `SELECT created_ms, json_extract(data, '$.person') AS person FROM chat_messages
         WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4 AND held = 0
           AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL
           AND json_extract(data, '$.delivery') IS NOT NULL
           AND (created_ms > ?5 OR json_extract(data, '$.delivery') = 'now')
         ORDER BY seq LIMIT 1`,
        [r.machineId, r.projectId, floor, nowMs, since],
      )[0]
    : db.all<{ created_ms: number; person: string | null }>(
        `SELECT created_ms, json_extract(data, '$.person') AS person FROM chat_messages
         WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4 AND held = 0
           AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL
           AND json_extract(data, '$.delivery') IS NOT NULL
         ORDER BY seq LIMIT 1`,
        [r.machineId, r.projectId, Math.max(floor, since), nowMs],
      )[0];
  if (!found) return undefined;
  let person: PersonRef | undefined;
  try {
    person = found.person ? (JSON.parse(found.person) as PersonRef) : undefined;
  } catch {
    person = undefined;
  }
  return { atMs: found.created_ms, ...(person ? { person } : {}) };
}

/**
 * The lead's running turn as the event log bounds it: `since`, when its last run ended (the running one began after);
 * `floor`, when the run before that ended; and whether the last one was interrupted (a message sent with `now`).
 */
export function runWindow(db: HubDb, r: ProjectRef, thread: string, nowMs: number, preloaded?: { minEventMs?: number | null; startedThreads?: readonly string[] }): RunWindow {
  const hasBefore =
    preloaded && "minEventMs" in preloaded
      ? preloaded.minEventMs !== null && preloaded.minEventMs !== undefined && preloaded.minEventMs <= nowMs
      : db.conn.query("SELECT 1 FROM events WHERE created_ms <= ?1 LIMIT 1").get(nowMs) !== null;
  if (!hasBefore) {
    const floor = nowMs - LOG_KEPT_MS;
    return { floor, since: floor, interrupted: false };
  }
  // The lead's earlier threads count too: a fresh lead's first run follows the old one's last.
  const threads = new Set<string>([thread]);
  if (preloaded?.startedThreads !== undefined) {
    for (const t of preloaded.startedThreads) threads.add(t);
  } else {
    const started = db.all<{ t: string | null }>(
      `SELECT DISTINCT json_extract(data, '$.threadId') AS t FROM events
       WHERE type = 'lead.started' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2`,
      [r.machineId, r.projectId],
    );
    for (const row of started) if (row.t !== null) threads.add(row.t);
  }
  const ends: { seq: number; created_ms: number; type: string }[] = [];
  for (const t of threads) {
    for (const row of db.all<{ seq: number; created_ms: number; type: string }>(
      `SELECT seq, created_ms, type FROM events
       WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
         AND json_extract(data, '$.threadId') = ?1 AND created_ms <= ?2
       ORDER BY seq DESC LIMIT 2`,
      [t, nowMs],
    )) {
      ends.push(row);
    }
  }
  ends.sort((a, b) => b.seq - a.seq);
  const floor = ends[1]?.created_ms ?? nowMs - LOG_KEPT_MS;
  return { floor, since: ends[0]?.created_ms ?? floor, interrupted: ends[0]?.type === "thread.interrupted" };
}

/** Stamps a lead-opened order with when it was asked for. */
export function setRequested(db: HubDb, w: Workstream, requested: Requested): void {
  db.conn
    .query("UPDATE workstreams SET requested_ms = ?1, requested_basis = ?2 WHERE n = ?3")
    .run(requested.atMs, requested.basis, workstreamNumber(w.workstreamId));
}

/** When the order was asked for: its stamp, else when it was submitted, else (a lead's) when it opened. */
export function getRequested(db: HubDb, w: Workstream): Requested {
  const stamp = db.all<{ requested_ms: number | null; requested_basis: string | null }>(
    "SELECT requested_ms, requested_basis FROM workstreams WHERE n = ?",
    [workstreamNumber(w.workstreamId)],
  )[0];
  const basis = stamp?.requested_basis;
  if (stamp?.requested_ms != null && (basis === "source" || basis === "chat" || basis === "opened")) {
    return { atMs: stamp.requested_ms, basis };
  }
  const [at, b]: [string, RequestedBasis] = w.source.channel === "lead" ? [w.createdAt, "opened"] : [w.source.at, "source"];
  return { atMs: parseMs(at) ?? 0, basis: b };
}

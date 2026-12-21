// An open incident order's stalled step, from the hub's store, back to its lead (incident_rules.ts says which and
// when). Checked every INCIDENT_CHECK_MS; the lead's digest shows each stalled incident on every wake, and the lead is
// woken once per stall: the key it was last woken for is kept on the order's row, so a restart neither repeats a wake
// nor loses one that came due while the hub was down.
import type { Change, HumanRequest, ProjectRef, Workstream } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { leadWakes } from "../api/leads.ts";
import type { HubDb } from "../store/db.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { isBack } from "../train/back.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { incidentStall, type IncidentMotion, type IncidentStall } from "./incident_rules.ts";
import { openRequests } from "./ports.ts";
import { workstreamNumber } from "./records.ts";
import { wakeUnattended } from "../checklist/follow_up.ts";

export { INCIDENT_STALL_MS } from "./incident_rules.ts";

/** How often the hub looks: a stall reaches its lead at most this long after INCIDENT_STALL_MS. */
export const INCIDENT_CHECK_MS = 60_000;

const ms = (at: string | null | undefined) => parseMs(at ?? "") ?? undefined;

const ENDED_STATES = new Set<string>(TERMINAL_STATES);
const INCIDENT_BATCH = 400;

type TaskFact = { state: string; ended_at: string | null; created: string | null; watching: number };

function buildIncidentMotion(
  w: Workstream,
  tasks: readonly TaskFact[],
  changes: readonly Change[],
  requests: readonly HumanRequest[],
): IncidentMotion {
  const live = changes.filter((c) => !ENDED_STATES.has(c.state));
  const back = live.filter(isBack);
  const queued = tasks.filter((t) => t.state === "queued").map((t) => ms(t.created) ?? 0);
  const running =
    tasks.some((t) => t.state === "running" || t.state === "idle" || (t.state === "done" && t.watching === 1)) || live.some((c) => !isBack(c));
  // The latest agent to end, and whether it failed: a later success or a cancellation clears an earlier failure.
  const last = tasks.filter((t) => t.ended_at).sort((a, b) => (ms(a.ended_at) ?? 0) - (ms(b.ended_at) ?? 0)).at(-1);
  const merged = changes.filter((c) => c.state === "merged").map((c) => ms(c.updatedAt) ?? 0);
  const lastMovedMs = Math.max(
    ms(w.createdAt) ?? 0,
    ms(w.updatedAt) ?? 0,
    ...tasks.map((t) => ms(t.ended_at) ?? 0),
    ...changes.map((c) => ms(c.updatedAt) ?? 0),
  );
  const recurredAtMs = ms(w.recurredAt);
  return {
    workstreamId: w.workstreamId,
    lastMovedMs,
    running,
    waiting: requests.some((q) => q.workstreamId === w.workstreamId),
    ...(recurredAtMs === undefined ? {} : { recurredAtMs }),
    ...(queued.length > 0 ? { queuedSinceMs: Math.min(...queued) } : {}),
    ...(last?.state === "failed" ? { failedAtMs: ms(last.ended_at) ?? lastMovedMs } : {}),
    ...(back.length > 0 ? { handedBackAtMs: Math.min(...back.map((c) => ms(c.updatedAt) ?? 0)) } : {}),
    ...(merged.length > 0 ? { mergedAtMs: Math.max(...merged) } : {}),
  };
}

/** The order's facts as the rule reads them. */
export function incidentMotion(db: HubDb, w: Workstream, requests: readonly HumanRequest[], now: string): IncidentMotion {
  const r = w.projectRef;
  const tasks = db.all<TaskFact>(
    `SELECT t.state, t.ended_at, json_extract(t.data, '$.createdAt') AS created,
            (('T' || t.n) IN (SELECT task_id FROM ci_waits)
             OR EXISTS (SELECT 1 FROM threads th
                          WHERE json_valid(th.data) AND json_extract(th.data, '$.watchingUntil') IS NOT NULL
                            AND th.thread_id = t.thread_id AND +th.machine_id = json_extract(t.data, '$.threadRef.machineId')
                            AND json_extract(th.data, '$.watchingUntil') > ?4)) AS watching
       FROM tasks t WHERE +t.machine_id = ?1 AND +t.project_id = ?2 AND t.workstream_id = ?3 ORDER BY t.n`,
    [r.machineId, r.projectId, w.workstreamId, now],
  );
  const changes = db
    .all<{ data: string }>(`SELECT data FROM changes WHERE +machine_id = ?1 AND +project_id = ?2 AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3 ORDER BY n`, [
      r.machineId,
      r.projectId,
      w.workstreamId,
    ])
    .map((row) => JSON.parse(row.data) as Change);
  return buildIncidentMotion(w, tasks, changes, requests);
}

const isIncident = (w: Workstream) => w.state === "open" && w.brief?.incident !== undefined;

/** The project's stalled incidents now, the longest waiting first: its digest's lines. */
export function incidentStalls(db: HubDb, open: readonly Workstream[], requests: readonly HumanRequest[], atMs: number): IncidentStall[] {
  const incidents = open.filter(isIncident);
  if (incidents.length === 0) return [];
  const now = isoMs(atMs);
  if (incidents.length === 1) {
    const s = incidentStall(incidentMotion(db, incidents[0]!, requests, now), atMs);
    return s ? [s] : [];
  }
  const byProject = new Map<string, { r: ProjectRef; list: Workstream[] }>();
  for (const w of incidents) {
    const k = `${w.projectRef.machineId}/${w.projectRef.projectId}`;
    const entry = byProject.get(k) ?? { r: w.projectRef, list: [] };
    entry.list.push(w);
    byProject.set(k, entry);
  }
  const out: IncidentStall[] = [];
  for (const { r, list } of byProject.values()) {
    const tasksByWs = new Map<string, TaskFact[]>();
    const changesByWs = new Map<string, Change[]>();
    for (let i = 0; i < list.length; i += INCIDENT_BATCH) {
      const chunk = list.slice(i, i + INCIDENT_BATCH).map((w) => w.workstreamId);
      const taskPlaceholders = chunk.map((_, idx) => `?${idx + 4}`).join(", ");
      const taskRows = db.all<TaskFact & { workstream_id: string }>(
        `SELECT t.workstream_id, t.state, t.ended_at, json_extract(t.data, '$.createdAt') AS created,
                (('T' || t.n) IN (SELECT task_id FROM ci_waits)
                 OR EXISTS (SELECT 1 FROM threads th
                              WHERE json_valid(th.data) AND json_extract(th.data, '$.watchingUntil') IS NOT NULL
                                AND th.thread_id = t.thread_id AND +th.machine_id = json_extract(t.data, '$.threadRef.machineId')
                                AND json_extract(th.data, '$.watchingUntil') > ?3)) AS watching
           FROM tasks t WHERE +t.machine_id = ?1 AND +t.project_id = ?2 AND t.workstream_id IN (${taskPlaceholders}) ORDER BY t.n`,
        [r.machineId, r.projectId, now, ...chunk],
      );
      for (const row of taskRows) {
        const arr = tasksByWs.get(row.workstream_id) ?? [];
        arr.push(row);
        tasksByWs.set(row.workstream_id, arr);
      }
      const changePlaceholders = chunk.map((_, idx) => `?${idx + 3}`).join(", ");
      const changeRows = db.all<{ workstream_id: string; data: string }>(
        `SELECT (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) AS workstream_id, data
           FROM changes
          WHERE +machine_id = ?1 AND +project_id = ?2
            AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) IN (${changePlaceholders})
          ORDER BY n`,
        [r.machineId, r.projectId, ...chunk],
      );
      for (const row of changeRows) {
        const arr = changesByWs.get(row.workstream_id) ?? [];
        arr.push(JSON.parse(row.data) as Change);
        changesByWs.set(row.workstream_id, arr);
      }
    }
    for (const w of list) {
      const s = incidentStall(
        buildIncidentMotion(w, tasksByWs.get(w.workstreamId) ?? [], changesByWs.get(w.workstreamId) ?? [], requests),
        atMs,
      );
      if (s) out.push(s);
    }
  }
  return out.sort((a, b) => a.sinceMs - b.sinceMs);
}

/** The stall key the order's lead was last woken for. */
export function wokenFor(db: HubDb, workstreamId: string): string | undefined {
  return db.all<{ k: string | null }>("SELECT incident_woken AS k FROM workstreams WHERE n = ?", [workstreamNumber(workstreamId)])[0]?.k ?? undefined;
}

/** Records `key` as woken for, unless it already was: whether this call claimed it. */
export function claimWake(db: HubDb, workstreamId: string, key: string): boolean {
  const res = db.conn
    .query("UPDATE workstreams SET incident_woken = ?1 WHERE n = ?2 AND state = 'open' AND incident_woken IS NOT ?1")
    .run(key, workstreamNumber(workstreamId));
  return res.changes > 0;
}

/** One pass over every open incident order: wakes the lead of each newly stalled one, once per stall. */
export function wakeStalledIncidents(hub: Hub): IncidentStall[] {
  const atMs = nowMs(hub.clock);
  const rows = hub.db.all<{ data: string }>(
    "SELECT data FROM workstreams WHERE state = 'open' AND json_extract(data, '$.brief.incident') IS NOT NULL ORDER BY n",
  );
  const byProject = new Map<string, { r: ProjectRef; open: Workstream[] }>();
  for (const row of rows) {
    const w = JSON.parse(row.data) as Workstream;
    const k = `${w.projectRef.machineId}/${w.projectRef.projectId}`;
    const p = byProject.get(k) ?? { r: w.projectRef, open: [] };
    p.open.push(w);
    byProject.set(k, p);
  }
  const woken: IncidentStall[] = [];
  for (const { r, open } of byProject.values()) {
    const requests = openRequests(hub, r, 200);
    for (const s of incidentStalls(hub.db, open, requests, atMs)) {
      if (!claimWake(hub.db, s.workstreamId, s.key)) continue;
      leadWakes(hub).trigger(r, { kind: "line", line: "incident", workstreamId: s.workstreamId, text: s.line });
      woken.push(s);
    }
  }
  wakeUnattended(hub);
  return woken;
}

/** The order's stalled step now, if any: what `brief_create` with `recurred` answers with. Claims its wake, as the lead hears it in that answer. */
export function stallNow(hub: Hub, w: Workstream): IncidentStall | undefined {
  if (!isIncident(w)) return undefined;
  const atMs = nowMs(hub.clock);
  const s = incidentStall(incidentMotion(hub.db, w, openRequests(hub, w.projectRef, 200), isoMs(atMs)), atMs);
  if (s) claimWake(hub.db, s.workstreamId, s.key);
  return s;
}

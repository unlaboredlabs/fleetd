// When each open order last moved and whether anything of it is busy, from the hub's store, for the lead state's
// stalled-order lines (stalled_rules.ts says which orders get one, and how).
import type { Change, HumanRequest, ProjectRef, ThreadRef, Workstream } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import { sendRunId } from "../executor/sessions.ts";
import type { HubDb } from "../store/db.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { ChangeRecords } from "../train/records.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { pendingChanges, stranded, STRANDED, type Stranded } from "../train/stranded.ts";
import { inputOrigin, type LeadInput, type LeadOrigin } from "./inputs.ts";
import { leadWiring } from "./ports.ts";
import { readWorkstream } from "./records.ts";
import { owedStateLine } from "./owed_rules.ts";
import { stalledLines as rules } from "./stalled_rules.ts";

export { STALLED_MS } from "./stalled_rules.ts";

export function recoveryLines(hub: Hub, project: ProjectRef): string[] {
  return pendingChanges(new ChangeRecords(hub.db), project, hub.clock.now()).map(notice => notice.line);
}

function eligibleFor(hub: Hub, origin: LeadOrigin, change: Change): boolean {
  if (origin.kind === "order") return origin.workstreamId === change.workstreamId;
  if (origin.kind === "background") return origin.continuations?.length === 1 && origin.continuations[0] === change.workstreamId;
  if (origin.kind === "unknown") return false;
  return readWorkstream(hub.db.conn, change.workstreamId)?.startedBy?.personId === origin.person.personId;
}

const dispatches = (hub: Hub) => hub.area("leadRecovery", () => new Map<string, { text: string; prompt: string }>());

export function beforeRecovery(hub: Hub, request: string, prompt: string): string {
  const dispatch = dispatches(hub).get(request);
  return dispatch?.prompt === prompt ? dispatch.text : prompt;
}

const messageDigest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

export function queuedRecovery(hub: Hub, thread: ThreadRef, request: string, text: string, replay: boolean) {
  const records = new ChangeRecords(hub.db);
  const runId = sendRunId(thread, request);
  const rows = hub.db.all<{ data: string; input: string | null; omitted: string | null }>(`SELECT c.data, i.input, json_extract(s.state, '$.omitted') AS omitted FROM train_waits s
    JOIN changes c ON c.n = CAST(substr(s.change_id, 2) AS INTEGER)
    LEFT JOIN lead_run_inputs i ON i.machine_id = c.machine_id AND i.project_id = c.project_id
      AND i.thread_machine = ? AND i.thread_id = ? AND i.run_id = ?
    WHERE s.kind = ? AND json_extract(s.state, '$.request') = ? ORDER BY s.since_ms, c.n`,
    [thread.machineId, thread.threadId, runId, STRANDED, request]);
  const lines: string[] = [];
  const omitted = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const change = JSON.parse(row.data) as Change;
    const notice = !row.omitted && stranded(records, change, hub.clock.now());
    if (notice && row.input && eligibleFor(hub, inputOrigin(hub, change.projectRef, [JSON.parse(row.input) as LeadInput]), change)) {
      lines.push(notice.line);
    } else if (replay) {
      omitted.set(change.changeId, JSON.parse(row.omitted ?? "{}"));
    } else releaseRecovery(hub, change.changeId, request);
  }
  const message = lines.length ? `${text}\n\n${lines.join("\n")}` : text;
  if (omitted.size) {
    const digest = messageDigest(message);
    for (const [changeId, versions] of omitted) {
      if (digest in versions) continue;
      hub.db.conn.query(`UPDATE train_waits SET state = json_set(state, '$.omitted', json(?))
        WHERE kind = ? AND change_id = ? AND json_extract(state, '$.request') = ?`)
        .run(JSON.stringify({ ...versions, [digest]: message.length }), STRANDED, changeId, request);
    }
  }
  return {
    message,
    async keptOriginal() {
      for (const [changeId, versions] of omitted) if (!Object.keys(versions).length) omitted.delete(changeId);
      if (!omitted.size) return;
      const result = await executors(hub).call(thread.machineId, "read", {
        op: "window", sessionId: thread.threadId, itemId: runId, before: 0, after: 0,
      }, READ_TIMEOUT_MS);
      const original = result.kind === "window" && result.entries.find(entry => entry.id === runId);
      if (!original || original.kind !== "message" || original.role !== "user" || original.runId !== runId) return omitted.clear();
      for (const [changeId, versions] of omitted) {
        if (!Object.entries(versions).some(([digest, length]) => messageDigest(original.text.slice(-length)) === digest)) omitted.delete(changeId);
      }
    },
    accepted() {
      for (const changeId of omitted.keys()) releaseRecovery(hub, changeId, request);
    },
  };
}

export function eligibleRecovery(hub: Hub, project: ProjectRef, input: LeadInput | undefined): Stranded[] {
  if (!input || input.kind === "unknown") return [];
  const now = hub.clock.now();
  const pending = pendingChanges(new ChangeRecords(hub.db), project, now);
  if (!pending.length || leadWiring(hub).hooks.leadWorking?.(project)) return [];
  const origin = inputOrigin(hub, project, [input]);
  return pending.filter(({ change }) => eligibleFor(hub, origin, change));
}

export function claimRecovery(hub: Hub, request: string, eligible: Stranded[]): Stranded[] {
  const claim = hub.db.conn.query(`UPDATE train_waits SET state = json_set(state, '$.request', ?)
    WHERE kind = ? AND change_id = ? AND head = ? AND json_extract(state, '$.blocker') = ?
      AND json_extract(state, '$.request') IS NULL AND NOT coalesce(json_extract(state, '$.inactive'), 0)`);
  return eligible.filter(({ change, state }) =>
    claim.run(request, STRANDED, change.changeId, change.headSha, state.blocker).changes === 1);
}

export function withRecovery<T>(hub: Hub, project: ProjectRef, input: LeadInput | undefined, request: string, text: string, send: (prompt: string) => Promise<T>): Promise<T> {
  const eligible = eligibleRecovery(hub, project, input);
  if (!eligible.length) return send(text);
  let dispatch: Promise<T> | undefined;
  hub.db.transaction(() => {
    const claimed = claimRecovery(hub, request, eligible);
    if (claimed.length) dispatch = sendClaimed(hub, request, text, `${text}\n\n${claimed.map(({ line }) => line).join("\n")}`, send);
  });
  return dispatch ?? send(text);
}

async function sendClaimed<T>(hub: Hub, request: string, text: string, prompt: string, send: (prompt: string) => Promise<T>): Promise<T> {
  const sending = dispatches(hub);
  sending.set(request, { text, prompt });
  try {
    return await send(prompt);
  } catch (error) {
    recoveryExpired(hub, request);
    throw error;
  } finally {
    sending.delete(request);
  }
}

function releaseRecovery(hub: Hub, changeId: string, request: string): void {
  hub.db.conn.query(`UPDATE train_waits SET state = json_remove(state, '$.request', '$.omitted')
    WHERE kind = ? AND change_id = ? AND json_extract(state, '$.request') = ?`).run(STRANDED, changeId, request);
}

export function recoveryExpired(hub: Hub, request?: string): void {
  const expired = request === undefined
    ? "IN (SELECT json_extract(data, '$.data.clientRequestId') FROM events WHERE type = 'write.expired')"
    : "= ?";
  hub.db.conn.query(`UPDATE train_waits SET state = json_remove(state, '$.request', '$.omitted') WHERE kind = ? AND json_extract(state, '$.request') ${expired}`)
    .run(STRANDED, ...(request === undefined ? [] : [request]));
  hub.db.conn.query(`DELETE FROM lead_follow_up WHERE request ${expired}`).run(...(request === undefined ? [] : [request]));
}

/** Whether anything of the order runs, is queued or waits: a live task, a done one's wait_ci or Monitor, a PR on the train. */
export function busy(db: HubDb, r: ProjectRef, workstreamId: string, now: string): boolean {
  const tasks = db.all<{ n: number }>(
    `SELECT 1 AS n FROM tasks t WHERE +t.machine_id = ?1 AND +t.project_id = ?2 AND t.workstream_id = ?3
       AND (t.state IN ('queued', 'running', 'idle')
            OR (t.state = 'done' AND 'T' || t.n IN (SELECT task_id FROM ci_waits))
            OR (t.state = 'done' AND EXISTS (SELECT 1 FROM threads th
                  WHERE json_valid(th.data) AND json_extract(th.data, '$.watchingUntil') IS NOT NULL
                    AND th.thread_id = t.thread_id AND +th.machine_id = json_extract(t.data, '$.threadRef.machineId')
                    AND json_extract(th.data, '$.watchingUntil') > ?4)))
     LIMIT 1`,
    [r.machineId, r.projectId, workstreamId, now],
  );
  if (tasks.length > 0) return true;
  const ended = TERMINAL_STATES.map((s) => `'${s}'`).join(", ");
  return (
    db.all<{ n: number }>(
      `SELECT 1 AS n FROM changes WHERE +machine_id = ?1 AND +project_id = ?2 AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3
         AND state NOT IN (${ended}) LIMIT 1`,
      [r.machineId, r.projectId, workstreamId],
    ).length > 0
  );
}

/** When the order last moved: it changed, a task of it ended, or a PR of it left the train. */
export function orderActivity(db: HubDb, r: ProjectRef, w: Workstream) {
  const row = db.all<{ task: string | null; change: string | null }>(
    `SELECT (SELECT MAX(ended_at) FROM tasks WHERE +machine_id = ?1 AND +project_id = ?2 AND workstream_id = ?3) AS task,
            (SELECT MAX(json_extract(data, '$.updatedAt')) FROM changes
               WHERE +machine_id = ?1 AND +project_id = ?2 AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3) AS change`,
    [r.machineId, r.projectId, w.workstreamId],
  )[0];
  const lastMovedMs = Math.max(...[w.createdAt, w.updatedAt, row?.task, row?.change].map((at) => parseMs(at ?? "") ?? 0));
  return { lastMovedMs, task: row?.task, change: row?.change };
}

const WORKSTREAM_BATCH = 400;

/**
 * A line per open research order whose answer is still owed after its one ask, none of its agents at work again (owed.ts;
 * a closed one can't be answered by closing it), oldest first, then one per open order with nothing running, queued or waiting for over STALLED_MS,
 * the longest idle first.
 */
export function stalledLines(db: HubDb, r: ProjectRef, open: Workstream[], requests: HumanRequest[], nowMs: number): string[] {
  const now = isoMs(nowMs);
  const owed = db.all<{ workstream_id: string; through_ms: number }>(
    `SELECT o.workstream_id, o.through_ms FROM research_owed o JOIN workstreams w ON 'W' || w.n = o.workstream_id
       WHERE o.machine_id = ?1 AND o.project_id = ?2 AND o.settled_ms IS NULL AND o.asked_ms IS NOT NULL AND w.state = 'open'
       ORDER BY o.through_ms, o.workstream_id`,
    [r.machineId, r.projectId],
  );
  const ids = [...new Set([...open.map((w) => w.workstreamId), ...owed.map((o) => o.workstream_id)])];
  const taskMax = new Map<string, string>();
  const changeMax = new Map<string, string>();
  const busyIds = new Set<string>();
  const ended = TERMINAL_STATES.map((s) => `'${s}'`).join(", ");
  for (let i = 0; i < ids.length; i += WORKSTREAM_BATCH) {
    const chunk = ids.slice(i, i + WORKSTREAM_BATCH);
    const placeholders = chunk.map((_, idx) => `?${idx + 4}`).join(", ");
    const taskRows = db.all<{ workstream_id: string; max_ended: string | null; is_busy: number }>(
      `SELECT t.workstream_id,
              MAX(t.ended_at) AS max_ended,
              MAX(CASE WHEN t.state IN ('queued', 'running', 'idle')
                            OR (t.state = 'done' AND 'T' || t.n IN (SELECT task_id FROM ci_waits))
                            OR (t.state = 'done' AND EXISTS (SELECT 1 FROM threads th
                                  WHERE json_valid(th.data) AND json_extract(th.data, '$.watchingUntil') IS NOT NULL
                                    AND th.thread_id = t.thread_id AND +th.machine_id = json_extract(t.data, '$.threadRef.machineId')
                                    AND json_extract(th.data, '$.watchingUntil') > ?3))
                       THEN 1 ELSE 0 END) AS is_busy
         FROM tasks t
        WHERE +t.machine_id = ?1 AND +t.project_id = ?2 AND t.workstream_id IN (${placeholders})
        GROUP BY t.workstream_id`,
      [r.machineId, r.projectId, now, ...chunk],
    );
    for (const row of taskRows) {
      if (row.max_ended !== null) taskMax.set(row.workstream_id, row.max_ended);
      if (row.is_busy !== 0) busyIds.add(row.workstream_id);
    }
    const changePlaceholders = chunk.map((_, idx) => `?${idx + 3}`).join(", ");
    const changeRows = db.all<{ workstream_id: string; max_updated: string | null; is_busy: number }>(
      `SELECT (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) AS workstream_id,
              MAX(json_extract(data, '$.updatedAt')) AS max_updated,
              MAX(CASE WHEN state NOT IN (${ended}) THEN 1 ELSE 0 END) AS is_busy
         FROM changes
        WHERE +machine_id = ?1 AND +project_id = ?2
          AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) IN (${changePlaceholders})
        GROUP BY 1`,
      [r.machineId, r.projectId, ...chunk],
    );
    for (const row of changeRows) {
      if (row.max_updated !== null) changeMax.set(row.workstream_id, row.max_updated);
      if (row.is_busy !== 0) busyIds.add(row.workstream_id);
    }
  }
  const orders = open.map((w) => {
    const lastMovedMs = Math.max(
      parseMs(w.createdAt) ?? 0,
      parseMs(w.updatedAt) ?? 0,
      parseMs(taskMax.get(w.workstreamId) ?? "") ?? 0,
      parseMs(changeMax.get(w.workstreamId) ?? "") ?? 0,
    );
    return { workstreamId: w.workstreamId, lastMovedMs, busy: busyIds.has(w.workstreamId) };
  });
  // Not while the order's agents are at work again: its answer waits for them.
  const owing = owed.filter((o) => !busyIds.has(o.workstream_id));
  return [...owing.map((o) => owedStateLine(o.workstream_id, o.through_ms)), ...rules(orders, requests, nowMs)];
}

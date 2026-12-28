import type { Change, ProjectRef, Task } from "../../shared/contracts.ts";
import { redact } from "../../shared/redact.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { numberOf, TaskRecords } from "../tasks/records.ts";
import { conflicting, isBack } from "./back.ts";
import { oneLine } from "./events.ts";
import { conflicts, held, type Pull, TRAIN_CONTEXT } from "./github.ts";
import { hostApi } from "./host_api.ts";
import { BACK_IDLE_MS, BLOCKED_PREFIX, timedOut } from "./notes.ts";
import { type ChangeRecords, WAIT_BACK } from "./records.ts";
import { checks } from "./rules.ts";
import type { Train } from "./service.ts";

export const STRANDED = "stranded";
type State = { blocker: string; conflict?: boolean; green?: boolean; inactive?: boolean; request?: string };
const blocker = (change: Change) => JSON.stringify([change.state, change.lastError]);

function reason(records: ChangeRecords, change: Change, now: number, conflict: boolean): string | undefined {
  const { machineId, projectId } = change.projectRef;
  const db = records.db.conn;
  const order = db.query(`SELECT 1 FROM workstreams WHERE n = ? AND machine_id = ? AND project_id = ? AND state = 'open'`)
    .get(Number(change.workstreamId.slice(1)), machineId, projectId);
  if (!order || records.latestFor(change.repo, change.prNumber)?.changeId !== change.changeId) return;
  const writer = change.taskId ? TaskRecords.get(db, change.taskId)?.task : undefined;
  const why = writerReason(records, change, writer, now, conflict);
  if (!why) return;
  const replacements = records.db.all<{ data: string }>(`SELECT t.data FROM tasks t JOIN workstreams w ON w.n = CAST(substr(t.workstream_id, 2) AS INTEGER)
    WHERE t.machine_id = ? AND t.project_id = ? AND t.state IN ('running','queued','idle','done') AND w.state = 'open'
      AND json_extract(t.data, '$.kind') = 'write' AND json_extract(t.data, '$.pr') = ? COLLATE NOCASE`,
    [machineId, projectId, change.prUrl]);
  if (replacements.some(row => !writerReason(records, change, JSON.parse(row.data) as Task, now, conflict))) return;
  return why;
}

/** Why the PR's ended `writer` won't push to it by itself; undefined while it works on it, or something will wake it. */
export function writerReason(records: ChangeRecords, change: Pick<Change, "projectRef" | "prUrl">, writer: Task | undefined, now: number, conflict: boolean): string | undefined {
  const { machineId, projectId } = change.projectRef;
  const db = records.db.conn;
  if (!writer) return "no writer";
  if (["running", "queued", "idle"].includes(writer.state)) return;
  if (writer.state === "cancelled") return "writer cancelled; no accepted handoff";
  if (writer.state === "failed") {
    const recovery = writer.recovery;
    return recovery && recovery.count >= recovery.max ? "writer exhausted automatic retries" : "writer failed";
  }
  if (TaskRecords.monitorWait(db, numberOf(writer.taskId), isoMs(now))) return;
  if (db.query("SELECT 1 FROM task_questions WHERE task_id = ? LIMIT 1").get(writer.taskId)) return;
  if (db.query(`SELECT 1 FROM tasks WHERE machine_id = ? AND project_id = ? AND workstream_id = ? AND state IN ('running','queued','idle')
    AND json_extract(data, '$.helperOf') = ? LIMIT 1`).get(machineId, projectId, writer.workstreamId, writer.taskId)) return;
  const waits = records.db.all<{ url: string; merged: string | null }>("SELECT url, merged FROM ci_waits WHERE task_id = ?", [writer.taskId]);
  if (waits.some(wait => wait.url.toLowerCase() !== change.prUrl.toLowerCase() || (wait.merged === null && !conflict))) return;
  return waits.length ? "waiting on this PR cannot unblock it" : "writer ended without a push or a live wait";
}

/** Whether the PR conflicts with its base, as last read: GitHub then runs no CI on it, so a wait on its checks never ends. */
export function inConflict(records: ChangeRecords, change: Change): boolean {
  const wait = records.wait(change.changeId, STRANDED);
  return conflicting(change) || (wait?.head === change.headSha && (JSON.parse(wait.state) as State).conflict === true);
}

export async function observeStranded(train: Train, change: Change, pull: Pull, blocked: boolean): Promise<void> {
  const { records } = train;
  const now = train.nowMs();
  const prior = records.wait(change.changeId, STRANDED);
  const state = prior?.head === change.headSha ? JSON.parse(prior.state) as State : undefined;
  const back = records.wait(change.changeId, WAIT_BACK);
  const since = back?.head === change.headSha ? back.sinceMs : parseMs(change.updatedAt);
  const conflict = conflicts(pull) || conflicting(change);
  if (!blocked || !isBack(change) || (timedOut(change) && back?.head !== change.headSha) || pull.draft || held(pull) ||
      since === undefined || now - since < BACK_IDLE_MS || !reason(records, change, now, conflict)) {
    // `inConflict` reads the flag of an inactive one too.
    if (state && (!state.inactive || (state.conflict === true) !== conflict)) records.setWait(change.changeId, STRANDED, change.headSha, JSON.stringify({ ...state, conflict, inactive: true }));
    return;
  }
  const key = blocker(change);
  const next: State = state?.blocker === key ? state : { blocker: key };
  next.conflict = conflict;
  delete next.inactive;
  if (change.state === "ci_failed" && !next.request && (!prior || state?.blocker !== key || now - prior.sinceMs >= BACK_IDLE_MS)) {
    const runs = await hostApi(train, change.repo).checkRuns(change.repo, change.headSha, pull.base.ref).catch(() => []);
    const currentRuns = runs.filter(run => run.name !== TRAIN_CONTEXT && (!run.head_sha || run.head_sha === change.headSha));
    next.green = checks(currentRuns).kind === "green" && currentRuns.some(run => run.conclusion === "success");
    const current = records.get(change.changeId);
    if (!current || current.headSha !== change.headSha || blocker(current) !== key || records.wait(change.changeId, STRANDED)?.state !== prior?.state) return;
    records.restartWait(change.changeId, STRANDED, change.headSha, now);
  }
  const value = JSON.stringify(next);
  if (prior?.head !== change.headSha) records.startWait(change, STRANDED, change.headSha, now, value);
  else if (value !== prior.state) records.setWait(change.changeId, STRANDED, change.headSha, value);
}

export type Stranded = { change: Change; line: string; shipping: string; state: State };

export function stranded(records: ChangeRecords, change: Change, now: number): Stranded | undefined {
  if (!isBack(change)) return;
  const wait = records.wait(change.changeId, STRANDED);
  if (wait?.head !== change.headSha) return;
  const state = JSON.parse(wait.state) as State;
  if (state.inactive || state.blocker !== blocker(change)) return;
  const why = reason(records, change, now, state.conflict === true);
  if (!why) return;
  let action = "Confirm an authorized writer takes this PR and resolves the blocker.";
  if (change.state === "ci_failed") action = state.green
    ? "The last check runs read on this head were green. Reconcile the recorded failure with required CI before retrying."
    : "Verify the latest runs on this head before handing off any remaining failure.";
  if (change.lastError?.startsWith(`${BLOCKED_PREFIX}checked on screens:`)) action = "Have QA compare the failed check with the current user steps; do not assume clearance.";
  const problem = redact(change.lastError ?? change.state);
  const line = `Recovery needed: ${change.repo}#${change.prNumber} at ${change.headSha.slice(0, 12)}: ${oneLine(problem, 220)}; ${why}. ${action}`;
  const shipping = `Recovery needed: ${why}. ${action} ${problem}`;
  return { change, line, shipping, state };
}

export function pendingChanges(records: ChangeRecords, project: ProjectRef, now: number): Stranded[] {
  const rows = records.db.all<{ data: string }>(`SELECT c.data FROM train_waits s JOIN changes c ON c.n = CAST(substr(s.change_id, 2) AS INTEGER)
    WHERE s.kind = ? AND c.machine_id = ? AND c.project_id = ? AND json_extract(s.state, '$.request') IS NULL ORDER BY s.since_ms, c.n`,
    [STRANDED, project.machineId, project.projectId]);
  return rows.flatMap(row => stranded(records, JSON.parse(row.data) as Change, now) ?? []);
}

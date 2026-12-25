// Who works on a PR now: the agent that last pushed to its branch. An agent that takes a PR over pushes to the branch of
// the one that opened it, and nothing else says so: its own branch has no PR, and its lead needn't name one at its
// start. Its finished `git push` does, read off its thread as it comes (../executor/pushes.ts), and kept as one row per
// branch (`train_waits` of kind `pushed`: its writer in `head`, the branch in `state`), which `Train.withWriter` reads.
//
// An agent's pushes to its own branch write nothing until its order has a later writer, which may be on its PR, or
// another pushed there: a PR with one writer has no row.
import type { Change, ThreadRef } from "../../shared/contracts.ts";
import type { Push } from "../executor/pushes.ts";
import type { HubDb } from "../store/db.ts";
import { writersBranch } from "../tasks/pr.ts";
import { TaskRecords } from "../tasks/records.ts";

const PUSHED = "pushed";

/** Keeps the thread's writer as the one who last pushed to each branch; read again, or out of order, a push changes nothing. */
export function keepPushes(db: HubDb, r: ThreadRef, pushes: readonly Push[]): void {
  // By its thread, on whichever machine it runs: `tasks.machine_id` is its project's.
  const task = TaskRecords.byThread(db.conn, r)?.task;
  if (task?.kind !== "write" || task.integrationOwner) return;
  const { machineId, projectId } = task.projectRef;
  const alone = !db.all(`SELECT 1 FROM tasks WHERE machine_id = ?1 AND project_id = ?2 AND workstream_id = ?3 AND n > ?4 AND json_extract(data, '$.kind') = 'write' LIMIT 1`,
    [machineId, projectId, task.workstreamId, Number(task.taskId.slice(1))]).length;
  for (const { branch, repo = "", atMs } of pushes) {
    if (alone && task.branch && writersBranch(task.taskId, task.branch, branch) &&
        !db.all("SELECT 1 FROM train_waits WHERE kind = ?1 AND state = ?2 AND (repo IN ('', ?3) OR ?3 = '')", [PUSHED, branch, repo]).length) continue;
    db.conn.query(
      `INSERT INTO train_waits (change_id, kind, repo, head, since_ms, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (change_id, kind) DO UPDATE SET head = excluded.head, since_ms = excluded.since_ms WHERE train_waits.since_ms < excluded.since_ms`,
    ).run(`${PUSHED}:${repo}#${branch}`, PUSHED, repo, task.taskId, atMs, branch);
  }
}

/** The live writer of the PR's order that last pushed to its branch, and when, if it was started after `after` (its number) or is the one the Change names. */
export function pusher(db: HubDb, change: Change, after: number): { taskId: string; atMs: number } | undefined {
  const { machineId, projectId } = change.projectRef;
  const [row] = db.all<{ taskId: string; atMs: number }>(
    `SELECT head AS taskId, since_ms AS atMs FROM (SELECT head, since_ms FROM train_waits WHERE kind = ?1 AND repo IN ('', ?2) AND state = ?3
       ORDER BY since_ms DESC LIMIT 1) JOIN tasks ON n = CAST(substr(head, 2) AS INTEGER) WHERE (n > ?4 OR n = ?8) AND machine_id = ?5 AND project_id = ?6 AND workstream_id = ?7
       AND state NOT IN ('failed', 'cancelled')`,
    [PUSHED, change.repo.toLowerCase(), change.branch, after, machineId, projectId, change.workstreamId, Number(change.taskId?.slice(1) ?? 0)]);
  return row;
}

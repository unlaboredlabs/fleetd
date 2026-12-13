// One durable run per Change. The order of slots is the assignment order, never event arrival order.
import type { Database } from "bun:sqlite";
import type { HubDb } from "../store/db.ts";
import { ChangeRecords, TERMINAL_STATES } from "../train/records.ts";
import type { Run } from "./plan.ts";

export function runOf(db: Database, changeId: string): Run | undefined {
  const row = db.query<{ plan: string | null }, [string]>("SELECT plan FROM review_councils WHERE change_id = ?").get(changeId);
  return row?.plan ? JSON.parse(row.plan) : undefined;
}

export function saveRun(db: Database, changeId: string, run: Run, now: number): void {
  db.query(`INSERT INTO review_councils (change_id, plan, updated_ms) VALUES (?, ?, ?)
    ON CONFLICT(change_id) DO UPDATE SET plan = excluded.plan, updated_ms = excluded.updated_ms`)
    .run(changeId, JSON.stringify(run), now);
}

export function reviewCanResume(db: HubDb, taskId: string): boolean {
  const binding = db.conn.query<{ change_id: string; role: string }, [string]>(
    "SELECT change_id, role FROM review_tasks WHERE task_id = ?").get(taskId);
  if (!binding) return true;
  if (binding.role !== "reviewer" || db.conn.query("SELECT 1 FROM review_verdicts WHERE task_id = ?").get(taskId)) return false;
  const change = new ChangeRecords(db).get(binding.change_id);
  const run = runOf(db.conn, binding.change_id);
  return !!change && !TERMINAL_STATES.includes(change.state) && !!run && !run.settled &&
    run.patchId === change.patchId && run.headSha === change.headSha && run.slots.some(slot => slot.taskId === taskId && !slot.failure);
}

// One durable run per Change. The order of slots is the assignment order, never event arrival order.
import type { Database } from "bun:sqlite";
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

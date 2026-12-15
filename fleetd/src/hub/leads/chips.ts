import type { ModelChip, ProjectRef, ReviewSlot } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { chipMismatch } from "../../shared/model_chips.ts";
import type { Hub } from "../api/hub.ts";
import { workstreamNumber } from "./records.ts";

export function orderChips(hub: Hub, order: string): ModelChip[] {
  const row = hub.db.conn.query<{ model_chips: string | null }, [number]>("SELECT model_chips FROM workstreams WHERE n = ?").get(workstreamNumber(order));
  return row?.model_chips ? JSON.parse(row.model_chips) : [];
}

export function bindChips(hub: Hub, order: string, chips: readonly ModelChip[]): void {
  if (chips.length) hub.db.conn.query("UPDATE workstreams SET model_chips = ? WHERE n = ?").run(JSON.stringify(chips), workstreamNumber(order));
}

export function reviewChips(hub: Hub, change: { projectRef: ProjectRef; workstreamId: string; taskId?: string }): ModelChip[] {
  if (change.taskId) {
    const row = hub.db.conn.query<{ model_chips: string | null }, [number, string, string, string]>(
      "SELECT model_chips FROM tasks WHERE n = ? AND machine_id = ? AND project_id = ? AND workstream_id = ?",
    ).get(Number(change.taskId.slice(1)), change.projectRef.machineId, change.projectRef.projectId, change.workstreamId);
    if (row) return row.model_chips ? JSON.parse(row.model_chips) : [];
  }
  return orderChips(hub, change.workstreamId);
}

export function requireChip(chips: readonly ModelChip[], pick: ModelChip, role: string): void {
  const problem = chipMismatch(chips, pick);
  if (problem) throw new ToolError("invalid", `${role}: ${problem}`, "Match model, reasoning (reviewer: effort) and speed. Omit speed for standard.");
}

export function bindReviewers(chips: readonly ModelChip[], reviewers: ReviewSlot[]): ReviewSlot[] {
  if (!chips.length) return reviewers;
  return reviewers.map(pick => {
    requireChip(chips, pick, "Reviewer");
    return { ...pick, mandate: "exact" };
  });
}

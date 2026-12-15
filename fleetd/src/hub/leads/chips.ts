import type { ModelChip, ProjectRef, ReviewSlot } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { chipMismatch } from "../../shared/model_chips.ts";
import type { Hub } from "../api/hub.ts";
import { turnChipSets } from "./inputs.ts";
import { workstreamNumber } from "./records.ts";

export function orderChips(hub: Hub, order: string): ModelChip[] {
  const row = hub.db.conn.query<{ model_chips: string | null }, [number]>("SELECT model_chips FROM workstreams WHERE n = ?").get(workstreamNumber(order));
  return row?.model_chips ? JSON.parse(row.model_chips) : [];
}

export function bindChips(hub: Hub, order: string, chips: readonly ModelChip[]): void {
  if (chips.length) hub.db.conn.query("UPDATE workstreams SET model_chips = ? WHERE n = ?").run(JSON.stringify(chips), workstreamNumber(order));
}

export function leadChips(hub: Hub, project: ProjectRef, order: string): ModelChip[] {
  const current = turnChipSets(hub, project);
  const saved = orderChips(hub, order);
  if (!current.length) return saved;
  if (current.some(set => set.length === saved.length && saved.every(chip => !chipMismatch(set, chip)))) return saved;
  return current.flat();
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

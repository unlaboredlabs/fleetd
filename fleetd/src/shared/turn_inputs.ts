// The contributors to a provider turn, independently of the accounting run still active.
import { companyOf } from "./ai_models.ts";
import type { RunInfo } from "./sessions.ts";

/** Codex and Antigravity close one accounting run for each steer accepted into the same turn.
 * Only a confirmed stop breaks that chain. Preserved messages count only once actually carried. */
export function turnInputs(model: string, runs: RunInfo[]): string[] {
  const running = runs.filter((r) => r.status === "running" || r.status === "waiting");
  if (!running.length) return [];
  const steers = companyOf(model) !== "claude";
  const included = new Set(running.map((r) => r.id));
  if (steers && runs.some((r) => r.supersededBy && included.has(r.supersededBy))) {
    const previous = new Map<string, string[]>();
    for (const r of runs) {
      if (!r.supersededBy || r.supersededByStop) continue;
      const earlier = previous.get(r.supersededBy) ?? [];
      earlier.push(r.id);
      previous.set(r.supersededBy, earlier);
    }
    // Set iteration visits new entries, including a chain of successive steers.
    for (const id of included) for (const earlier of previous.get(id) ?? []) included.add(earlier);
  }
  const contributing = included.size === running.length ? running : runs.filter((r) => included.has(r.id));
  // A legacy node can prepend a lost queued message to the next dispatch without naming it.
  // Don't infer a contributor from adjacency. Withhold attribution until a clean turn boundary.
  if (contributing.some((r) => r.carriedRunIds === undefined && r.ordinal > 1)) {
    const byOrdinal = new Map(runs.map((r) => [r.ordinal, r]));
    for (const r of contributing) {
      if (r.carriedRunIds !== undefined) continue;
      const prior = byOrdinal.get(r.ordinal - 1);
      if (prior && (prior.failure?.class === "sandbox" || (!prior.startedAt && (prior.status === "failed" || prior.status === "interrupted")))) return [];
    }
  }
  const ids = new Set<string>();
  for (const run of contributing.sort((a, b) => a.ordinal - b.ordinal)) {
    if (run.carriedRunIds === null) return [];
    for (const id of run.carriedRunIds ?? []) ids.add(id);
    ids.add(run.id);
  }
  return [...ids];
}

// The contributors to a provider turn, independently of the accounting run still active.
import { companyOf } from "./ai_models.ts";
import { neverBegan, type RunInfo } from "./sessions.ts";

export function endedTurnInputs(runs: RunInfo[], runId: string): Set<string> {
  const turn = new Set([runId]);
  const prior = new Map<string, string[]>();
  const include = (id: string, input: string) => {
    const ids = prior.get(id) ?? [];
    ids.push(input);
    prior.set(id, ids);
  };
  for (const run of runs) {
    if (run.joinedTo) {
      include(run.joinedTo, run.id);
      include(run.id, run.joinedTo);
    }
    if (run.supersededBy && !run.supersededByStop) include(run.supersededBy, run.id);
  }
  for (const id of turn) for (const earlier of prior.get(id) ?? []) turn.add(earlier);
  const contributors = runs.filter(run => turn.has(run.id));
  for (const run of contributors) for (const id of run.carriedRunIds ?? []) turn.add(id);
  return turn;
}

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
  // A legacy node can prepend a lost queued message to the next dispatch without naming it, and a
  // delayed retry keeps its earlier ordinal, so the message can ride on an older run. Don't infer a
  // contributor from adjacency: withhold attribution while any such message could still be in this turn.
  const legacy = contributing.filter((r) => r.carriedRunIds === undefined);
  if (legacy.length) {
    const from = Math.min(...legacy.map((r) => r.ordinal)) - 1;
    const preserved = (r: RunInfo) =>
      neverBegan(r.failure) || (!r.startedAt && (r.status === "failed" || r.status === "interrupted"));
    if (runs.some((r) => r.ordinal >= from && !included.has(r.id) && preserved(r))) return [];
  }
  const ids = new Set<string>();
  for (const run of contributing.sort((a, b) => a.ordinal - b.ordinal)) {
    if (run.carriedRunIds === null) return [];
    for (const id of run.carriedRunIds ?? []) ids.add(id);
    ids.add(run.id);
  }
  return [...ids];
}

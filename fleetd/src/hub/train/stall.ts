// When CI on a head has run out of time, and what the train says did. Only two things use time up: a job that runs
// too long, counted from its own start, and checks none of which starts or finishes any more. A job that waits for a
// free machine while others go on is neither, however long ago the first check started: a repo's few Mac runners take
// the jobs of every PR one after another.
import { parseMs } from "../store/time.ts";
import type { CheckRun } from "./checks.ts";
import { NEVER_RAN_WAIT_MS } from "./notes.ts";
import { type BatchSkip, gatedName } from "./next_rules.ts";
import type { Stall } from "./rules.ts";

/** How long a check may run, and how long queued ones may wait with none starting or finishing. */
export type CiLimits = { ciTimeoutMs: number; ciQueueCeilingMs: number };

const stamp = (at: string | null | undefined) => (at ? parseMs(at) : undefined);
const names = (runs: CheckRun[]) => [...new Set(runs.map((r) => r.name))];

/**
 * How CI on a head ran out of time since it entered CI at `sinceMs`; undefined while it hasn't. `own`: every check on
 * the head. The unfinished ones waited for decide it (`waiting`); with none, every unfinished one does, as a required
 * check may only appear once the jobs it needs are done. `unreported`: checks waited for that never came.
 */
export function stalled(own: CheckRun[], waiting: CheckRun[], unreported: string[], sinceMs: number, nowMs: number, limits: CiLimits): Stall | undefined {
  const over = (since: number, limit: number) => nowMs - Math.max(since, sinceMs) >= limit;
  if (own.length + waiting.length === 0) return over(sinceMs, limits.ciTimeoutMs) ? { kind: "no_checks" } : undefined;
  const open = waiting.length > 0 ? waiting : own.filter((r) => r.status !== "completed");
  const running = open.filter((r) => r.status === "in_progress");
  const long = running.filter((r) => over(stamp(r.started_at) ?? sinceMs, limits.ciTimeoutMs));
  if (long.length > 0) return { kind: "running", names: names(long) };
  if (running.length > 0) return undefined;
  // GitHub stamps a queued check's `started_at` too, with when it was made: only one a runner took has started.
  const moved = own.flatMap((r) => (r.status === "completed" ? [stamp(r.started_at), stamp(r.completed_at)] : r.status === "in_progress" ? [stamp(r.started_at)] : []));
  const last = Math.max(sinceMs, ...moved.filter((t) => t !== undefined));
  if (open.length > 0) return over(last, limits.ciQueueCeilingMs) ? { kind: "queued", names: names(open) } : undefined;
  if (!over(last, limits.ciTimeoutMs)) return undefined;
  return unreported.length > 0 ? { kind: "unreported", names: unreported, all: true } : { kind: "unsettled" };
}

/** Whether time alone ran out: a check that never ran, or has no job in the head's tree, won't come however long it waits. */
export const timeAlone = (stall: Stall) => stall.kind !== "never_ran" && stall.kind !== "removed";

/** Of the checks a batch PR skips (`skips`), those a PR's own head (`own`) hasn't passed: no batch it is in can stand in for them. */
export function onlyAlone(own: CheckRun[], skips: BatchSkip[]): string[] {
  const done = (r: CheckRun) => r.status === "completed" && ["success", "neutral", "skipped"].includes(r.conclusion ?? "");
  return skips.map((b) => b.name).filter((n) => {
    const runs = own.filter((r) => gatedName(n, r.name));
    return runs.length === 0 || !runs.every(done);
  });
}

/** Of the checks `needs`, those a green head with these `runs` skipped or never ran. */
export const notRun = (runs: CheckRun[], needs: string[]) =>
  needs.filter((n) => {
    const its = runs.filter((r) => gatedName(n, r.name));
    return its.length === 0 || its.some((r) => r.conclusion === "skipped");
  });

/** What ran out, for the people and leads who read it. */
export function stallWhy(stall: Stall, limits: CiLimits): string {
  const min = (ms: number) => Math.round(ms / 60_000);
  switch (stall.kind) {
    case "no_checks":
      return `no check reported within ${min(limits.ciTimeoutMs)} min`;
    case "queued":
      return `${stall.names.join(", ")} waited for a runner, and no check started or finished for ${min(limits.ciQueueCeilingMs)} min`;
    case "running":
      return `${stall.names.join(", ")} ran for ${min(limits.ciTimeoutMs)} min without finishing`;
    case "unsettled":
      return `every check finished, but it still wasn't green ${min(limits.ciTimeoutMs)} min later`;
    case "unreported":
      return `the ${stall.all ? "required " : ""}check${stall.names.length === 1 ? "" : "s"} ${stall.names.join(", ")} never reported within ${min(limits.ciTimeoutMs)} min of the last one to finish; every other check passed`;
    case "never_ran": {
      const one = stall.names.length === 1;
      return (
        `the check${one ? "" : "s"} ${stall.names.join(", ")} never ran, and every other check finished and passed ${min(NEVER_RAN_WAIT_MS)} min ago. The bot's train ` +
        `settings or the repo's .fleetd/train.json name ${one ? "it" : "them"}: if a job was renamed or removed, fix the name there`
      );
    }
    case "removed": {
      const one = stall.names.length === 1;
      return (
        `its tree has no job for the check${one ? "" : "s"} ${stall.names.join(", ")}, which the base requires: ${one ? "it" : "they"} can't run on it, and ` +
        `GitHub won't merge it until the base's rules stop requiring ${one ? "it" : "them"} (a repo admin's change: ask ` +
        "for it first, or keep the job)"
      );
    }
  }
}

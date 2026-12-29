// When CI on a head has run out of time, and what the train says did. Only two things use time up: a job that runs
// too long, counted from its own start, and checks none of which starts or finishes any more. A job that waits for a
// free machine while others go on is neither, however long ago the first check started: a repo's few Mac runners take
// the jobs of every PR one after another.
import type { CheckRun } from "fleetd/hub/train/checks";
import { CI_QUEUE_CEILING_MS, CI_RUNNING_TIMEOUT_MS } from "fleetd/hub/train/notes";
import { type BatchSkip, gatedName, type Lone, unprovenSkips } from "fleetd/hub/train/next_rules";
import type { Stall } from "fleetd/hub/train/rules";
import { type CiLimits, stallWhy as hubStallWhy, stalled as hubStalled } from "fleetd/hub/train/stall";
import type { Judged } from "./settings.ts";

const LIMITS: CiLimits = { ciTimeoutMs: CI_RUNNING_TIMEOUT_MS, ciQueueCeilingMs: CI_QUEUE_CEILING_MS };

/** How CI on a head ran out of time since it entered CI at `sinceMs`, by the hub's rule; undefined while it hasn't. */
export const stalled = ({ own, waiting, unreported }: Pick<Judged, "own" | "waiting" | "unreported">, sinceMs: number, nowMs: number) =>
  hubStalled(own, waiting, unreported, sinceMs, nowMs, LIMITS);

/** What ran out, for the people and leads who read it: the hub's words. */
export const stallWhy = (stall: Stall) => hubStallWhy(stall, LIMITS);

/**
 * What a PR alone still needs when it runs out of time: the checks its own head waits for, that never reported
 * (`absent`), or skipped for want of the label (`lone`), and those a batch PR skips (`skips`), which only a PR's own
 * head runs. The batch built on it lands it only once it ran each of them itself (`notRun`).
 */
export function stillNeeds({ own, waiting, absent = [] }: Pick<Judged, "own" | "waiting"> & { absent?: string[] }, skips: BatchSkip[], lone: Lone): string[] {
  const done = (r: CheckRun) => r.status === "completed" && ["success", "neutral", "skipped"].includes(r.conclusion ?? "");
  const undecided = skips.map((b) => b.name).filter((n) => {
    const runs = own.filter((r) => gatedName(n, r.name));
    return runs.length === 0 || !runs.every(done);
  });
  return [...new Set([...undecided, ...waiting.map((r) => r.name), ...unprovenSkips(own, lone).map((r) => r.name), ...absent])];
}

/** Of the checks `needs`, those a head with these `runs` skipped, or, its CI `green`, never ran. */
export function notRun(runs: CheckRun[], needs: string[], green: boolean): string[] {
  return needs.filter((n) => {
    const its = runs.filter((r) => gatedName(n, r.name));
    return its.some((r) => r.conclusion === "skipped") || (green && its.length === 0);
  });
}

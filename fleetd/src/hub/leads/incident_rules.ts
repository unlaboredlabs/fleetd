// An urgent incident's stalled step, with no store behind it, so fleetd cloud brings it back to its lead as a hub does.
// On 2026-12-12 a disk incident waited 68 of its first 92 minutes between an investigation's result and the next
// assignment, and nobody carried the original report through recovery. The lead judges an order an incident
// (`Brief.incident`: the report and the retry that proves recovery) and stays its one owner; this rule says which of
// its steps has sat for INCIDENT_STALL_MS with nothing moving it, or at once when the lead said the same failure came
// back. Each store gathers the facts and wakes its lead once per `key` (incident.ts for a hub). No timers here: the
// caller passes the time.

/** An incident step with no progress for this long goes back to its lead. */
export const INCIDENT_STALL_MS = 5 * 60_000;

/**
 * What waits: `unstarted` an agent queued and not started, `owner_failed` its last agent failed with nothing running,
 * `handback` a PR handed back to its writer (conflict, red CI) with nothing running, `unverified` a PR merged (and, where
 * the store knows, rolled out) but no retry has proved recovery, `idle` nothing of it runs at all.
 */
export type IncidentStep = "unstarted" | "owner_failed" | "handback" | "unverified" | "idle";

/** An open incident order as the rule reads it. Times in ms; absent when it never happened. */
export type IncidentMotion = {
  workstreamId: string;
  /** When the order last moved: it opened, its brief changed, a task of it started or ended, a PR of it moved. */
  lastMovedMs: number;
  /** When its lead last said the same failure was reported again. */
  recurredAtMs?: number;
  /** Something of it is moving: a running agent, a done one's wait_ci or Monitor, a PR queued, reviewed or in CI. */
  running: boolean;
  /** It waits on a person by its own say: an open request to the person or an approval card. Never a stall. */
  waiting: boolean;
  /** Its oldest agent queued and not started, since then. */
  queuedSinceMs?: number;
  /** Its latest agent failed (or was cancelled by fleetd), when. */
  failedAtMs?: number;
  /** A PR of it handed back to its writer (needs a rebase, red CI), since then. */
  handedBackAtMs?: number;
  /** A PR of it merged, when (cloud: merged but not rolled out counts too). */
  mergedAtMs?: number;
};

export type IncidentStall = {
  workstreamId: string;
  step: IncidentStep;
  /** Since when the step has waited. */
  sinceMs: number;
  /** Whether the lead's recurrence brought it back before INCIDENT_STALL_MS. */
  recurred: boolean;
  /** One wake per key: a store keeps the last it sent and never sends the same again. */
  key: string;
  line: string;
};

/** "12:34:56 UTC". */
const clock = (ms: number) => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

const WHAT: Record<IncidentStep, string> = {
  unstarted: "an agent of it is queued and has not started",
  owner_failed: "its last agent failed and nothing else of it runs",
  handback: "a PR of it was handed back to its writer and nothing of it runs",
  unverified: "its fix merged but no retry has shown the reported action succeeding",
  idle: "nothing of it runs or waits",
};

const ACT: Record<IncidentStep, string> = {
  unstarted: "say why it waits or start it where it can run",
  owner_failed: "restart its work or close it with the blocker",
  handback: "get its writer back on it",
  unverified: "have its retry run and close it with what succeeded, or with the blocker",
  idle: "start its next step, diagnosis and fix in parallel when independent, or close it with the blocker",
};

/** The step that waits now, and since when; none while it moves or waits on a person. */
function current(m: IncidentMotion): { step: IncidentStep; sinceMs: number } | undefined {
  if (m.waiting) return undefined;
  // Unstarted work is a stall even while the rest of the order moves.
  if (m.queuedSinceMs !== undefined) return { step: "unstarted", sinceMs: m.queuedSinceMs };
  if (m.running) return undefined;
  const since = (at: number | undefined) => Math.max(at ?? 0, m.lastMovedMs);
  if (m.handedBackAtMs !== undefined) return { step: "handback", sinceMs: since(m.handedBackAtMs) };
  if (m.failedAtMs !== undefined && m.failedAtMs >= (m.mergedAtMs ?? 0)) return { step: "owner_failed", sinceMs: since(m.failedAtMs) };
  if (m.mergedAtMs !== undefined) return { step: "unverified", sinceMs: since(m.mergedAtMs) };
  return { step: "idle", sinceMs: m.lastMovedMs };
}

/**
 * The incident's stalled step: one waiting INCIDENT_STALL_MS or more, or any once the lead said the failure recurred
 * after it began. None while something moves it or it waits on a person.
 */
export function incidentStall(m: IncidentMotion, nowMs: number): IncidentStall | undefined {
  const c = current(m);
  if (!c) return undefined;
  const recurred = m.recurredAtMs !== undefined && m.recurredAtMs >= c.sinceMs;
  if (!recurred && nowMs - c.sinceMs < INCIDENT_STALL_MS) return undefined;
  const why = recurred ? `the same failure was reported again at ${clock(m.recurredAtMs!)}` : `no progress since ${clock(c.sinceMs)}`;
  return {
    workstreamId: m.workstreamId,
    step: c.step,
    sinceMs: c.sinceMs,
    recurred,
    // A recurrence on the same step is news of its own; the same stall seen again is not.
    key: `${m.workstreamId}:${c.step}:${c.sinceMs}${recurred ? `:r${m.recurredAtMs}` : ""}`,
    line: `${m.workstreamId} urgent incident stalled (${c.step}): ${WHAT[c.step]}, ${why}. You own it until its retry succeeds: ${ACT[c.step]}.`,
  };
}

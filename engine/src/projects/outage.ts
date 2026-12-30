import type { HubEvent } from "fleetd/contracts";
import { capacityText, managedFailure } from "fleetd/hub/tasks/recovery";
import { creditsGone, limitOfEvent } from "fleetd/hub/usage/classify";
import type { Tx } from "../area.ts";

const GRACE_MS = 10 * 60_000;

/** A provider that could serve the next request. A spent allowance or credit still switches immediately. */
export function outage(event: HubEvent): boolean {
  if (creditsGone(event)) return false;
  const limit = limitOfEvent(event);
  if (limit) return limit.class === "pool_exhausted" && !limit.resumeAt && !limit.stop;
  if (event.type !== "thread.failed") return false;
  const { error, reason, endCause } = (event.data ?? {}) as { error?: { class?: string; message?: string }; reason?: string; endCause?: string };
  if (reason === "stalled" || (endCause && endCause !== "failed")) return false;
  const message = error?.message ?? "";
  return error?.class === "overloaded" ? !managedFailure(message) : capacityText(error?.class ?? "", message);
}

/** Consecutive outage failures, newest first. A tool request proves the model answered,
 * even when a person takes a long time to approve it. A run starting alone proves nothing. */
export async function* outageFailures(tx: Tx, event: HubEvent) {
  if (!event.machineId || !event.threadId) return;
  let through = event.seq;
  for (;;) {
    const rows = await tx<{ seq: string; created_ms: string; data: HubEvent }[]>`
      select seq, created_ms, data from events where machine_id = ${event.machineId} and thread_id = ${event.threadId}
        and seq <= ${through} and type in ('thread.usage_limited', 'thread.failed', 'thread.completed', 'thread.interrupted', 'thread.waiting')
      order by seq desc limit 16`;
    for (const row of rows) {
      if (!outage(row.data)) return;
      yield row;
      through = Number(row.seq) - 1;
    }
    if (rows.length < 16) return;
  }
}

/**
 * The same outage can come back as a pool refusal on one try and an overload on the next.
 * Use the log up to this failure so delayed followers and restarts make the same switch decision.
 */
export async function outageWait(tx: Tx, event: HubEvent): Promise<number | undefined> {
  if (!outage(event)) return;
  let latest: number | undefined;
  let age = 0;
  let count = 0;
  for await (const row of outageFailures(tx, event)) {
    latest ??= Number(row.created_ms);
    age = latest - Number(row.created_ms);
    if (age >= GRACE_MS) return;
    count++;
  }
  // About 10s, 25s, 1m, 2½m, then a final try just after ten minutes. Spread even that last try.
  const delay = [10_000, 25_000, 60_000, 150_000][Math.max(0, count - 1)];
  const remaining = GRACE_MS - age;
  if (!delay || delay >= remaining) return remaining + Math.floor(Math.random() * 5_000);
  return Math.round(delay * (0.9 + Math.random() * 0.2));
}

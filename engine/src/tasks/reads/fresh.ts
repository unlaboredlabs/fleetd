// What the reads share (the hub's api/refusals.ts and the freshness rule of its executor/tools.ts): the limits of
// an answer, a machine no one knows, and whether what is kept of a machine's sessions is fresh.
//
// The hub calls a machine's cache fresh while its node is online and its executor's slot is live, both in its one
// process. Here both are rows: the machine's `status`, which the link area writes, and its live link
// (`liveSince`, src/tasks/executor/store.ts), which the instance holding its socket writes.
import type { Machine, MachineId } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../../area.ts";
import { machine } from "../../link/rows.ts";
import { unknownMachine } from "../../projects/discover.ts";
import { liveSince } from "../executor/store.ts";

export const LIMITS = {
  PROJECTS: 50,
  APP_PROJECTS: 1000,
  ATTENTION: 10,
  OUTCOME_THREADS: 20,
  /** Threads read to fill OUTCOME_THREADS. */
  OUTCOME_THREAD_SCAN: 200,
  TRAINS: 10,
  OUTCOME_WORKSTREAMS: 20,
} as const;

/** The machine, whether what is kept of it is stale, and as of when. */
export async function freshness(tx: Tx, clock: Clock, machineId: MachineId): Promise<{ machine: Machine; stale: boolean; asOf: string }> {
  const m = await machine(tx, machineId);
  if (!m) throw unknownMachine(machineId);
  const live = m.status === "online" && (await liveSince(tx, machineId)) !== undefined;
  return { machine: m, stale: !live, asOf: live ? isoMs(clock.now()) : m.lastSeenAt };
}

export const markStale = <T extends object>(thread: T, stale: boolean, asOf: string): T => (stale ? { ...thread, stale: true, asOf } : thread);

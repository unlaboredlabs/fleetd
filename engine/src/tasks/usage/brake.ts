// The soft brake: new agents wait while a usage window of the machine's login is 90% used, until it is below 85%
// or past its reset (the hub's `brake` and `brakeText`, imported). The hub keeps whether a machine is braked in its
// link server's memory (`pausedBy`); here it is machine_links.paused, which the link's heartbeat writes with the
// disk guard's (src/link/rows.ts `heartbeat`, the guard's line first, as the hub's observeLoad), so this holds nothing.
import { brake, brakeText } from "fleetd/hub/usage/state";
import type { Clock } from "fleetd/shared/clock";
import type { NodeLoad } from "fleetd/shared/node_link";

/**
 * Why new agents wait on the machine by its heartbeat's usage windows, or undefined. `braked`: the brake held at the
 * last heartbeat; `nodeAt`: the heartbeat's time on the node's clock, which ages a reading with no reset; `name`:
 * the machine's name as the sentence says it.
 */
export function brakeFor(clock: Clock, load: NodeLoad, at: { braked: boolean; nodeAt?: string; name: string }): string | undefined {
  const now = clock.now();
  const parsed = at.nodeAt === undefined ? Number.NaN : Date.parse(at.nodeAt);
  const b = brake((load.limits ?? []).filter(limit => limit.account === undefined || limit.account === "hub"), at.braked, now, Number.isNaN(parsed) ? now : parsed);
  return b === undefined ? undefined : brakeText(b, at.name);
}

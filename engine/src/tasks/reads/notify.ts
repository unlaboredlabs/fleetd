// fleetd_status's `notify` (the hub's attention/index.ts `notifyPolicy`): the coalesce window and the quiet windows
// from now, as absolute times. The rules are the hub's (hub/attention/quiet, imported); what is here is where they
// read from: the team's active global decisions on `policy.quiet_hours` and `policy.tz`.
//
// The hub falls back to its machine's own time zone where `policy.tz` names none: its machine stands in for where
// its people are. The service has no such zone (no person's zone is kept yet), and any one it chose would be night
// somewhere and the working day elsewhere. So until the team's `policy.tz` names a zone there are no quiet windows,
// as with no `notify` at all: the apps hold nothing back.
import type { NotifyPolicy } from "fleetd/contracts";
import { COALESCE_MS, POLICY_TZ_KEY, QUIET_HOURS_KEY, quietHours, quietWindows, zone } from "fleetd/hub/attention/quiet";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../../area.ts";

/** The trimmed value of the team's active global decision on each key. */
export async function globalValues(tx: Tx, keys: string[]): Promise<Map<string, string>> {
  const rows = await tx<{ key: string; value: string | null }[]>`
    select distinct on (key) key, data ->> 'value' as value from decisions
    where state = 'active' and scope_kind = 'global' and key = any (string_to_array(${keys.join(",")}, ','))
    order by key, n desc`;
  return new Map(rows.flatMap((row) => (row.value === null ? [] : [[row.key, row.value.trim()]])));
}

export async function notifyPolicy(tx: Tx, clock: Clock): Promise<NotifyPolicy> {
  const values = await globalValues(tx, [QUIET_HOURS_KEY, POLICY_TZ_KEY]);
  const named = values.get(POLICY_TZ_KEY);
  const tz = named !== undefined ? zone(named) : undefined;
  const quiet = tz !== undefined ? quietWindows(clock.now(), tz, quietHours(values.get(QUIET_HOURS_KEY))) : [];
  return { coalesceSec: COALESCE_MS / 1000, quiet: quiet.map((w) => ({ from: isoMs(w.fromMs), to: isoMs(w.toMs) })) };
}

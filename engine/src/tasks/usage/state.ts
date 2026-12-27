// The usage layer's state as a row. The hub keeps one UsageState in memory for its life, folded from the event log
// at start and then from each event as it is appended, behind an op lock that runs its follower, ticks and resumes
// one at a time. Here the same UsageState (the hub's own, imported) is the team's `usage_state` row: an op locks the
// row (the op lock), loads the state, folds in the events after its cursor (./follow.ts) and writes it back in the
// same transaction. A read with no lock (`held`) sees the state as of the last op.
import type { MachineUsage, ParkedThread } from "fleetd/hub/usage/state";
import { UsageState } from "fleetd/hub/usage/state";
import { companyConnection } from "fleetd/shared/connections";
import type { Tx } from "../../area.ts";

type Login = Omit<MachineUsage, "streaks" | "started" | "resumedBy" | "exhausted"> & {
  exhausted?: Parameters<MachineUsage["exhausted"]["set"]>[];
  streaks: [string, number][];
  started: [string, number][];
  resumedBy: [string, number][];
};

/** UsageState as JSON: its parked threads in first-parked order (which breaks ties in resume order), and each login's. */
export type Snapshot = { parked: ParkedThread[]; logins: [string, Login][] };

export function snapshot(state: UsageState): Snapshot {
  return {
    parked: state.allParked(),
    logins: [...state.machines].map(([login, m]) => [
      login,
      { ...m, exhausted: [...m.exhausted], streaks: [...m.streaks], started: [...m.started], resumedBy: [...m.resumedBy] },
    ]),
  };
}

/**
 * The state a snapshot was taken of. UsageState has no way in for its parked list but `apply`, which would change
 * the logins as well, so the list is set on the field the hub keeps it in (`parkedList`, keyed `<machine>/<thread>`);
 * test/tasks/usage.test.ts holds the round trip, so a hub that renames it fails there.
 * `names`: the added endpoints' names by id, for what a pause on one says.
 */
export function restore(s: Snapshot, names: Record<string, string> | null = {}): UsageState {
  const state = new UsageState((key) => {
    const id = companyConnection(key.replace(/:local$/u, ""));
    return id === undefined ? undefined : (names?.[id] ?? "a removed endpoint");
  });
  (state as unknown as { parkedList: [string, ParkedThread][] }).parkedList = s.parked.map((p) => [`${p.thread.machineId}/${p.thread.threadId}`, p]);
  for (const [login, m] of s.logins) {
    state.machines.set(login, { ...m, exhausted: new Map(m.exhausted), streaks: new Map(m.streaks), started: new Map(m.started), resumedBy: new Map(m.resumedBy) });
  }
  return state;
}

/** The team's added endpoints, by id. */
const names = (tx: Tx) => tx`(select jsonb_object_agg(id, name) from ai_connections) as names`;
type Row = { state: Snapshot; names: Record<string, string> | null };

/** `fresh`: the row was made just now, and the team's events are still to be replayed into it. */
export type Held = { state: UsageState; cursor: number; fresh: boolean };

/**
 * The team's state, its row locked until the transaction ends: the hub's op lock. The team's events counter is
 * locked first, as an op appends events after it: every op then takes the two in one order, the executor's too,
 * whose transaction holds the counter from its thread.usage_limited before `limitHit` comes here.
 */
export async function lock(tx: Tx): Promise<Held> {
  await tx`insert into counters (name, value) values ('events', 0) on conflict (team_id, name) do update set value = counters.value`;
  const made = await tx`insert into usage_state default values on conflict (team_id) do nothing returning cursor`;
  const [row] = await tx<(Row & { cursor: string })[]>`select cursor, state, ${names(tx)} from usage_state for update`;
  return { state: restore(row?.state ?? { parked: [], logins: [] }, row?.names), cursor: Number(row?.cursor ?? 0), fresh: made.length > 0 };
}

/** The team's state as the last op left it, without waiting for one under way. */
export async function read(tx: Tx): Promise<UsageState> {
  const [row] = await tx<Row[]>`select state, ${names(tx)} from usage_state`;
  return restore(row?.state ?? { parked: [], logins: [] }, row?.names);
}

export async function save(tx: Tx, held: Held): Promise<void> {
  const s = held.state;
  const open = s.allParked().length > 0 || s.logins().some((login) => s.machines.get(login)?.breaker !== undefined);
  await tx`update usage_state set cursor = ${held.cursor}, state = ${snapshot(s)}::jsonb, open = ${open}`;
}

// Which teams are awake: a team is awake for AWAKE_MS after anything of its was live, and idle after that. What keeps
// it awake:
// - a socket of a person's or of a machine of the team's, on any instance: each instance's beat keeps awake the teams
//   it holds such a socket for (one the service holds to itself isn't one);
// - a computer of the team's running, where the service runs any (src/plugs/frame.ts `teamsRunning`): it makes the
//   team awake by itself, read beside team_awake at every look, never through the hour alone;
// - whatever else calls `keepAwake`. Queued jobs wake no team: fleetd's own housekeeping (its events' followers)
//   queues them for idle teams all the time.
// An idle team's timers wait (src/jobs.ts `WAIT_WHILE_IDLE`) and the push loop's backstop passes it by
// (src/automations/push.ts `behind`): the database's work for idle teams doesn't grow with their number. The first
// of the events above wakes it, its timers due at once.
//
// Each instance reads the awake teams in one statement at its beat; a team kept awake here counts as awake from then.
// A keep is written at most once per KEEP_MS per team and instance, and the database's own `fleetd_awake()` writes
// only once less than half of AWAKE_MS is left.
// Not through ./area.ts: the jobs loop (./jobs.ts), which ./area.ts re-exports, reads this module.
import type { Service } from "./area.ts";
import { failure } from "./log.ts";
import { teamsRunning } from "./plugs/frame.ts";

/** How long a team stays awake after anything of its was live: as in fleetd_awake(). */
export const AWAKE_MS = 60 * 60_000;
/**
 * How often one instance writes that a team it has something live of is still awake: well inside the half hour from
 * which fleetd_awake() writes, so a keep that lands late (a slow database, a beat that failed once) still finds the
 * team awake.
 */
const KEEP_MS = AWAKE_MS / 3;
/** When this host has no live sockets and no team was awake, poll team_awake at most this often. */
const IDLE_AWAKE_MS = 30_000;

type State = {
  /** The teams awake at the last look; undefined before the first, when every team counts as awake. */
  awake: Set<string> | undefined;
  /** When this instance last kept each team awake. */
  kept: Map<string, number>;
  /** When this instance last read the awake teams. */
  lastReadMs: number;
};
const states = new WeakMap<Service, State>();
function state(service: Service): State {
  let held = states.get(service);
  if (!held) states.set(service, (held = { awake: undefined, kept: new Map(), lastReadMs: Number.NEGATIVE_INFINITY }));
  return held;
}

/** Whether the team is awake, as this instance last read it (or kept it). Before its first look, every team is. */
export function isAwake(service: Service, team: string): boolean {
  return state(service).awake?.has(team) ?? true;
}

/** The team is awake for AWAKE_MS more: at most once per KEEP_MS on this instance. Never throws. */
export async function keepAwake(service: Service, team: string): Promise<void> {
  const held = state(service);
  const now = service.clock.now();
  if (now - (held.kept.get(team) ?? Number.NEGATIVE_INFINITY) < KEEP_MS) return;
  held.kept.set(team, now);
  held.awake?.add(team);
  await service.db.transaction(team, (tx) => tx`select fleetd_awake()`).catch((error) => {
    held.kept.delete(team);
    console.warn(`awake: a team wasn't kept awake: ${failure(error)}`);
  });
}

/**
 * At the instance's beat: the teams it holds a live socket for are kept awake, then the awake teams are read again, in
 * one statement for every team.
 */
export async function awakeBeat(service: Service, live: Iterable<string>): Promise<void> {
  const held = state(service);
  const liveArr = [...live];
  const now = service.clock.now();
  if (liveArr.length === 0 && service.timers && held.awake !== undefined && held.awake.size === 0 && now - held.lastReadMs < IDLE_AWAKE_MS) return;
  await Promise.all(liveArr.map((team) => keepAwake(service, team)));
  // A team with a computer running is awake whatever its hour (src/plugs/frame.ts `teamsRunning`): what looks
  // after a running one is never skipped.
  const { sql } = service.db;
  const rows = await sql<{ team_id: string }[]>`select team_id from team_awake where until > now() union ${teamsRunning(sql)}`;
  held.awake = new Set(rows.map((r) => r.team_id));
  held.lastReadMs = now;
  // A team gone or idle for long is forgotten here too.
  for (const [team, at] of held.kept) if (now - at >= AWAKE_MS) held.kept.delete(team);
}

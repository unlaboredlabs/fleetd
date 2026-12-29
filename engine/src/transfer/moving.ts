// A workspace a move is loading into is closed until its last rows land (./import.ts loads them in batches, each its
// own transaction, so a stop goes on from where it was). A row in transfer_moving while it lasts; each instance keeps
// the list in memory, because the frame asks it before every request (`Area.admit`, which must not wait on a query),
// and refreshes it across instances: at once on the instance that changes it, over the peer path on
// every other live one, and at every beat in case a peer missed it. One query a beat for every team, never one a team.
//
// Closed means no request but the move's own (`/transfer/…`: the run's progress, a move again; `/files/…`: a piece sent to
// the address its store gave out for it, which a bucket answers without asking here), no socket (an app or a
// machine redials with its backoff and gets in once the move ends), and no job but the import's: the team's others
// wait, and run on it whole. The followers of its events start past the file's (./import.ts), so none of them acts on
// what the hub already did.
import { type Ask, perInstance, type Refusal, type Service, type Tx } from "../area.ts";
import { DEAD_SECONDS } from "../liveness.ts";
import { IMPORT_JOB } from "./runs.ts";

export const MOVING: Refusal = {
  status: 429,
  code: "failed",
  message: "This workspace is being moved in from a self-hosted workspace.",
  fix: "It opens once the move ends; the self-hosted workspace's app shows how far it is.",
  retryAfterSeconds: 30,
};
export const STOPPED: Refusal = {
  status: 403,
  code: "forbidden",
  message: "Moving a self-hosted workspace into this one stopped before its end, or was undone, so it stays closed.",
  fix: "Move it again from the self-hosted workspace's app: the move goes on into this workspace.",
};

const RELOAD_BACKSTOP_MS = 60_000;

type State = "moving" | "stopped";
const state = perInstance(() => ({
  teams: new Map<string, State>(),
  changed: 0,
  loaded: undefined as Promise<void> | undefined,
  lastLoadedMs: Number.NEGATIVE_INFINITY,
}));

const refusalOf = (s: State) => (s === "moving" ? MOVING : STOPPED);

/** Reads the list, and closes what a closed team still has open here (one that opened while the list was read). */
export async function reload(service: Service, backstop = false): Promise<void> {
  const st = state(service);
  const now = service.clock.now();
  if (backstop && service.timers && st.teams.size === 0 && now - st.lastLoadedMs < RELOAD_BACKSTOP_MS) return;
  const before = st.changed;
  const rows = await service.db.sql<{ team_id: string; stopped: boolean }[]>`select team_id, stopped from transfer_moving`;
  // A change told meanwhile is newer than this read: the next beat reads it from the table.
  if (st.changed === before) st.teams = new Map(rows.map((r) => [r.team_id, r.stopped ? "stopped" : "moving"]));
  st.lastLoadedMs = now;
  for (const [team, s] of st.teams) service.hangUp(team, refusalOf(s));
}

/** `Area.admit`: a closed team gets only the move's own requests, and of its jobs only the import's. */
export function admit(service: Service, team: string, ask: Ask): Refusal | undefined {
  const st = state(service);
  st.loaded ??= reload(service).catch((error) => {
    st.loaded = undefined;
    console.error(`transfer: the moving list: ${error instanceof Error ? error.message : String(error)}`);
  });
  const s = st.teams.get(team);
  if (s === undefined) return undefined;
  if (ask.kind === "job") return ask.jobKind === IMPORT_JOB ? undefined : refusalOf(s);
  return !ask.socket && (ask.path.startsWith("/transfer/") || ask.path.startsWith("/files/")) ? undefined : refusalOf(s);
}

/** What one instance tells the others: the team is moving in, stopped, or open (`undefined`). */
export type Moving = { team: string; state?: State };

export function apply(service: Service, { team, state: s }: Moving): void {
  const st = state(service);
  st.changed++;
  if (s === undefined) st.teams.delete(team);
  else {
    st.teams.set(team, s);
    service.hangUp(team, refusalOf(s));
  }
}

/** Tells every live instance, this one first; one that doesn't answer reads the list at its next beat. */
export async function tell(service: Service, moving: Moving): Promise<void> {
  apply(service, moving);
  const others = await service.db.sql<{ address: string }[]>`
    select address from instances where instance_id <> ${service.instance.id} and seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
  await Promise.all(others.map(({ address }) => service.peer(address, "/transfer/moving", moving)));
}

/** The peer path's handler. */
export async function movingPeer(request: Request, service: Service): Promise<Response> {
  const body = (await request.json()) as { team?: unknown; state?: unknown };
  if (typeof body.team === "string") apply(service, { team: body.team, ...(body.state === "moving" || body.state === "stopped" ? { state: body.state } : {}) });
  return new Response(null, { status: 204 });
}

/** In the team's transaction: the team is closed for a move from now on (again, after a stop). */
export async function close(tx: Tx, team: string): Promise<void> {
  await tx`insert into transfer_moving (team_id) values (${team}) on conflict (team_id) do update set stopped = false`;
}

/** In the team's transaction: the move stopped; the team stays closed, waiting for a move again. */
export async function stop(tx: Tx, team: string): Promise<boolean> {
  return (await tx`update transfer_moving set stopped = true where team_id = ${team} returning 1`).length === 1;
}

/** In the team's transaction: the move landed; the team opens once it commits. */
export async function open(tx: Tx, team: string): Promise<void> {
  await tx`delete from transfer_moving where team_id = ${team}`;
}

/** Whether a move loaded part of itself into the team and stopped, or is loading now: its rows are a move's alone. */
export async function isMovedInto(tx: Tx, team: string): Promise<boolean> {
  return (await tx`select 1 from transfer_moving where team_id = ${team}`).length === 1;
}

/** Tells the instances, saying a failure to tell rather than throwing: the beat reads the table within seconds. */
export function told(service: Service, moving: Moving): Promise<void> {
  return tell(service, moving).catch((error: unknown) => console.error(`transfer: the other instances hear of a move at their beat: ${error instanceof Error ? error.message : String(error)}`));
}

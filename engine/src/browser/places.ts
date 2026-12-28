// Where each session runs (the hub's hub/machine_roles/places.ts): `session_places`, one row per session the service
// placed, on its agent's machine or hosted on another; and every machine as placement sees it. The rules (`place`,
// `able`, `free`) are the hub's own, imported; what they read is the machines area's entry of each machine (its
// roles, cap, hosts and live sessions), its link's last load, and the people waiting on it (this area's table).
import type { HostedCaller } from "fleetd/hub/lead_calls/types";
import { PLACE_COLUMNS, type Place, type PlaceRow, placeOf, type Runner, START_MS } from "fleetd/hub/machine_roles/placement";
import { WAIT_MS } from "fleetd/hub/machine_roles/screen_rules";
import type { Clock } from "fleetd/shared/clock";
import type { Service, Tx } from "../area.ts";
import { bySystem, viewing } from "../viewer.ts";
import { machine, machineLink } from "../link/area.ts";
import { keepPruned, machineEntries } from "../machines/area.ts";
import { getOn } from "./store.ts";

const COLUMNS = PLACE_COLUMNS.replace("hosted", "hosted::int as hosted");

async function one(rows: Promise<PlaceRow[]>): Promise<Place | undefined> {
  const [row] = await rows;
  return row ? placeOf(row) : undefined;
}

export async function insertPlace(tx: Tx, p: Place, now: number, person?: string): Promise<void> {
  await tx`insert into session_places (place_id, runner_id, origin_machine, origin_thread, project_id, task_id, hosted, session_id, started_ms, person_id)
    values (${p.key}, ${p.runner}, ${p.origin.machineId}, ${p.originThread}, ${p.origin.projectId}, ${p.taskId ?? null}, ${p.hosted ? 1 : 0},
      ${p.sessionId ?? null}, ${now}, ${person ?? null})`;
  // The machines area prunes the places nobody needs, hourly: its chain starts with the team's first.
  await keepPruned(tx);
}

/** The open session an agent's session hosts on another machine, if any. */
export const openHosted = (tx: Tx, origin: string, thread: string, now: number) =>
  one(
    tx.unsafe<PlaceRow[]>(
      `select ${COLUMNS} from session_places p where origin_machine = $1 and origin_thread = $2 and hosted = 1 and sim = 0 and ended_ms is null
         and (session_id is not null or started_ms > $3)
         and not exists (select 1 from browser_sessions b where b.session_id = p.session_id and b.state != 'live')
       order by started_ms desc limit 1`,
      [origin, thread, now - START_MS],
    ),
  );

/** A hosted session by its key. */
export const hostedPlace = (tx: Tx, key: string) => one(tx.unsafe<PlaceRow[]>(`select ${COLUMNS} from session_places where place_id = $1 and hosted = 1`, [key]));

/** A hosted start that answered: its session, and the SHA-256 of its relay token. */
export async function setSession(tx: Tx, key: string, sessionId: string, relayHash?: string): Promise<void> {
  await tx`update session_places set session_id = ${sessionId}, relay_hash = coalesce(${relayHash ?? null}, relay_hash) where place_id = ${key}`;
}

/** The open hosted session whose relay token hashes to `relayHash`. */
export const placeByRelay = (tx: Tx, relayHash: string) =>
  one(
    tx.unsafe<PlaceRow[]>(
      `select ${COLUMNS} from session_places p where relay_hash = $1 and hosted = 1 and ended_ms is null and session_id is not null
         and not exists (select 1 from project_settings s where s.machine_id = p.origin_machine and s.project_id = p.project_id and s.own_machines_only and p.runner_id <> p.origin_machine)
         and not exists (select 1 from browser_sessions b where b.session_id = p.session_id and b.state != 'live')`,
      [relayHash],
    ),
  );

export async function endPlace(tx: Tx, key: string, now: number): Promise<void> {
  await tx`update session_places set ended_ms = ${now} where place_id = ${key} and ended_ms is null`;
}

export async function dropPlace(tx: Tx, key: string): Promise<void> {
  await tx`delete from session_places where place_id = ${key}`;
}

/**
 * The agent behind `thread` when it is a key the service gave `runner` for a session it hosts (the hub's `Callers`):
 * what the leads area's dispatch answers a runner's report in the name of (src/leads, `ports(service).hosts`).
 */
export async function hostedCaller(tx: Tx, runner: string, thread: string): Promise<HostedCaller | undefined> {
  if (!thread.startsWith("H")) return undefined;
  const p = await hostedPlace(tx, thread);
  if (!p || p.runner !== runner) return undefined;
  return { agent: p.taskId === undefined ? { kind: "lead" } : { kind: "task", taskId: p.taskId }, projectRef: p.origin, threadId: p.originThread };
}

/**
 * The agent a screen's report from `machine` naming `thread` is for, when the screen `sessionId` is that session's
 * own there: the screen's bot, its task's or else its lead's. A screen is its bot's, not one lead session's, so it
 * goes on being reported after the bot's lead starts a new session, as a next server reports it once it takes over.
 */
export async function screenCaller(tx: Tx, machine: string, thread: string, sessionId: unknown): Promise<HostedCaller | undefined> {
  if (typeof sessionId !== "string") return undefined;
  const s = await getOn(tx, sessionId);
  if (!s || s.threadId !== thread || s.projectRef.machineId !== machine) return undefined;
  return { agent: s.taskId === undefined ? { kind: "lead" } : { kind: "task", taskId: s.taskId }, projectRef: s.projectRef, threadId: thread };
}

/** People waiting for a slot on `runner` now: in line, not on their way (their slot is a place already). */
export async function heldOn(tx: Tx, runner: string, now: number): Promise<number> {
  const [row] = await tx<{ n: string }[]>`
    select count(*) as n from screen_waits where runner_id = ${runner} and since_ms > ${now - WAIT_MS} and stage = 'waiting'`;
  return Number(row?.n ?? 0);
}

/**
 * Every machine of the team as placement sees it: the machines area's entries (online, roles, what it hosts, its
 * slots), and the people waiting on it, which are this area's. An entry lists no hosts both when its node reported
 * none and when none is ready; the hub's placement tells them apart (a node that reported nothing hosts a browser as
 * it always did), so the link's last load says which.
 */
export async function runners(tx: Tx, clock: Clock): Promise<Runner[]> {
  const now = clock.now();
  const out: Runner[] = [];
  for (const e of await machineEntries(tx, clock)) {
    const reported = (await machineLink(tx, e.machineId))?.load?.hosts !== undefined;
    out.push({
      machineId: e.machineId,
      name: e.name,
      online: e.online,
      sessions: e.roles.includes("sessions"),
      hosts: reported ? (e.hosts as Runner["hosts"]) : undefined,
      hostsOthers: e.hostsOthers,
      othersNote: e.hostsOthersNote,
      live: e.sessionsLive,
      max: e.maxSessions,
      held: await heldOn(tx, e.machineId, now),
    });
  }
  return out;
}

/** `runners` for whoever opens a screen, in a transaction of its own: a computer has room for so many, whichever bots' they are. */
export const slots = (service: Service, team: string): Promise<Runner[]> =>
  viewing(bySystem("a computer's room for screens is every bot's on it"), () => service.db.transaction(team, (tx) => runners(tx, service.clock)));

/** Whether `m` is the agents' Mac, by what its node last said at its hello. */
export const isAgentsMac = async (tx: Tx, m: string): Promise<boolean> => (await machine(tx, m))?.agentsMac === true;

// A team's installation of fleetd's app on GitCafe or Origin as `host_installations` keeps it, one per host, and the
// row of no team that says whose an installation is (`host_install_teams`), for the hosts' webhooks.
import type { AppHost } from "fleetd/hub/host_apps/rules";
import { addJob, type Service, type Tx } from "../area.ts";

export type Bound = {
  host: AppHost;
  installationId: string;
  appId: string;
  account: string;
  actorId?: string;
  boundBy: string;
  boundMs: number;
  state: "connected" | "disconnecting";
  /** Why the host holds it (paused, suspended), in the host's words. */
  held?: string;
  missing?: string[];
  test?: { atMs: number; ok: boolean; said: string };
  disconnectMs?: number;
  stillInstalled?: boolean;
  /** How often fleetd's own read of the host kept what it said of the installation (./disconnect.ts `changed`): what an instance remembers of it is of one count. */
  changes: number;
};

type Row = {
  host: string;
  installation_id: string;
  app_id: string;
  account: string;
  actor_id: string | null;
  bound_by: string;
  bound_ms: string;
  state: string;
  held: string | null;
  missing: string[] | null;
  test_ms: string | null;
  test_ok: boolean | null;
  test_said: string | null;
  disconnect_ms: string | null;
  still_installed: boolean | null;
  changes: string;
};

const boundOf = (r: Row): Bound => ({
  host: r.host as AppHost,
  installationId: r.installation_id,
  appId: r.app_id,
  account: r.account,
  boundBy: r.bound_by,
  boundMs: Number(r.bound_ms),
  state: r.state === "disconnecting" ? "disconnecting" : "connected",
  changes: Number(r.changes),
  ...(r.actor_id !== null ? { actorId: r.actor_id } : {}),
  ...(r.held !== null ? { held: r.held } : {}),
  ...(r.missing !== null ? { missing: r.missing } : {}),
  ...(r.test_ms !== null ? { test: { atMs: Number(r.test_ms), ok: r.test_ok === true, said: r.test_said ?? "" } } : {}),
  ...(r.disconnect_ms !== null ? { disconnectMs: Number(r.disconnect_ms) } : {}),
  ...(r.still_installed !== null ? { stillInstalled: r.still_installed } : {}),
});

/** The team's installation on `host`, connected or on its way out. */
export async function bound(tx: Tx, host: AppHost): Promise<Bound | undefined> {
  const [row] = await tx<Row[]>`select host, installation_id, app_id, account, actor_id, bound_by, bound_ms, state, held, missing, test_ms, test_ok, test_said, disconnect_ms, still_installed, changes
    from host_installations where host = ${host}`;
  return row && boundOf(row);
}

/** The team's installation on `host` when fleetd may use it now: connected, and not held by the host. */
export async function usable(tx: Tx, host: AppHost): Promise<Bound | undefined> {
  const b = await bound(tx, host);
  return b && b.state === "connected" && b.held === undefined ? b : undefined;
}

/** The team that bound an installation, for a webhook, which names no team: read with no team set, ids only. */
export async function teamOf(service: Service, host: AppHost, installationId: string): Promise<string | undefined> {
  const [row] = await service.db.sql<{ team_id: string }[]>`select team_id from host_install_teams where host = ${host} and installation_id = ${installationId}`;
  return row?.team_id;
}

/** Takes the binding away, with its row of no team: in the team's own transaction. */
export async function unbind(tx: Tx, host: AppHost, installationId: string): Promise<void> {
  await tx`delete from host_installations where host = ${host} and installation_id = ${installationId}`;
  await tx`delete from host_install_teams where host = ${host} and installation_id = ${installationId} and team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid`;
}

/** Asks the host what the team's installation is now (./disconnect.ts `refresh`). */
export const REFRESH_JOB = "hosts.refresh";
/** The team's minute: its orders' tokens renewed, its disconnects carried on, its cut tokens ended (./passes.ts). */
export const TICK_JOB = "hosts.tick";
export const TICK_SECONDS = 60;

/**
 * Has the host asked again about the team's installation on `host`, soon: one waiting is enough, it reads the host
 * when it runs. One that has begun is not: it may have read the host before what this ask is about, so another is
 * added, and runs after it (they share a key, ./passes.ts).
 */
export async function refreshSoon(tx: Tx, host: AppHost): Promise<void> {
  const waiting = await tx`select 1 from jobs where kind = ${REFRESH_JOB} and data->>'host' = ${host} and started_at is null and due_at <= now() + interval '5 seconds' limit 1`;
  if (waiting.length === 0) await addJob(tx, REFRESH_JOB, { host });
}

/** Whether the team has anything its minute goes on with: an order's token out, a disconnect begun, or a cut token the host may still take. */
export async function ticking(tx: Tx, nowMs: number): Promise<boolean> {
  const rows = await tx`select 1 as due where exists (select 1 from host_order_tokens)
    or exists (select 1 from host_order_read_tokens)
    or exists (select 1 from host_installations where state = 'disconnecting')
    or exists (select 1 from host_handed_tokens where cut_ms is not null and expires_ms > ${nowMs})`;
  return rows.length > 0;
}

/**
 * The team's tick is due while it has something to go on with: added when none is waiting. Called wherever an order's
 * token is recorded or a disconnect begins, and at the end of every pass.
 */
export async function ensureTick(tx: Tx, nowMs: number): Promise<void> {
  if (!(await ticking(tx, nowMs))) return;
  if ((await tx`select 1 from jobs where kind = ${TICK_JOB} limit 1`).length === 0) await addJob(tx, TICK_JOB, {}, TICK_SECONDS);
}

// Where a bot's lead runs: the same placement rule as agents — the workspace's own
// machines that take agents first (in deterministic order, by machine id), then fleetd's computers when the workspace
// has them — respecting the workspace's placement pick (`pickOf`).
//
// Sticky: once a lead runs on a machine (its bot's machine or `leads.thread_machine`), it stays there until that place
// is unreachable for 2 minutes (./failover.ts) or removed, never moving back.
import type { Machine, ProjectRef } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { CAP_GIT_HISTORY } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { machineLink } from "../link/area.ts";
import { machine } from "../link/rows.ts";
import { homeOnly, ownMachinesOnly } from "../machines/own.ts";
import { cantRunAgents, ownRunners } from "../machines/own_runners.ts";
import { computersAt, providedLimits, providedOn } from "../plugs.ts";
import { pickOf } from "../plugs/tasks.ts";
import { settingsPath } from "../settings_path.ts";
import { keepsHistory } from "./kept_history.ts";
import { connectModel, ownNoModel } from "./no_model.ts";
import { followsLead } from "./runs_on.ts";

async function computersReadyWith(tx: Tx, nowMs: number, provided: boolean): Promise<boolean> {
  if (!provided) return false;
  return (await providedLimits(tx, nowMs)).some((l) => l.max > 0);
}

export type PlaceOptions = {
  /** Machines to skip (e.g. the offline or removed machine a lead is moving off). */
  exclude?: readonly string[];
  /** Capabilities an own machine must advertise in its link hello (e.g. CAP_SESSION_RESTORE). */
  requireCaps?: readonly string[];
  /** Only consider the workspace's own machines, never fleetd's computers. */
  ownOnly?: boolean;
};

/**
 * The workspace's own machines that can run a lead right now, in deterministic order (machine_id ascending):
 * machines that take agents (`ownRunners`), online, linked, without a runner problem (`cantRunAgents`), not excluded,
 * and advertising any required capabilities.
 */
export async function eligibleOwnMachines(tx: Tx, opts: PlaceOptions = {}): Promise<string[]> {
  const excluded = new Set(opts.exclude ?? []);
  const caps = opts.requireCaps ?? [];
  const cant = await cantRunAgents(tx);
  const [own, rows, links] = await together(
    ownRunners(tx),
    tx<{ machine_id: string; status: Machine["status"] | null }[]>`
      select machine_id, data ->> 'status' as status from machines where machine_id <> ${RUNNER_ID}`,
    tx<{ machine_id: string; capabilities: string[] }[]>`
      select machine_id, capabilities from machine_links where machine_id <> ${RUNNER_ID} and connection_id is not null`,
  );
  const statusOf = new Map(rows.map((r) => [r.machine_id, r.status]));
  const capsOf = new Map(links.map((l) => [l.machine_id, l.capabilities]));
  return own.filter((m) => {
    if (excluded.has(m) || cant.has(m)) return false;
    if (statusOf.get(m) === "offline") return false;
    const held = capsOf.get(m);
    if (!held) return false;
    return caps.every((c) => held.includes(c));
  });
}

/**
 * Whether fleetd's computers can take a lead right now:
 * - Where the service provides them (`providedOn`): ready for this team (`computersReadyWith`), and `hosted` linked.
 * - Otherwise: `hosted` is linked for this team.
 */
async function hostedEligibleWith(tx: Tx, nowMs: number, opts: PlaceOptions, provided?: boolean): Promise<boolean> {
  if (opts.ownOnly || opts.exclude?.includes(RUNNER_ID)) return false;
  const isProvided = provided ?? (await providedOn(tx));
  if (isProvided && !(await computersReadyWith(tx, nowMs, true))) return false;
  return (await machineLink(tx, RUNNER_ID))?.linked === true;
}

/**
 * Every eligible place for a lead right now, in deterministic placement order:
 * - `hosted_only` (fleetd's computers only): `[hosted]` when eligible.
 * - `own_only` (Your machines only): eligible own machines in machine_id order.
 * - `own_first` (Your machines first, then fleetd's computers): eligible own machines first, then `hosted`.
 * - Where the service provides none: eligible own machines first, then `hosted` if linked for the team.
 */
export async function eligiblePlaces(tx: Tx, nowMs: number, opts: PlaceOptions = {}): Promise<string[]> {
  const provided = await providedOn(tx);
  if (!provided) {
    const own = await eligibleOwnMachines(tx, opts);
    const hosted = await hostedEligibleWith(tx, nowMs, opts, false);
    return hosted ? [...own, RUNNER_ID] : own;
  }
  const pick = await pickOf(tx);
  if (pick === "hosted_only") return (await hostedEligibleWith(tx, nowMs, opts, true)) ? [RUNNER_ID] : [];
  if (pick === "own_only") return await eligibleOwnMachines(tx, opts);
  const own = await eligibleOwnMachines(tx, opts);
  const hosted = await hostedEligibleWith(tx, nowMs, opts, true);
  return hosted ? [...own, RUNNER_ID] : own;
}

/** The next place for a lead under the workspace's placement rule; undefined when none is available. */
export async function placeLead(tx: Tx, nowMs: number, opts: PlaceOptions = {}): Promise<string | undefined> {
  return (await eligiblePlaces(tx, nowMs, opts))[0];
}

/**
 * `eligiblePlaces` for bot `r`: with a Git history kept for it, those that can put it back. When none can, the rest: the
 * lead's setup there says to update that computer and starts nothing (./folders.ts).
 */
export async function placesFor(tx: Tx, nowMs: number, r: ProjectRef, opts: PlaceOptions = {}): Promise<string[]> {
  const able = (await keepsHistory(tx, r)) ? await eligiblePlaces(tx, nowMs, { ...opts, requireCaps: [...(opts.requireCaps ?? []), CAP_GIT_HISTORY] }) : [];
  return able.length > 0 ? able : await eligiblePlaces(tx, nowMs, opts);
}

/** Whether any other place exists for a lead running on `on` (another own machine, or fleetd's computers when on). */
export async function hasFallbackPlace(tx: Tx, nowMs: number, on: string): Promise<boolean> {
  const [own, provided] = await together(ownRunners(tx), providedOn(tx));
  if (own.some((m) => m !== on)) return true;
  if (on !== RUNNER_ID && provided && (await pickOf(tx)) !== "own_only" && (await computersReadyWith(tx, nowMs, true))) return true;
  return false;
}

/**
 * Why a new agent of `r`, a bot with no computer of its own, starts nowhere yet though it would run where the lead does
 * (./runs_on.ts `worksIn`), and what starts it. Undefined for a lead on fleetd's computers, and, where the service has
 * those, while none of the team's can take the bot: the board's own words say what to do then.
 */
export async function nowhereYet(tx: Tx, nowMs: number, r: ProjectRef): Promise<string | undefined> {
  if (r.machineId !== RUNNER_ID) return undefined;
  const [lead] = await tx<{ on: string }[]>`select coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (lead?.on === RUNNER_ID || !(await followsLead(tx))) return undefined;
  const why = computersAt.filled() ? "its bot has no computer now" : "its bot's computer was removed";
  const runs = lead && (await machine(tx, lead.on));
  if (runs) return `${why}, and its repo isn't set up on ${runs.name} yet: restart the bot's lead to set it up there`;
  const [next] = await placesFor(tx, nowMs, r, { ownOnly: true });
  if (next !== undefined) return `${why}: send the bot a message, and once its lead runs on ${(await machine(tx, next))?.name ?? next} this agent starts there`;
  return computersAt.filled() ? undefined : `${why}, and no other that can run it is online: bring one online or add one in ${settingsPath()} › Machines, then send the bot a message`;
}

/** Whether machine `m` is explicitly ineligible to run a lead (offline, unlinked, agentsMac, screens-only, runner problem, or excluded by pick). */
async function explicitlyIneligible(tx: Tx, nowMs: number, m: string): Promise<boolean> {
  const cant = await cantRunAgents(tx);
  const [provided, [stored], link, own] = await together(
    providedOn(tx),
    tx<{ status: string | null; agents_mac: string | null }[]>`
      select data ->> 'status' as status, coalesce(data ->> 'agentsMac', 'false') as agents_mac from machines where machine_id = ${m}`,
    machineLink(tx, m),
    ownRunners(tx),
  );
  if (provided) {
    const pick = await pickOf(tx);
    if (pick === "hosted_only" && m !== RUNNER_ID) return true;
    if (pick === "own_only" && m === RUNNER_ID) return true;
  }
  if (m === RUNNER_ID) return link !== undefined && !link.linked;
  if (stored?.agents_mac === "true") return true;
  if (stored !== undefined && !own.includes(m)) return true;
  if (stored?.status === "offline") return true;
  if (cant.has(m)) return true;
  if (link !== undefined && !link.linked) return true;
  return false;
}

/** Plain refusal when no eligible machine is online to start a lead. */
export const noPlaceOffline = () =>
  new ToolError(
    "machine_offline",
    "No machine is online to run this bot's lead right now.",
    "Bring a machine online or check Settings › Machines; your message waits until one is ready.",
  );

/** Why no computer takes a new lead: none has a model to run it on, or none is online. */
const noPlace = async (tx: Tx, r: ProjectRef): Promise<ToolError> => ((await ownNoModel(tx, r)) ? connectModel() : noPlaceOffline());

export class HomeWait extends ToolError {}

export async function pinnedHome(tx: Tx, bot: ProjectRef): Promise<string | undefined> {
  if (!(await ownMachinesOnly(tx, bot))) return undefined;
  if (bot.machineId === RUNNER_ID) throw new HomeWait("invalid", homeOnly(bot));
  if (!(await eligibleOwnMachines(tx)).includes(bot.machineId)) {
    throw new HomeWait("machine_offline", `Waiting for ${bot.machineId} to be ready to run this bot's lead.`);
  }
  return bot.machineId;
}

/**
 * Picks where a brand-new lead (no existing `leads` row) starts:
 * - While `r.machineId` itself is eligible, keep it there so existing un-messaged bots and folders just added via
 *   `project_add` with `path` run in the folder that holds their files.
 * - Otherwise place via the workspace's placement rule (`placesFor[0]`).
 * - When none takes it, throws `machine_offline` (or "Connect a model to start") if the workspace has machines or `r.machineId` is ineligible; falls
 *   back to `r.machineId` only in minimal test setups with no links/machines recorded so their own offline/mock path runs.
 */
export async function pickForNewLead(tx: Tx, nowMs: number, r: ProjectRef): Promise<string> {
  const home = await pinnedHome(tx, r);
  if (home) return home;
  const places = await placesFor(tx, nowMs, r);
  if (r.machineId !== RUNNER_ID && places.includes(r.machineId)) return r.machineId;
  // A check's bot is there to test fleetd's computers: it starts on them whatever the workspace picked for its own
  // agents. Use only the durable marker, never the title. While they take none, never on a person's machine.
  if (r.machineId === RUNNER_ID && places[0] !== RUNNER_ID) {
    const [check] = await tx`select 1 from projects where machine_id = ${r.machineId} and project_id = ${r.projectId} and check_made_ms is not null`;
    if (check) {
      if (await hostedEligibleWith(tx, nowMs, {})) return RUNNER_ID;
      if (places.length > 0) throw noPlaceOffline();
    }
  }
  if (places.length > 0) return places[0]!;
  if (await explicitlyIneligible(tx, nowMs, r.machineId)) throw await noPlace(tx, r);
  // When `hosted` is linked and not excluded by `own_only` (e.g. its computers are held), hand off to `hosted` so the
  // person gets the specific reason rather than a generic "no machine is online".
  if (r.machineId === RUNNER_ID && (await machineLink(tx, RUNNER_ID))?.linked === true) return RUNNER_ID;
  const [anyMachine] = await tx`select 1 from machines limit 1`;
  const [anyLink] = await tx`select 1 from machine_links limit 1`;
  // A workspace with linked/known machines where none is eligible (and `r.machineId` isn't among them) has no place.
  if (anyMachine && anyLink) throw await noPlace(tx, r);
  return r.machineId;
}

/** How long a lead's machine must be offline before sticky restarts/fresh starts carry on elsewhere (matches failover). */
export const STICKY_OFFLINE_MS = 2 * 60_000;

/**
 * Where a fresh session or restart of an existing lead starts: sticky on its current machine (`threadOf(existing)`)
 * while that machine still exists and is either linked or offline for less than 2 minutes; if removed or offline for
 * >= 2 minutes, places via the placement rule (excluding the unreachable machine).
 */
export async function stickyTarget(tx: Tx, nowMs: number, existing: { projectRef: ProjectRef; runsOn?: string }): Promise<string> {
  const home = await pinnedHome(tx, existing.projectRef);
  if (home) return home;
  const current = existing.runsOn ?? existing.projectRef.machineId;
  if (current === RUNNER_ID) return RUNNER_ID;
  const [row] = await tx<{ status: string | null; last_seen: string | null }[]>`
    select data ->> 'status' as status, data ->> 'lastSeenAt' as last_seen from machines where machine_id = ${current}`;
  if (row) {
    const linked = (await machineLink(tx, current))?.linked === true;
    const seen = row.last_seen ? Date.parse(row.last_seen) : Number.NaN;
    const awayLong = !linked && row.status === "offline" && !Number.isNaN(seen) && nowMs - seen >= STICKY_OFFLINE_MS;
    if (!awayLong) return current;
    const [placed] = await placesFor(tx, nowMs, existing.projectRef, { exclude: [current] });
    if (placed !== undefined) return placed;
    throw noPlaceOffline();
  }
  const [anyMachine] = await tx`select 1 from machines limit 1`;
  // Minimal unit test with no machines rows: keep current.
  if (!anyMachine) return current;
  const [placed] = await placesFor(tx, nowMs, existing.projectRef, { exclude: [current] });
  if (placed !== undefined) return placed;
  throw noPlaceOffline();
}

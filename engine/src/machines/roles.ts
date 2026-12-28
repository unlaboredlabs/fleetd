// machine_roles and machine_roles_set (the hub's hub/machine_roles/tools.ts and places.ts, with its words): Settings ›
// Hub › Machines and `fleetd machine set <id> --roles`. A machine has no switch per kind of screen: it hosts every
// kind it can run, as its node reports.
//
// The hub reads a machine's link (online, what its node can do, its last load) from its link server's memory and
// changes a machine's roles in its one write lock. Here the link is the machine's row in machine_links, which any
// instance reads, and a change of roles first makes sure the machine's roles row exists and then holds it
// (SELECT ... FOR UPDATE) until it commits: two admins changing one machine on two instances apply one after the
// other, each on top of what the other wrote. Nothing is kept in memory.
//
// A Mac that lends iOS simulators (the agents' Mac, or a Mac that runs agents and lends them its own, `own_mac`) has
// how many run at once beside its roles (`maxSims`, Settings › Workspace › Machines › Screens): stored here, served in
// its entry's `sims` and carried in each `mac_call` to it (`simsOn`), which its node holds its pool to. Such a Mac may
// lend agents the real iPhone plugged into it too, once an admin turns its switch on (`phone`): its entry's `phone`
// says what the Mac last reported of it (./iphone.ts), and the Mac hears the switch with how many simulators it runs,
// as it links and whenever they change (`tellSims`), and in each `mac_call`.
import type { HostCheck, Machine, MachineRolesEntry, MachineRolesSetInput, MacTool } from "fleetd/contracts";
import { AGENTS_UNMEASURED, autoSessions as fitsAtOnce, type Roles, rolesList, START_MS, TURN_WAIT_MS } from "fleetd/hub/machine_roles/placement";
import { bestWorker, type Worker } from "fleetd/hub/projects/inspect";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_ANTIGRAVITY_LOGIN, CAP_REPOS, type NodeLoad } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { SIMS_DEFAULT, SIMS_MAX } from "fleetd/node/mac_tool/protocol";
import { CAP_AGENTS_MAC, CAP_MAC_TOOL, CAP_OWN_MAC, CAP_SESSION_HOST, CAP_SESSION_SEAL } from "fleetd/shared/screens_wire";
import { addJob, afterCommit, allows, allowsEverywhere, type Call, type Caller, failure, requireRole, type Service, together, type Tx } from "../area.ts";
import { providedOn } from "../plugs.ts";
import { retentionOn } from "../browser/store.ts";
import { links } from "../link/links.ts";
import { anotherMac, type MachineLink, machineLink, machineLinks } from "../link/rows.ts";
import { RETRY } from "../tasks/tasks.ts";
import { phoneOf } from "./iphone.ts";
import { OURS } from "./ours.ts";
import { hostedRolesRefusal } from "../plugs/words.ts";
import { settingsPath } from "../settings_path.ts";

export type { Roles };

type RolesRow = { agents: string; sessions: string; max_sessions: string | null; max_sims: string | null; phone: string };
const rolesOfRow = (row: RolesRow | undefined): Roles =>
  row
    ? {
        agents: Number(row.agents) !== 0,
        sessions: Number(row.sessions) !== 0,
        maxSessions: row.max_sessions === null ? undefined : Number(row.max_sessions),
        ...(row.max_sims === null ? {} : { maxSims: Number(row.max_sims) }),
        ...(Number(row.phone) === 1 ? { phone: true } : {}),
      }
    : { agents: true, sessions: true, maxSessions: undefined };

/** The machine's roles: no row means both, its session cap auto. What a task's launch asks before it places an agent. */
export async function rolesOf(tx: Tx, machineId: string): Promise<Roles> {
  const [row] = await tx<RolesRow[]>`select agents, sessions, max_sessions, max_sims, phone from machine_roles where machine_id = ${machineId}`;
  return rolesOfRow(row);
}

/** The `mac_call`'s `sims` (the hub's mac_tool `sims`): how many simulators Mac `m` runs at once as its screens
 * settings say, null for its default; and `phone`, whether agents may borrow the iPhone plugged into it. */
export const simsOn = async (tx: Tx, m: string): Promise<{ sims: number | null; phone: boolean }> => {
  const roles = await rolesOf(tx, m);
  return { sims: roles.maxSims ?? null, phone: roles.phone === true };
};

/**
 * Tells Mac `m` how many simulators it runs at once and whether agents may borrow its iPhone, as its settings say now
 * (the hub's mac_tool `tellSims`, `node_action` mac_sims): as it links, and when they change. Off the caller's way; a
 * machine that isn't a Mac lending to agents, or isn't linked, is told nothing, and hears it at its next link. Without
 * it a Mac whose switch was just turned on would report nothing of its iPhone until an agent's next `mac` call.
 */
export function tellSims(service: Service, team: string, m: string): void {
  void (async () => {
    const said = await service.db.transaction(team, async (tx) => {
      const link = await machineLink(tx, m);
      if (!(link?.linked && (link.capabilities.includes(CAP_OWN_MAC) || link.capabilities.includes(CAP_AGENTS_MAC)))) return undefined;
      return await simsOn(tx, m);
    });
    if (said) await links(service).request(team, m, { t: "node_action", id: "", action: "mac_sims", ...said }, { waitSec: 15 });
  })().catch((e: unknown) => console.info(`machines: ${team}: simulators at once not told to ${m}: ${failure(e)}`));
}

async function setting(tx: Tx, key: string): Promise<number | undefined> {
  const [row] = await tx<{ value: string }[]>`select value from machine_roles_settings where key = ${key}`;
  return row === undefined ? undefined : Number(row.value);
}

/** "Agents may use this Mac": on unless an admin set it off. */
export const toolOn = async (tx: Tx) => (await setting(tx, "mac_tool")) !== 0;
/** Whether the hub places sessions on other machines than their agents': on unless set off. */
export const remoteOn = async (tx: Tx) => (await setting(tx, "remote")) !== 0;

/** What a machine fits in sessions at once, and why: a machine that measures no CPUs (fleetd's computers, where each
 * session has one of its own) isn't measured. */
export const autoSessions = (load: NodeLoad | undefined, agents: number): [number, string] => fitsAtOnce(load && load.cpus > 0 ? load : undefined, agents);

/** Parses a task id (`T<n>`, up to 18 digits) into its bigint `tasks.n` key, or NULL for non-task / lead sessions. */
const taskNum = (column: string) => `(case when ${column} ~ '^T[0-9]{1,18}$' then substring(${column} from 2)::bigint end)`;
/** Checks whether a pre-parsed bigint `taskNCol` belongs to an ended task (uses `tasks_pkey` because `bigint = bigint` is leakproof under RLS). */
const taskEndedByNum = (taskNCol: string, endedParam: string) =>
  `(${taskNCol} is not null and exists (select 1 from tasks t where t.n = ${taskNCol}
    and (t.state = 'cancelled' or (t.state in ('done', 'failed') and coalesce(t.ended_at, '') <= ${endedParam}))))`;

/**
 * The sessions live on `runner` now: its own agents' that run there, those it hosts for agents on other machines,
 * and the starts placed on it that have not reported yet. A session whose task ended counts for nothing.
 */
export async function liveOn(tx: Tx, runner: string, now: number): Promise<number> {
  const ended = isoMs(now - TURN_WAIT_MS);
  const since = now - START_MS;
  const [row] = await tx.unsafe<{ own: string; hosted: string; starting: string }[]>(
    `with live_own as materialized (
      select b.machine_id, b.session_id, b.data ->> 'threadId' as thread_id, ${taskNum("b.data ->> 'taskId'")} as task_n
      from browser_sessions b where b.machine_id = $1 and b.state = 'live'
    ),
    live_hosted as materialized (
      select p.session_id, p.started_ms, ${taskNum("p.task_id")} as task_n
      from session_places p where p.runner_id = $1 and p.hosted = 1 and p.sim = 0 and p.ended_ms is null
    )
    select
      (select count(*) from live_own b
        where not ${taskEndedByNum("b.task_n", "$2")}
          and not exists (select 1 from session_places p where p.hosted = 1 and p.session_id = b.session_id)
          and not exists (select 1 from session_places p where p.hosted = 1 and p.session_id is null and p.ended_ms is null
            and p.origin_machine = b.machine_id and p.origin_thread = b.thread_id)) as own,
      (select count(*) from live_hosted p
        where not ${taskEndedByNum("p.task_n", "$2")}
          and ((p.session_id is null and p.started_ms > $3)
            or (p.session_id is not null and not exists (
              select 1 from browser_sessions b where b.session_id = p.session_id and b.state != 'live')))) as hosted,
      (select count(*) from session_places p where p.runner_id = $1 and p.hosted = 0 and p.started_ms > $3
        and not exists (select 1 from browser_sessions b where b.machine_id = p.origin_machine
          and b.started_ms >= p.started_ms - 5000 and b.data ->> 'threadId' = p.origin_thread)) as starting`,
    [runner, ended, since],
  );
  return Number(row?.own ?? 0) + Number(row?.hosted ?? 0) + Number(row?.starting ?? 0);
}

/** Live session counts for every runner in one query (materializes live sessions first so `t.n = task_n` uses `tasks_pkey` under RLS). */
async function liveCounts(tx: Tx, now: number): Promise<Map<string, number>> {
  const ended = isoMs(now - TURN_WAIT_MS);
  const since = now - START_MS;
  const rows = await tx.unsafe<{ runner: string; n: string }[]>(
    `with live_own as materialized (
      select b.machine_id, b.session_id, b.data ->> 'threadId' as thread_id, ${taskNum("b.data ->> 'taskId'")} as task_n
      from browser_sessions b where b.state = 'live'
    ),
    live_hosted as materialized (
      select p.runner_id, p.session_id, p.started_ms, ${taskNum("p.task_id")} as task_n
      from session_places p where p.hosted = 1 and p.sim = 0 and p.ended_ms is null
    )
    select runner, sum(n)::bigint as n from (
      select b.machine_id as runner, count(*) as n from live_own b
        where not ${taskEndedByNum("b.task_n", "$1")}
          and not exists (select 1 from session_places p where p.hosted = 1 and p.session_id = b.session_id)
          and not exists (select 1 from session_places p where p.hosted = 1 and p.session_id is null and p.ended_ms is null
            and p.origin_machine = b.machine_id and p.origin_thread = b.thread_id)
        group by b.machine_id
      union all
      select p.runner_id as runner, count(*) as n from live_hosted p
        where not ${taskEndedByNum("p.task_n", "$1")}
          and ((p.session_id is null and p.started_ms > $2)
            or (p.session_id is not null and not exists (
              select 1 from browser_sessions b where b.session_id = p.session_id and b.state != 'live')))
        group by p.runner_id
      union all
      select p.runner_id as runner, count(*) as n from session_places p
        where p.hosted = 0 and p.started_ms > $2
          and not exists (select 1 from browser_sessions b where b.machine_id = p.origin_machine
            and b.started_ms >= p.started_ms - 5000 and b.data ->> 'threadId' = p.origin_thread)
        group by p.runner_id
    ) s group by runner`,
    [ended, since],
  );
  return new Map(rows.map((r) => [r.runner, Number(r.n)]));
}

/** The projects shown on `m` (the store's `projectsShown`): not those that are only another project's checkout. */
async function projectsShown(tx: Tx, m: string): Promise<number> {
  const [row] = await tx<{ n: string }[]>`
    select count(*) as n from projects p where p.machine_id = ${m}
      and not exists (select 1 from repos r where r.checkout_machine_id = p.machine_id and r.checkout_project_id = p.project_id
        and not (r.machine_id = p.machine_id and r.project_id = p.project_id))`;
  return Number(row?.n ?? 0);
}

/** A machine as Hub › Machines' roles see it, and what the caller's view adds to it. */
type Runner = { machine: Machine; link: MachineLink | undefined; roles: Roles; entry: MachineRolesEntry };

/** Its node is linked and lists `cap`; a node between two links says nothing either way. */
const can = (link: MachineLink | undefined, cap: string) => link?.linked === true && link.capabilities.includes(cap);

/** Whether `m` lends iOS simulators: the agents' Mac, or a Mac online whose node lends its own agents its (`own_mac`). */
const lendsSims = (m: Machine, link: MachineLink | undefined) => m.agentsMac === true || (m.status !== "offline" && can(link, CAP_OWN_MAC));

function runnerFrom(m: Machine, roles: Roles, link: MachineLink | undefined, cap: number, shown: number, live: number): Runner {
  const id = m.machineId;
  const agents = roles.agents ? cap + shown : 0;
  const load = link?.linked ? link.load : undefined;
  const [auto, autoWhy] = autoSessions(load, agents);
  let othersNote: string | undefined;
  if (m.boxPubKey === undefined) {
    othersNote = "It gave the workspace no key to seal a screen's secrets to: it hosts only its own agents' screens until its node links again.";
  } else if (!(can(link, CAP_SESSION_HOST) && can(link, CAP_SESSION_SEAL))) {
    othersNote = m.status === "offline" ? "Offline: it hosts other machines' agents' screens once it is back." : "Its fleetd is older: it hosts only its own agents' screens until it is updated.";
  }
  const [max, why] = roles.maxSessions !== undefined ? [roles.maxSessions, "set"] : [auto, autoWhy];
  // An older node still reports a switch per kind (`on`), which nothing reads any more.
  const reported = (load?.hosts as (HostCheck & { on?: boolean })[] | undefined)?.map(({ on: _, ...h }) => h);
  // The agents' Mac offers its own screen, and a person's iPhone (its simulators), whatever an older node of it
  // still lists.
  const hosts = reported && m.agentsMac === true ? reported.filter((h) => h.host === "mac" || h.host === "ios") : reported;
  const entry: MachineRolesEntry = {
    machineId: id,
    // fleetd's computers by what a team calls them, whatever name an older link of theirs gave.
    name: id === RUNNER_ID ? OURS : m.name,
    online: m.status !== "offline",
    roles: rolesList(roles),
    maxSessions: Math.max(max, 0),
    ...(roles.maxSessions === undefined ? {} : { maxSessionsSet: roles.maxSessions }),
    maxSessionsWhy: why,
    sessionsLive: Math.max(live, 0),
    hosts: (hosts ?? []) as MachineRolesEntry["hosts"],
    hostsOthers: othersNote === undefined,
    ...(othersNote !== undefined && roles.sessions ? { hostsOthersNote: othersNote } : {}),
    // Its Antigravity signs in from the app (machine_antigravity_login): fleetd's computers' (`hosted`) too.
    ...(can(link, CAP_ANTIGRAVITY_LOGIN) ? { antigravityLogin: true } : {}),
    ...(lendsSims(m, link) ? { sims: { max: roles.maxSims ?? SIMS_DEFAULT, ...(roles.maxSims === undefined ? {} : { set: roles.maxSims }) } } : {}),
  };
  return { machine: m, link, roles, entry };
}

async function runner(tx: Tx, clock: Clock, m: Machine): Promise<Runner> {
  const id = m.machineId;
  const [roles, link, capRow, shown, live] = await together(
    rolesOf(tx, id),
    machineLink(tx, id),
    tx<{ auto: string; max_agents: string | null }[]>`select auto, max_agents from slot_machine_caps where machine_id = ${id}`,
    projectsShown(tx, id),
    liveOn(tx, id, clock.now()),
  );
  const cap = roles.agents ? (capRow[0] ? Number(capRow[0].max_agents ?? capRow[0].auto) : AGENTS_UNMEASURED) : 0;
  return runnerFrom(m, roles, link, cap, shown, live);
}

/** The agents' Mac's tool for Settings › Hub › Machines (mac.ts `tool`); undefined on any other machine. */
function macTool(m: Machine, link: MachineLink | undefined, on: boolean): MacTool | undefined {
  if (m.agentsMac !== true) return undefined;
  const ready = m.status !== "offline" && can(link, CAP_MAC_TOOL);
  const name = m.name;
  let note: string | undefined;
  if (m.status === "offline") {
    note = `${name} is offline. After a restart, log in on it again as the account it joined from (at the Mac or over Screen Sharing) to bring it back.`;
  } else if (!ready) {
    note = `${name}'s node doesn't offer the tool: it runs on macOS only. Its checks in ${settingsPath()} › Machines › ${name} say what to fix.`;
  } else if (!on) {
    note = "Off: agents' mac commands answer that the Mac is turned off.";
  }
  const clip = (text: string, most: number) => ([...text].length <= most ? text : `${[...text].slice(0, most - 1).join("")}…`);
  return { on, ready, ...(note === undefined ? {} : { note: clip(note, 300) }) };
}

/** What the app's project dialog reads besides roles: the Mac's tool, its iPhone (a Mac that lends simulators may lend
 * its real iPhone too), and whether the caller works there. */
async function forCaller(tx: Tx, caller: Caller, r: Runner, on: boolean): Promise<MachineRolesEntry> {
  const m = r.machine.machineId;
  const mac = macTool(r.machine, r.link, on);
  const phone = r.entry.sims ? await phoneOf(tx, caller, m, r.roles.phone === true, r.machine, r.link) : undefined;
  return { ...r.entry, ...(mac ? { mac } : {}), ...(phone ? { phone } : {}), operates: allows(caller, "operate", m) };
}

async function machinesOf(tx: Tx): Promise<Machine[]> {
  return (await tx<{ data: Machine }[]>`select data from machines order by machine_id`).map((row) => row.data);
}

/** A machine as Hub › Machines' roles see it (the contract's MachineRolesEntry): what `machineEntries` gives. */
export type { MachineRolesEntry } from "fleetd/contracts";

/** Batch-loads every machine's roles, link, agent cap, shown-projects count and live session count in one parallel wave. */
async function allRunners(tx: Tx, clock: Clock): Promise<{ machines: Machine[]; runners: Runner[]; links: Map<string, MachineLink> }> {
  const [machines, roleRows, linkMap, capRows, shownRows, liveMap] = await together(
    machinesOf(tx),
    tx<(RolesRow & { machine_id: string })[]>`select machine_id, agents, sessions, max_sessions, max_sims, phone from machine_roles`,
    machineLinks(tx),
    tx<{ machine_id: string; auto: string; max_agents: string | null }[]>`select machine_id, auto, max_agents from slot_machine_caps`,
    tx<{ machine_id: string; n: string }[]>`
      select p.machine_id, count(*) as n from projects p
      where not exists (select 1 from repos r where r.checkout_machine_id = p.machine_id and r.checkout_project_id = p.project_id
        and not (r.machine_id = p.machine_id and r.project_id = p.project_id))
      group by p.machine_id`,
    liveCounts(tx, clock.now()),
  );
  const rolesBy = new Map(roleRows.map((r) => [r.machine_id, rolesOfRow(r)]));
  const capBy = new Map(capRows.map((r) => [r.machine_id, Number(r.max_agents ?? r.auto)]));
  const shownBy = new Map(shownRows.map((r) => [r.machine_id, Number(r.n)]));
  const runners = machines.map((m) => {
    const id = m.machineId;
    const roles = rolesBy.get(id) ?? rolesOfRow(undefined);
    const cap = roles.agents ? (capBy.get(id) ?? AGENTS_UNMEASURED) : 0;
    return runnerFrom(m, roles, linkMap.get(id), cap, shownBy.get(id) ?? 0, liveMap.get(id) ?? 0);
  });
  return { machines, runners, links: linkMap };
}

/**
 * Every machine of the team as Hub › Machines' roles see it, without the caller's view (the Mac's tool, screen
 * settings, operates): what placement's `runners` builds on (the hub's places.ts `runners` and `entry`).
 */
export async function machineEntries(tx: Tx, clock: Clock): Promise<MachineRolesEntry[]> {
  return (await allRunners(tx, clock)).runners.map((r) => r.entry);
}

/** Where a new project goes when none is named (the projects' `bestWorker`). */
function bestFrom(machines: Machine[], linkMap: Map<string, MachineLink>, running: Map<string, number>): string | undefined {
  const workers: Worker[] = [];
  for (const m of machines) {
    const link = linkMap.get(m.machineId);
    workers.push({
      machineId: m.machineId,
      connected: link?.linked === true && m.status !== "offline",
      capable: can(link, CAP_REPOS),
      ready: link?.ready === true,
      running: running.get(m.machineId) ?? 0,
      ...(link?.load ? { load: link.load.load1 / Math.max(link.load.cpus, 1) } : {}),
    });
  }
  return bestWorker(workers);
}

/** What a person or a bot is told of a machine whose node offers to be the agents' Mac while the workspace hasn't made it that. */
export const offersMac = (m: string) => `${m} offers to be the agents' Mac and isn't yet: an owner or admin makes it that with machine_roles_set {"machineId": "${m}", "macTool": true}.`;

/** The machines whose node offers to be the agents' Mac (lists `agents_mac`) and that aren't it, by id. */
export async function offeringMac(tx: Tx): Promise<string[]> {
  const rows = await tx<{ machine_id: string }[]>`
    select m.machine_id from machines m join machine_links l on l.machine_id = m.machine_id
    where l.capabilities ? ${CAP_AGENTS_MAC} and not coalesce((m.data ->> 'agentsMac')::boolean, false) order by m.machine_id`;
  return rows.map((row) => row.machine_id);
}

/**
 * An owner's or admin's word makes `m` the agents' Mac (`machine_roles_set` with `macTool: true`): its node offers to
 * be it, and no other machine of the workspace is. False when its node offers no such thing.
 */
async function useAsMac(tx: Tx, caller: Caller, m: string): Promise<boolean> {
  // The link's row, held as a welcome holds it: a welcome writes the machine's row whole.
  const [link] = await tx<{ capabilities: string[] }[]>`select capabilities from machine_links where machine_id = ${m} for update`;
  if (!link?.capabilities.includes(CAP_AGENTS_MAC)) return false;
  if (!allowsEverywhere(caller, "admin")) {
    throw new ToolError("forbidden", `Making ${m} the agents' Mac is for the workspace's owners and admins.`, "Ask an owner or admin of the workspace, or use an Admin key for all machines.");
  }
  if (await anotherMac(tx, m)) {
    throw new ToolError("invalid", `This workspace has an agents' Mac already, so ${m} doesn't become one.`, `Remove the old one first (${settingsPath()} › Machines › the Mac › Remove), then call this again.`);
  }
  await tx`update machines set data = data || '{"agentsMac": true}'::jsonb where machine_id = ${m}`;
  return true;
}

export async function machineRoles({ tx, caller, clock }: Call) {
  const [{ machines: all, runners, links: linkMap }, on, runningRows, retention] = await together(
    allRunners(tx, clock),
    toolOn(tx),
    tx<{ machine_id: string; n: string }[]>`
      select machine_id, count(*) as n from threads where data ->> 'status' in ('running', 'waiting') group by machine_id`,
    retentionOn(tx, clock.now()),
  );
  const visible = runners.filter((r) => allows(caller, "read", r.machine.machineId));
  const machines = await together(...visible.map((r) => forCaller(tx, caller, r, on)));
  const running = new Map(runningRows.map((row) => [row.machine_id, Number(row.n)]));
  const chosen = bestFrom(visible.map((r) => r.machine), linkMap, running);
  const offers = visible.find((r) => r.machine.agentsMac !== true && r.link?.capabilities.includes(CAP_AGENTS_MAC))?.machine.machineId;
  return {
    machines,
    ...(chosen ? { best: chosen } : {}),
    retention,
    ...(all.length === 0
      ? { next: `The workspace has no computer of its own, and needs none: its bots run on fleetd's computers. An owner or admin can add one in ${settingsPath("Machines")}.` }
      : offers !== undefined
        ? { next: offersMac(offers) }
        : {}),
  };
}

export async function machineRolesSet({ tx, team, caller, clock, service }: Call, input: MachineRolesSetInput) {
  const m = input.machineId;
  requireRole(caller, "admin", m);
  // fleetd's computers take no roles: they run agents only, as many as the workspace may have at once (src/machines/remove.ts).
  if (m === RUNNER_ID) {
    if (await providedOn(tx)) {
      const refusal = hostedRolesRefusal();
      throw new ToolError("invalid", refusal.message, refusal.fix);
    }
    throw new ToolError("invalid", "Hosted sandboxes aren't a computer of the workspace's: they only run agents, as many at once as their limit.", `Change the hosted sandboxes' limit in ${settingsPath()} › Machines.`);
  }
  const [stored] = await tx<{ data: Machine }[]>`select data from machines where machine_id = ${m}`;
  if (!stored) throw new ToolError("not_found", `No machine ${m}.`, "machine_roles lists the machines.");
  // A machine whose node offers to be the agents' Mac becomes it here, by an owner's or admin's word.
  const made = input.macTool === true && stored.data.agentsMac !== true && (await useAsMac(tx, caller, m));
  if (made) stored.data.agentsMac = true;
  const agentsMac = stored.data.agentsMac === true;
  if (input.macTool !== undefined && !agentsMac) {
    throw new ToolError("invalid", `${m} isn't the agents' Mac, so it has no Mac tool to turn on or off.`, `${settingsPath()} › Machines › Add machine › A Mac for agents joins one.`);
  }
  // One whose node offers to be it is a tool as well, whether the workspace made it the agents' Mac or not.
  if (input.roles?.includes("agents") && (agentsMac || (await offeringMac(tx)).includes(m))) {
    throw new ToolError(
      "invalid",
      agentsMac ? `${m} is the agents' Mac: a tool for agents on other machines, so it never runs agents or leads itself.` : `${m} is set up as a Mac for agents' commands, so it never runs agents or leads itself.`,
      "Run agents on another machine; they use this Mac with `mac run` and `mac sim`.",
    );
  }
  if (input.maxSessions !== undefined && (!Number.isInteger(input.maxSessions) || input.maxSessions < 1 || input.maxSessions > 64)) {
    throw new ToolError("invalid", "maxSessions: 1 to 64.");
  }
  if (input.maxSims !== undefined && (!Number.isInteger(input.maxSims) || input.maxSims < 1 || input.maxSims > SIMS_MAX)) {
    throw new ToolError("invalid", `maxSims: 1 to ${SIMS_MAX}.`);
  }
  if (input.phone !== undefined && !lendsSims(stored.data, await machineLink(tx, m))) {
    throw new ToolError("invalid", `${m} isn't a Mac that lends to agents, so it has no iPhone to lend.`, "plug the iPhone into the agents' Mac, or a Mac that runs agents");
  }
  if (input.macTool !== undefined) {
    await tx`insert into machine_roles_settings (key, value) values ('mac_tool', ${input.macTool ? 1 : 0})
      on conflict (team_id, key) do update set value = excluded.value`;
  }
  // The row as it stands, held until commit: a second change of this machine waits here for the first.
  await tx`insert into machine_roles (machine_id, agents, sessions, max_sessions) values (${m}, 1, 1, null) on conflict (team_id, machine_id) do nothing`;
  const [row] = await tx<RolesRow[]>`select agents, sessions, max_sessions, max_sims, phone from machine_roles where machine_id = ${m} for update`;
  const before = rolesOfRow(row);
  const after = { ...before };
  // The agents' Mac is a tool, never a runner.
  if (made) after.agents = false;
  if (input.roles) {
    after.agents = input.roles.includes("agents");
    after.sessions = input.roles.includes("sessions");
  }
  if (input.maxSessions !== undefined) after.maxSessions = input.maxSessions;
  if (input.autoSessions === true) after.maxSessions = undefined;
  if (input.maxSims !== undefined) after.maxSims = input.maxSims;
  if (input.autoSims === true) delete after.maxSims;
  if (input.phone === true) after.phone = true;
  if (input.phone === false) delete after.phone;
  await tx`update machine_roles set agents = ${after.agents ? 1 : 0}, sessions = ${after.sessions ? 1 : 0}, max_sessions = ${after.maxSessions ?? null},
    max_sims = ${after.maxSims ?? null}, phone = ${after.phone === true ? 1 : 0} where machine_id = ${m}`;
  // The Mac hears a new number of simulators at once, or its iPhone's switch, once this commits, not at its next `mac` call.
  if (input.maxSims !== undefined || input.autoSims === true || input.phone !== undefined) afterCommit(tx, () => tellSims(service, team, m));
  let next: string | undefined;
  if (made) {
    next = `${m} is the agents' Mac now: agents' mac commands run there.`;
  } else if (before.agents && !after.agents) {
    next = `${m} takes no new agents: those running finish their work, and its bots' agents wait.`;
  } else if (!before.agents && after.agents) {
    // An earlier retry can run before this transaction commits and still see screens only.
    await addJob(tx, RETRY, {});
    next = `${m} runs agents again: queued ones start as slots free.`;
  } else if (input.phone !== undefined && (before.phone === true) !== (after.phone === true)) {
    next = after.phone
      ? `Agents may borrow the iPhone plugged into ${stored.data.name} now, one at a time (mac phone start). The setup checklist on its page says what is left to do.`
      : `Agents can't borrow ${stored.data.name}'s iPhone any more: a lend under way ended.`;
  } else if (input.macTool !== undefined) {
    next = input.macTool ? `Agents may use ${m} again: their mac commands run there.` : `Agents' mac commands now answer that ${m} is turned off.`;
  }
  const r = await runner(tx, clock, stored.data);
  return { machine: await forCaller(tx, caller, r, await toolOn(tx)), ...(next === undefined ? {} : { next }) };
}

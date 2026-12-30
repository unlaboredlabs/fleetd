// A machine's link as rows (the hub's hub/link/server.ts keeps all of it in maps of its one process): which socket
// is its link, what its node can do, when it last spoke, its load, what keeps it busy, why new agents wait on it,
// what its runner check found, whether git there last reached GitHub and what the events last said of it. Any
// instance reads them; the instance that holds the socket writes them, and whichever scans the machine's checkouts
// writes what it found of GitHub.
//
// The hub changes these maps on its one thread. Here every change first locks the machine's row in machine_links
// (SELECT ... FOR UPDATE), and a welcome takes the team's `links` counter before that, so a team's welcomes, a
// heartbeat, a runner's verdict and a machine going offline never interleave for one machine, whichever instances
// they run on. A link is told from the one it replaced by its number, which counts up per team.
import type { ClaudeLogin, DegradedCause, Machine, MachineStatus } from "fleetd/contracts";
import { durationText } from "fleetd/hub/link/duration";
import { pausedText, why as guardWhy } from "fleetd/hub/link/guard";
import { problem as networkProblem } from "fleetd/hub/link/network";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { CAP_AGENTS_MAC, CAP_GATED_TASK_RUN, HEARTBEAT_TIMEOUT_SECS, type NodeBusy, type NodeHello, type NodeLoad } from "fleetd/shared/node_link";
import { CAP_RUNNER, RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, next, type Service, type Tx } from "../area.ts";
import { forget } from "../machines/forget.ts";
import { machineCame } from "../plugs/frame.ts";
import { sized } from "../tasks/sizing.ts";
import { keepToolOnly } from "../tasks/slots.ts";
import { retryDue } from "../tasks/tasks.ts";
import { brakeFor } from "../tasks/usage/brake.ts";
import { nodeKey } from "./enrol.ts";
import { DEAD_SECONDS } from "../liveness.ts";

export { DEAD_SECONDS };

/**
 * A condition that holds while the instance `me` runs the newest release: that of the live instance started last. A
 * lease another instance let go of is taken only under it, so at a
 * rolling deploy it goes to a host that restarted already, never to one about to restart; between deploys every
 * instance runs one release and it always holds. It decides no renewal: a live holder keeps what it holds.
 */
export const onNewest = (sql: Service["db"]["sql"], me: string) =>
  sql`exists (select 1 from instances mine where mine.instance_id::text = ${me} and mine.version = (select version from instances
    where seen_at > now() - make_interval(secs => ${DEAD_SECONDS}) order by started_at desc, instance_id limit 1))`;
export const SILENCE_JOB = "link.silence";

/** What a machine says while its node just linked and its first check hasn't answered: its `degradedReason`, with the
 * `degradedCause` "starting" (the hub's link/server.ts STARTING, whose module is the whole hub's link). */
export const STARTING = "Starting…";

export type Announced = "online" | "degraded";
/** The runner check's verdict, as the link row keeps it: its problem (none: usable), and why when a client acts on it
 * (`claude_login`: no Claude login reaches it), as the hub's link `RunnerVerdict`; and the file its Claude key comes from
 * (`~/.fleetd/claude.env`), usable or not, which the lead's chat names when Claude refuses that key (../leads/follow.ts). */
type RunnerVerdict = { problem?: string; cause?: DegradedCause; loginFile?: string };
/** `installsOnUse`: Claude Code isn't on the machine, and its node installs it when a session first needs it. */
export type RunnerInfo = { login?: string; problem?: string; loginFile?: string; installsOnUse?: boolean };
type RunnerCheck = { info: RunnerInfo } | { problem: string };
export type Paused = { text: string; guard: boolean; brake: boolean };
/** How long each followed session had been quiet, in ms, by thread. */
export type Quiet = Record<string, number>;
type Row = {
  machine_id: string;
  connection_id: string | null;
  link_id: string;
  capabilities: string[];
  node_version: string;
  seen_ms: string;
  announced: Announced | null;
  runner: RunnerVerdict | null;
  load: NodeLoad | null;
  busy: NodeBusy | null;
  paused: Paused | null;
  github_down: boolean;
  quiet: { link: number; ms: Quiet } | null;
};

async function locked(tx: Tx, machineId: string): Promise<Row | undefined> {
  const [row] = await tx<Row[]>`select team_id, machine_id, connection_id, link_id, capabilities, node_version, seen_ms, announced, runner, load, busy, paused, github_down, live_link, live_since_ms, caught_up, quiet from machine_links where machine_id = ${machineId} for update`;
  return row;
}

/** The machine as the hub's store keeps it; undefined for one that never linked or was removed. */
export async function machine(tx: Tx, machineId: string): Promise<Machine | undefined> {
  const [row] = await tx<{ data: Machine }[]>`select data from machines where machine_id = ${machineId}`;
  return row?.data;
}

/** The team's machines, by id. */
export async function machineIds(tx: Tx): Promise<string[]> {
  return (await tx<{ machine_id: string }[]>`select machine_id from machines order by machine_id`).map((row) => row.machine_id);
}

/** The key secrets for the machine are sealed to (base64), as its node's last hello gave it. */
export async function machineBoxKey(tx: Tx, machineId: string): Promise<string | undefined> {
  return (await machine(tx, machineId))?.boxPubKey;
}

async function writeMachine(tx: Tx, data: Machine): Promise<void> {
  await tx`
    insert into machines (machine_id, data) values (${data.machineId}, ${data}::jsonb)
    on conflict (team_id, machine_id) do update set data = excluded.data`;
}

function event(tx: Tx, clock: Clock, type: string, machineId: string, summary: string, data?: unknown): Promise<void> {
  return append(tx, clock, { at: isoMs(clock.now()), type, machineId, summary, ...(data === undefined ? {} : { data }) });
}

/** What other areas read of a machine's link. */
export type MachineLink = {
  /** Its socket is open on an instance that is alive. */
  linked: boolean;
  /** Linked, and its runner check found a usable runner: sessions may start there. */
  ready: boolean;
  /** When it was last heard from. */
  seenMs: number;
  linkId: number;
  capabilities: readonly string[];
  nodeVersion: string;
  load?: NodeLoad;
  busy?: NodeBusy;
  /** Why new agents wait on it. */
  paused?: Paused;
};

function linkOfRow(row: Row & { live: boolean }): MachineLink {
  return {
    linked: row.live,
    ready: row.live && row.runner !== null && row.runner.problem === undefined,
    seenMs: Number(row.seen_ms),
    linkId: Number(row.link_id),
    capabilities: row.capabilities,
    nodeVersion: row.node_version,
    ...(row.load ? { load: row.load } : {}),
    ...(row.busy ? { busy: row.busy } : {}),
    ...(row.paused ? { paused: row.paused } : {}),
  };
}

export async function machineLink(tx: Tx, machineId: string): Promise<MachineLink | undefined> {
  const [row] = await tx<(Row & { live: boolean })[]>`
    select l.team_id, l.machine_id, l.connection_id, l.link_id, l.capabilities, l.node_version, l.seen_ms, l.announced, l.runner, l.load, l.busy, l.paused, l.github_down, l.live_link, l.live_since_ms, l.caught_up, exists (
      select 1 from connections c join instances i using (instance_id)
      where c.connection_id = l.connection_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})) as live
    from machine_links l where l.machine_id = ${machineId}`;
  return row ? linkOfRow(row) : undefined;
}

/** Every machine's link in one query, keyed by machineId. */
export async function machineLinks(tx: Tx): Promise<Map<string, MachineLink>> {
  const rows = await tx<(Row & { live: boolean })[]>`
    select l.team_id, l.machine_id, l.connection_id, l.link_id, l.capabilities, l.node_version, l.seen_ms, l.announced, l.runner, l.load, l.busy, l.paused, l.github_down, l.live_link, l.live_since_ms, l.caught_up, exists (
      select 1 from connections c join instances i using (instance_id)
      where c.connection_id = l.connection_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})) as live
    from machine_links l`;
  return new Map(rows.map((row) => [row.machine_id, linkOfRow(row)]));
}

/** The file the machine's own Claude key comes from, as its runner last said; none while it says none or is offline. */
export async function loginFile(tx: Tx, machineId: string): Promise<string | undefined> {
  const [row] = await tx<{ file: string | null }[]>`select runner ->> 'loginFile' as file from machine_links where machine_id = ${machineId}`;
  return row?.file ?? undefined;
}

/** Where the machine's socket is: the instance holding it, when that instance is alive. */
export type Holder = { instanceId: string; address: string; linkId: number };

export async function holder(tx: Tx, machineId: string): Promise<Holder | undefined> {
  const [row] = await tx<{ instance_id: string; address: string; link_id: string }[]>`
    select i.instance_id, i.address, l.link_id
    from machine_links l join connections c on c.connection_id = l.connection_id join instances i using (instance_id)
    where l.machine_id = ${machineId} and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
  return row && { instanceId: row.instance_id, address: row.address, linkId: Number(row.link_id) };
}

/** Where each of these machines' sockets are, by machine: one read however many machines a board's lanes are on. */
export async function holders(tx: Tx, machineIds: readonly string[]): Promise<Map<string, Holder>> {
  if (machineIds.length === 0) return new Map();
  const rows = await tx<{ machine_id: string; instance_id: string; address: string; link_id: string }[]>`
    select l.machine_id, i.instance_id, i.address, l.link_id
    from machine_links l join connections c on c.connection_id = l.connection_id join instances i using (instance_id)
    where l.machine_id in (select jsonb_array_elements_text(${machineIds}::jsonb)) and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
  return new Map(rows.map((row) => [row.machine_id, { instanceId: row.instance_id, address: row.address, linkId: Number(row.link_id) }]));
}

/** Whether a machine other than `machineId` is the workspace's agents' Mac. */
export async function anotherMac(tx: Tx, machineId: string): Promise<boolean> {
  return (await tx`select 1 from machines where machine_id <> ${machineId} and coalesce((data ->> 'agentsMac')::boolean, false) limit 1`).length > 0;
}

/**
 * A node's hello passed: its socket `connection`, on `instanceId`, is the machine's link from here on. Writes the
 * machine as the hub's welcome does (degraded until the runner check answers) and says which link it replaced, and how
 * quiet its sessions were as its last link closed. A machine away too long for that (it slept, its network was gone), or
 * whose last link never said, starts them anew: what they did meanwhile isn't known.
 * `forMac`: it enrolled just now, with a code an owner or admin made for the agents' Mac.
 */
export async function welcome(tx: Tx, clock: Clock, instanceId: string, connection: string, hello: NodeHello, forMac = false): Promise<{ linkId: number; quiet: Quiet; replaced?: Holder }> {
  const { machineId } = hello;
  const linkId = await next(tx, "links");
  const before = await locked(tx, machineId);
  const replaced = before?.connection_id ? await holder(tx, machineId) : undefined;
  let capabilities = hello.capabilities ?? [];
  if (capabilities.includes(CAP_GATED_TASK_RUN) && (!hello.machineFingerprint || (await nodeKey(tx, machineId))?.fingerprint !== hello.machineFingerprint)) {
    capabilities = capabilities.filter((cap) => cap !== CAP_GATED_TASK_RUN);
  }
  const now = clock.now();
  // Its runner is unknown until this link's check answers; the rest stays as the last link left it.
  await tx`
    insert into machine_links (machine_id, connection_id, link_id, capabilities, node_version, seen_ms)
    values (${machineId}, ${connection}, ${linkId}, ${capabilities}::jsonb, ${hello.nodeVersion}, ${now})
    on conflict (team_id, machine_id) do update set connection_id = excluded.connection_id, link_id = excluded.link_id,
      capabilities = excluded.capabilities, node_version = excluded.node_version, seen_ms = excluded.seen_ms, runner = null`;
  await tx`insert into connections (connection_id, instance_id, kind, subject) values (${connection}, ${instanceId}, 'node', ${machineId})`;
  const stored = await machine(tx, machineId);
  const { lastSlept, claudeLogin } = stored ?? {};
  // A machine still announced (it linked again through a deploy or a blip, never taken for offline) keeps what was
  // announced until this link's check answers, and the answer is announced only when it differs (`settle`): written
  // "Starting…" instead, a client that read it meanwhile (an app that reconnected through the same deploy) would keep
  // that, as no event follows a check that answers what was announced already.
  const kept = before?.announced ? before.announced : undefined;
  const reason = kept === "degraded" ? (stored?.degradedReason ?? STARTING) : kept === "online" ? undefined : STARTING;
  // "Starting…" says so to a client (`degradedCause`); a degraded machine kept as it was keeps its cause too.
  const cause: DegradedCause | undefined = reason === STARTING ? "starting" : kept === "degraded" ? stored?.degradedCause : undefined;
  // Keys in the hub's order, absent ones left out, so rows read the same.
  const data: Record<string, unknown> = {
    machineId,
    name: hello.name,
    tags: [],
    // Until the runner check answers.
    status: kept ?? "degraded",
    lastSeenAt: isoMs(now),
    nodeVersion: hello.nodeVersion,
    ...(reason === undefined ? {} : { degradedReason: reason }),
    ...(cause === undefined ? {} : { degradedCause: cause }),
  };
  // Browsers seal this machine's secrets to it.
  if (hello.boxPubKey) data.boxPubKey = hello.boxPubKey;
  if (lastSlept) data.lastSlept = lastSlept;
  if (claudeLogin) data.claudeLogin = claudeLogin;
  // The capability says the node can be the agents' Mac; the workspace says whether it is. A machine that is stays it;
  // one becomes it by joining with a code made for that while no other machine is, or by an admin's word
  // (machine_roles_set), never by what its hello lists.
  if (capabilities.includes(CAP_AGENTS_MAC) && (stored?.agentsMac === true || (forMac && !(await anotherMac(tx, machineId))))) data.agentsMac = true;
  // The team's hosted machine, only under its own id.
  if (machineId === RUNNER_ID && capabilities.includes(CAP_RUNNER)) data.runner = true;
  // The team's first computer of its own, while its agents run on fleetd's computers: its bots' chats say how to use it.
  if (!stored && machineId !== RUNNER_ID && !capabilities.includes(CAP_AGENTS_MAC)) await machineCame(tx, clock, machineId);
  await writeMachine(tx, data as Machine);
  // A node that offers to be the agents' Mac is a tool, never a runner.
  if (capabilities.includes(CAP_AGENTS_MAC)) await keepToolOnly(tx, machineId);
  if (before?.announced) {
    await event(tx, clock, "machine.linked", machineId, `${machineId}'s node linked again, on fleetd ${hello.nodeVersion}`, { nodeVersion: hello.nodeVersion });
  }
  // One silence job per machine while it isn't offline: whoever marked it offline finished the last one.
  const [armed] = await tx`select 1 from jobs where kind = ${SILENCE_JOB} and data->>'machineId' = ${machineId} limit 1`;
  if (!armed) await addJob(tx, SILENCE_JOB, { machineId }, HEARTBEAT_TIMEOUT_SECS);
  const closed = before && before.connection_id === null && now - Number(before.seen_ms) < HEARTBEAT_TIMEOUT_SECS * 1000 ? before.quiet : null;
  return { linkId, quiet: closed && closed.link === Number(before?.link_id) ? closed.ms : {}, ...(replaced ? { replaced } : {}) };
}

/** The socket closed: it is the machine's link no more, unless a newer one already is. `seenMs`: its last frame. `quiet`: its sessions'. */
export async function unlink(tx: Tx, machineId: string, connection: string, seenMs: number, quiet: Quiet = {}): Promise<void> {
  await tx`update machine_links set connection_id = null, seen_ms = greatest(seen_ms, ${seenMs}), quiet = jsonb_build_object('link', link_id, 'ms', ${quiet}::jsonb) where machine_id = ${machineId} and connection_id = ${connection}`;
  await tx`delete from connections where connection_id = ${connection}`;
}

/** Rewrites the stored machine's status; `degradedReason` is kept only while degraded, `degradedCause` with the reason
 * it came with. Answers the cause the machine had before. */
async function writeStatus(tx: Tx, clock: Clock, machineId: string, status: MachineStatus, reason?: string, cause?: DegradedCause): Promise<DegradedCause | undefined> {
  const stored = await machine(tx, machineId);
  if (!stored) return undefined;
  const { degradedReason: previous, degradedCause: was, ...rest } = stored;
  // Going offline is silence, not a sighting: keep the last heartbeat's time.
  const data: Machine = { ...rest, status, lastSeenAt: status === "offline" ? stored.lastSeenAt : isoMs(clock.now()) };
  if (status === "degraded") data.degradedReason = reason ?? previous ?? "its node's runner is unavailable";
  const kept = reason === undefined ? was : cause;
  if (status === "degraded" && kept !== undefined) data.degradedCause = kept;
  await writeMachine(tx, data);
  return was;
}

/**
 * Online while the runner is usable and the network is fine, else degraded with the runner's problem and its cause,
 * or the network's. machine.online or machine.degraded only when what was announced changes, or a degraded one's
 * cause does: the event carries the reason and cause, so a client that read the machine before words it right.
 * Nothing before the link's first runner check answers.
 */
async function settle(tx: Tx, clock: Clock, row: Row): Promise<void> {
  if (row.connection_id === null || row.runner === null) return;
  const runner = row.runner.problem;
  const why = runner ?? networkProblem(row.load?.network, row.github_down);
  const cause = runner === undefined ? undefined : row.runner.cause;
  const status: Announced = why === undefined ? "online" : "degraded";
  const was = await writeStatus(tx, clock, row.machine_id, status, why, cause);
  if (row.announced === status && (status === "online" || was === cause)) return;
  row.announced = status;
  await tx`update machine_links set announced = ${status} where machine_id = ${row.machine_id}`;
  // A node back after its update links on a new build: a client that read the machine before then learns it here.
  const nodeVersion = { nodeVersion: row.node_version };
  if (status === "online") await event(tx, clock, "machine.online", row.machine_id, `${row.machine_id} is online`, nodeVersion);
  else {
    const said = cause === undefined ? {} : { degradedCause: cause };
    await event(tx, clock, "machine.degraded", row.machine_id, `${row.machine_id} is degraded: ${why}`, { degradedReason: why, ...said, ...nodeVersion });
  }
}

async function usesClaude(tx: Tx): Promise<boolean> {
  const [accounts] = await tx<{ claude: boolean }[]>`
    select exists (select 1 from claude_accounts where account not in ('gemini', 'openai', 'xai'))
      or (not exists (select 1 from claude_accounts) and not exists (select 1 from model_accounts where provider in ('google', 'openai', 'xai'))
        and not exists (select 1 from ai_connections)) as claude`;
  return accounts?.claude !== false;
}

const NOT_LOGGED_IN = "claude is not logged in on this machine";

async function verdictOf(tx: Tx, check: RunnerCheck, agentsMac: boolean): Promise<RunnerVerdict> {
  if ("problem" in check) return agentsMac ? {} : check;
  const { info } = check;
  const file = typeof info.loginFile === "string" ? { loginFile: info.loginFile } : {};
  if (agentsMac || info.login === "logged_in" || info.installsOnUse === true) return file;
  if (!(await usesClaude(tx))) return { cause: "claude_login", ...file };
  const problem = info.problem ?? NOT_LOGGED_IN;
  return info.login === "logged_out" ? { problem, cause: "claude_login", ...file } : { problem, ...file };
}

/**
 * Keeps the machine's own Claude login with it, and says so when it changes: its status needn't (`verdictOf`). An
 * answer that couldn't tell is kept as "unknown"; without one there was no answer yet. fleetd's computers have no login
 * of their own.
 */
async function keepLogin(tx: Tx, clock: Clock, machineId: string, login: string | undefined): Promise<void> {
  const claudeLogin: ClaudeLogin = login === "logged_in" || login === "logged_out" ? login : "unknown";
  const stored = machineId === RUNNER_ID ? undefined : await machine(tx, machineId);
  if (!stored || stored.claudeLogin === claudeLogin) return;
  await writeMachine(tx, { ...stored, claudeLogin });
  const words = { logged_in: `Claude is logged in on ${machineId}`, logged_out: `Claude is logged out on ${machineId}`, unknown: `fleetd couldn't tell whether Claude is logged in on ${machineId}` }[claudeLogin];
  await event(tx, clock, "machine.claude_login", machineId, words, { claudeLogin });
}

/** Keeps the runner's verdict of link `linkId` and announces the machine by it. */
export async function applyRunner(tx: Tx, clock: Clock, machineId: string, linkId: number, check: RunnerCheck): Promise<void> {
  const row = await locked(tx, machineId);
  // A link that went away meanwhile must not announce anything.
  if (!row || Number(row.link_id) !== linkId || row.connection_id === null) return;
  row.runner = await verdictOf(tx, check, row.capabilities.includes(CAP_AGENTS_MAC));
  await tx`update machine_links set runner = ${row.runner}::jsonb where machine_id = ${machineId}`;
  // Before the machine is announced, so a client that hears it is online knows its login too.
  if ("info" in check) await keepLogin(tx, clock, machineId, check.info.login);
  await settle(tx, clock, row);
}

/**
 * Holds back the computers with no Claude login of their own only while a model needs one, from the moment one is
 * connected or removed, not from their next runner check: with an endpoint of the team's, or only another company's
 * account, they take work; with nothing connected any more they wait for a model again. A Claude account connected
 * later changes nothing here: the next check says whether it reached them.
 */
export async function loginNeeded(tx: Tx, clock: Clock): Promise<void> {
  const [{ nothing } = { nothing: false }] = await tx<{ nothing: boolean }[]>`
    select not exists (select 1 from claude_accounts) and not exists (select 1 from model_accounts) and not exists (select 1 from ai_connections) as nothing`;
  if (!nothing && (await usesClaude(tx))) return;
  const without = await tx<{ machine_id: string }[]>`
    select machine_id from machine_links where connection_id is not null and runner ->> 'cause' = 'claude_login' and (runner ->> 'problem' is null) = ${nothing} order by machine_id`;
  for (const { machine_id } of without) {
    const row = await locked(tx, machine_id);
    if (row?.runner?.cause !== "claude_login" || (row.runner.problem === undefined) !== nothing) continue;
    const { problem: _login, ...rest } = row.runner;
    row.runner = nothing ? { ...rest, problem: NOT_LOGGED_IN } : rest;
    await tx`update machine_links set runner = ${row.runner}::jsonb where machine_id = ${machine_id}`;
    await settle(tx, clock, row);
  }
}

/**
 * The hub's `forgetIfRevoked`: true when link `linkId` is still the machine's but its node key is gone, removed
 * since its hello, so the link ends. With its machine record gone too, what its link wrote since is forgotten
 * again (the machines area's forget). Its holder runs this at the link's next heartbeat, and at once when the
 * removal tells it (links.ts `onRemoved`).
 */
export async function forgetRevoked(tx: Tx, clock: Clock, machineId: string, linkId: number): Promise<boolean> {
  const row = await locked(tx, machineId);
  if (!row || Number(row.link_id) !== linkId || row.connection_id === null || (await nodeKey(tx, machineId))) return false;
  if (await machine(tx, machineId)) await tx`update machine_links set connection_id = null where machine_id = ${machineId}`;
  else {
    await event(tx, clock, "machine.removed", machineId, `${machineId} was removed from the workspace`);
    const rows = await forget(tx, machineId);
    if (rows > 0) console.info(`node link: a removed machine's rows forgotten again machine_id=${machineId} rows=${rows}`);
    await tx`delete from machine_links where machine_id = ${machineId}`;
  }
  return true;
}

/**
 * A heartbeat of link `linkId`: its load and what keeps the machine busy, the disk guard and the usage soft brake
 * over them (machine.guard marks each pause and resume, the guard's line first, as a full disk outlasts a usage
 * window; machine.hosts what the node can host when it says something new), the machine's size on the team's slot
 * board when the load says a new one, and the machine seen now. `at` is the heartbeat's time on the node's clock:
 * the brake ages a usage reading by it. `replaced`: a newer link is the machine's. `revoked`: its node key is gone,
 * and the link with it.
 */
export async function heartbeat(
  tx: Tx,
  clock: Clock,
  machineId: string,
  linkId: number,
  frame: { load?: NodeLoad | null; busy?: NodeBusy | null; at?: unknown },
): Promise<"ok" | "replaced" | "revoked"> {
  const row = await locked(tx, machineId);
  if (!row || Number(row.link_id) !== linkId || row.connection_id === null) return "replaced";
  if (await forgetRevoked(tx, clock, machineId, linkId)) return "revoked";
  const load = frame.load ?? null;
  const was = row.paused;
  const hostsChanged = load?.hosts !== undefined && !Bun.deepEquals(row.load?.hosts, load.hosts);
  const why = load ? guardWhy(load, was?.guard ?? false) : undefined;
  const network = networkProblem(row.load?.network, row.github_down);
  const stored = await machine(tx, machineId);
  const name = stored?.name ?? machineId;
  const braked = load ? brakeFor(clock, load, { braked: was?.brake ?? false, ...(typeof frame.at === "string" ? { nodeAt: frame.at } : {}), name }) : undefined;
  const text = why !== undefined ? pausedText(why, name) : braked;
  const paused = text === undefined ? null : { text, guard: why !== undefined, brake: braked !== undefined };
  await tx`
    update machine_links set seen_ms = ${clock.now()}, load = ${load}::jsonb, busy = ${frame.busy ?? null}::jsonb, paused = ${paused}::jsonb
    where machine_id = ${machineId}`;
  row.load = load;
  // The board next, after the machine's own row and before any event: a start takes the board, then writes its
  // events, so a heartbeat that took the team's events counter first and the board after would deadlock with one.
  if (load) await sized(tx, clock, machineId, name, load);
  if (hostsChanged) await event(tx, clock, "machine.hosts", machineId, `${machineId} said what it can host`);
  if ((was !== null) !== (paused !== null)) {
    await event(tx, clock, "machine.guard", machineId, paused?.text ?? `New agents start again on ${name}`, { paused: !was });
    // The new agents that waited for it start now (the hub's queue hears the event).
    if (!paused) await retryDue(tx);
  }
  if (networkProblem(load?.network, row.github_down) !== network) await settle(tx, clock, row);
  const seen = await machine(tx, machineId);
  if (seen) await writeMachine(tx, { ...seen, status: row.announced === "degraded" ? "degraded" : "online", lastSeenAt: isoMs(clock.now()) });
  return "ok";
}

/**
 * What the landing scanner found of git on the machine reaching GitHub (the hub's link `githubReached`, and its work
 * area's `githubReached` over a set of its own: one column here): with no IPv4 there too, the machine is degraded
 * until either is back. True when that flipped since the last scan that found out, so of two instances' scans that
 * find the same, one hears it.
 */
export async function githubReached(tx: Tx, clock: Clock, machineId: string, reached: boolean): Promise<boolean> {
  const row = await locked(tx, machineId);
  if (!row || row.github_down === !reached) return false;
  const network = networkProblem(row.load?.network, row.github_down);
  row.github_down = !reached;
  await tx`update machine_links set github_down = ${row.github_down} where machine_id = ${machineId}`;
  if (networkProblem(row.load?.network, row.github_down) !== network) await settle(tx, clock, row);
  return true;
}

/** The scanner last found git on the machine unable to reach GitHub (the hub's work area's `githubDown`). */
export async function githubDown(tx: Tx, machineId: string): Promise<boolean> {
  const [row] = await tx<{ github_down: boolean }[]>`select github_down from machine_links where machine_id = ${machineId}`;
  return row?.github_down === true;
}

/** The node woke from sleep: kept on the machine for the status views, and logged as machine.slept. */
export async function slept(tx: Tx, clock: Clock, machineId: string, fromMs: number, toMs: number): Promise<void> {
  // Under the machine's lock, as every other writer of its row: a verdict written meanwhile isn't written over.
  await locked(tx, machineId);
  const stored = await machine(tx, machineId);
  if (!stored) return;
  await writeMachine(tx, { ...stored, lastSlept: { fromMs, toMs } });
  await event(tx, clock, "machine.slept", machineId, `${machineId} slept ${durationText(toMs - fromMs)}`, { fromMs, toMs });
}

/**
 * The machine went silent: offline, once. With `linkId`, only while that is still its link (a timer that fired as
 * a newer link came in changes nothing: that link has a timer of its own). True when it marked it.
 */
export async function markOffline(tx: Tx, clock: Clock, machineId: string, linkId?: number): Promise<boolean> {
  const row = await locked(tx, machineId);
  if (!row || (linkId !== undefined && Number(row.link_id) !== linkId)) return false;
  const stored = await machine(tx, machineId);
  if (!stored || stored.status === "offline") return false;
  await tx`
    update machine_links set connection_id = null, announced = null, runner = null, load = null, busy = null, paused = null
    where machine_id = ${machineId}`;
  await writeStatus(tx, clock, machineId, "offline");
  // No attention: a node back within minutes (a restart, an update) needs nobody. Since when, for the apps, which
  // patch the machine they hold from this event: its last heartbeat, not the time they last read it.
  await event(tx, clock, "machine.offline", machineId, `${machineId} went offline: no word from its node for ${HEARTBEAT_TIMEOUT_SECS} s`, {
    lastSeenAt: stored.lastSeenAt,
  });
  return true;
}

/**
 * The silence job's look at a machine, at most 45 s after the last: how many seconds until the next look, or
 * undefined once it is offline (the next welcome arms a new job). While its socket is open on a live instance that
 * instance's own timer rules; this is for a link whose instance died or drained and whose node never came back.
 */
export async function silence(tx: Tx, clock: Clock, machineId: string): Promise<number | undefined> {
  const row = await locked(tx, machineId);
  if (!row) return undefined;
  if (await holder(tx, machineId)) return HEARTBEAT_TIMEOUT_SECS;
  const left = Number(row.seen_ms) + HEARTBEAT_TIMEOUT_SECS * 1000 - clock.now();
  if (left > 0) return Math.ceil(left / 1000);
  await markOffline(tx, clock, machineId);
  return undefined;
}

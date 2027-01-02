// The MCP servers fleetd gives its agents (the hub's hub/mcp_servers/index.ts): one `mcp_servers` row per server (a
// global one's machine and project are empty) and `mcp_secret_forgets`, the secrets a node is yet to forget. A secret
// value is sealed in the app to each machine's box key; the service relays each box to its node and keeps only the
// fingerprint that node computed, per machine.
//
// What the hub kept that an instance doesn't: nothing in memory here, the rows were already all of it. Its one
// write lock, which kept a sign-in's change of a server from losing a save in between, is `for update` on the row
// (`locked`). A server's model without the database (its scopes, values, session config and canonical form) is the
// package's (fleetd/hub/mcp_servers/model), and so is `sortedValue`.
//
// `serversFor` reads the global servers and the project's own; a repo checkout another project holds (the hub's
// `holders`) is the projects area's.
import { createHash } from "node:crypto";
import type { McpScope, McpServer, ProjectRef } from "fleetd/contracts";
import { isCustom, leadAsking, sortedValue } from "fleetd/hub/integrations/policy";
import { anyRole, canonical, forBot, forSession, isOauthToken, type LeadMcpSet, type McpSecretScope, type McpSessionConfig, type McpSessionServer, scopeKey, valuesOf } from "fleetd/hub/mcp_servers/model";
import type { AskingServer } from "fleetd/shared/sessions";
import type { Tx } from "../area.ts";
import { shownIn } from "../tailnet/destination.ts";

export {
  canonical,
  forBot,
  forSession,
  isOauthToken,
  type LeadMcpSet,
  MCP_SERVERS_MAX,
  type McpField,
  type McpSecretScope,
  type McpSessionConfig,
  type McpSessionServer,
  type McpSessionValue,
  OAUTH_HEADER,
  oneSwitch,
  onTailnet,
  scopeKey,
  secretScope,
  secretsMissingOn,
  signedIn,
  transportOf,
  valuesOf,
} from "fleetd/hub/mcp_servers/model";

type Row = { data: McpServer | null };
const servers = (rows: Row[]) => rows.map((r) => r.data).filter((s): s is McpServer => s !== null && typeof s === "object");

/** A scope's servers, by name. */
export async function list(tx: Tx, scope: McpScope): Promise<McpServer[]> {
  const [m, p] = scopeKey(scope);
  return servers(await tx<Row[]>`select data from mcp_servers where machine_id = ${m} and project_id = ${p} order by name`);
}

export async function count(tx: Tx, scope: McpScope): Promise<number> {
  const [m, p] = scopeKey(scope);
  const [row] = await tx<{ n: string }[]>`select count(*) as n from mcp_servers where machine_id = ${m} and project_id = ${p}`;
  return Number(row?.n ?? 0);
}

/** One server; `lock` holds its row until the transaction ends, as the hub's write lock did. */
export async function get(tx: Tx, scope: McpScope, name: string, lock = false): Promise<McpServer | undefined> {
  const [m, p] = scopeKey(scope);
  const rows = lock
    ? await tx<Row[]>`select data from mcp_servers where machine_id = ${m} and project_id = ${p} and name = ${name} for update`
    : await tx<Row[]>`select data from mcp_servers where machine_id = ${m} and project_id = ${p} and name = ${name}`;
  return servers(rows)[0];
}

export async function put(tx: Tx, s: McpServer): Promise<void> {
  const [m, p] = scopeKey(s.scope);
  const data = canonical(s);
  await tx`insert into mcp_servers (machine_id, project_id, name, data) values (${m}, ${p}, ${s.name}, ${data}::jsonb)
    on conflict (team_id, machine_id, project_id, name) do update set data = excluded.data`;
}

export async function remove(tx: Tx, scope: McpScope, name: string): Promise<boolean> {
  const [m, p] = scopeKey(scope);
  const rows = await tx`delete from mcp_servers where machine_id = ${m} and project_id = ${p} and name = ${name} returning name`;
  return rows.length > 0;
}

/** Every bot's own servers of that name (none of the team's), locked with `lock`: the carry-over of their sign-ins. */
export async function perBot(tx: Tx, name: string, lock = true): Promise<McpServer[]> {
  return lock
    ? servers(await tx<Row[]>`select data from mcp_servers where machine_id != '' and name = ${name} order by machine_id, project_id for update`)
    : servers(await tx<Row[]>`select data from mcp_servers where machine_id != '' and name = ${name} order by machine_id, project_id`);
}

/**
 * Every bot's own servers, by machine, bot and name.
 * Only what the asker sees: the list of them all; the sync of their values, which needs each, runs as the system.
 */
export async function botServers(tx: Tx): Promise<McpServer[]> {
  return servers(await tx<Row[]>`select data from mcp_servers where machine_id != '' order by machine_id, project_id, name`);
}

/** Every server: the workspace's, then the bots' as `botServers` has them. */
export async function every(tx: Tx): Promise<McpServer[]> {
  return servers(await tx<Row[]>`select data from mcp_servers order by machine_id, project_id, name`);
}

/** The team's bots: where a line for the team's sign-in is said. */
export async function bots(tx: Tx): Promise<ProjectRef[]> {
  const rows = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from projects order by machine_id, project_id`;
  return rows.map((r) => ({ machineId: r.machine_id, projectId: r.project_id }));
}

/** Changes the server's row under its lock, so a save in between isn't lost; the server as it is now. */
export async function update(tx: Tx, scope: McpScope, name: string, change: (s: McpServer) => void): Promise<McpServer | undefined> {
  const s = await get(tx, scope, name, true);
  if (!s) return undefined;
  change(s);
  await put(tx, s);
  return s;
}

/** The secrets a node is yet to forget for a server the service no longer has: machine, where it keeps them, server. */
export async function forgets(tx: Tx): Promise<[string, McpSecretScope, string][]> {
  const rows = await tx<{ machine_id: string; project_id: string; name: string }[]>`select machine_id, project_id, name from mcp_secret_forgets order by machine_id, project_id, name`;
  return rows.map((r): [string, McpSecretScope, string] => [r.machine_id, r.project_id === "" ? { kind: "global" } : { kind: "project", projectId: r.project_id }, r.name]);
}

/** Queues a machine's secrets of a removed server, for the forgets job to hand its node once it is online. */
export async function queueForget(tx: Tx, machineId: string, scope: McpSecretScope, name: string): Promise<void> {
  const p = scope.kind === "global" ? "" : scope.projectId;
  await tx`insert into mcp_secret_forgets (machine_id, project_id, name) values (${machineId}, ${p}, ${name}) on conflict do nothing`;
}

/** The node forgot them. */
export async function forgot(tx: Tx, machineId: string, scope: McpSecretScope, name: string): Promise<void> {
  const p = scope.kind === "global" ? "" : scope.projectId;
  await tx`delete from mcp_secret_forgets where machine_id = ${machineId} and project_id = ${p} and name = ${name}`;
}

/** The servers a project's sessions are configured from, by name: the global ones, and the project's own over them. */
export async function serversFor(tx: Tx, r: ProjectRef): Promise<McpServer[]> {
  return serversIn([...(await list(tx, { kind: "global" })), ...(await list(tx, { kind: "project", machineId: r.machineId, projectId: r.projectId }))], r);
}

/** `serversFor` among servers already read: of all the workspace's (`every`), one read for however many bots. */
export function serversIn(all: readonly McpServer[], r: ProjectRef): McpServer[] {
  const by = new Map<string, McpServer>();
  for (const s of all) if (s.scope.kind === "global") by.set(s.name, s);
  for (const s of all) if (s.scope.kind === "project" && s.scope.machineId === r.machineId && s.scope.projectId === r.projectId) by.set(s.name, s);
  return [...by.keys()].sort().map((k) => by.get(k) as McpServer);
}

/** The team's tailnet suffix while its Tailscale gateway shows one: a short MagicDNS name under it is a tailnet host. */
export async function tailnetSuffix(tx: Tx): Promise<string | undefined> {
  return (await shownIn(tx)).suffix;
}

/** What a session of the project gets: `serversFor`'s enabled ones with a role and for this bot, whose secrets are on its
 * machine, and the MCP servers of its machine's own claude setup, as claude gives them anyway (no switch for them).
 * `on`: the machine the session runs on when that isn't the bot's own, an agent of it on fleetd's computers (the hosted
 * machine): its bot's servers whose secrets are there.
 * `asking`: the custom connections among them, for a bot whose "Ask me before it acts" is Always or When unsure: what
 * its writers and reviewers leave to its lead (the hub's `sessionConfig`). The setting is
 * read only for a bot with one, and on Never the key is absent, so such a session's launch is what it always was.
 * `bot`: whose setting that is when `r` isn't the bot, an agent's checkout of another repo of its bot: a checkout has
 * no setting of its own, and one that was a bot once may keep that bot's.
 * `mail`: an agent on work a new mail started, which gets fleetd's own Google connection and no other: that one sends
 * nothing for it (../google/call.ts), and what another one does is only its own to say. */
export async function sessionConfig(tx: Tx, r: ProjectRef, on = r.machineId, bot = r, mail = false): Promise<McpSessionConfig> {
  const suffix = await tailnetSuffix(tx);
  const custom: string[] = [];
  const servers: McpSessionServer[] = [];
  for (const s of await serversFor(tx, r)) {
    if (!s.enabled || !anyRole(s) || !forBot(s, r) || (mail && s.provider === undefined)) continue;
    const session = forSession(s, on, suffix);
    if (!session) continue;
    servers.push(session);
    if (isCustom(s)) custom.push(s.name);
  }
  // Imported lazily because the projects area reaches this module as it loads.
  const asking = custom.length > 0 && (await (await import("../projects/project_lead.ts")).approvalsOf(tx, bot)).mode !== "yolo";
  return { userServers: !mail, servers, ...(asking ? { asking: custom } : {}) };
}

/**
 * A lead's connections as its launch names them (`SessionLaunch.asking`, the hub's `leadAsking`), for a bot whose "Ask
 * me before it acts" is Always or When unsure: every one its lead has, with what its calls are judged by. Its claude
 * is told to ask for each one's every tool, above whatever a settings file in its folder allows, and the calls that
 * don't ask are answered where they are asked for. None on Never, so such a lead's launch is what it always was, but
 * for a bot with one of its own servers that hears of new mail or has work open that one started: that work sends
 * nothing on Never either (../leads/mail_turn.ts). The setting is read only for a bot with a connection.
 */
export async function leadAsks(tx: Tx, r: ProjectRef): Promise<AskingServer[]> {
  const all = leadAsking((await serversFor(tx, r)).filter((s) => forBot(s, r)));
  if (all.length === 0) return [];
  // Imported lazily because the projects area reaches this module as it loads.
  if ((await (await import("../projects/project_lead.ts")).approvalsOf(tx, r)).mode !== "yolo") return all;
  // fleetd's own Google connection refuses it itself (../google/call.ts).
  if (all.every((s) => s.provider !== undefined)) return [];
  const [mail] = await tx<{ on: boolean }[]>`select exists (select 1 from automations where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ? 'mail')
    or exists (select 1 from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId} and from_mail and state = 'open') as on`;
  return mail!.on ? all : [];
}

/** A lead's servers as its session started with them (`lead_mcp`): the hub's set, and `judged`, a fingerprint of the
 * connections its launch named as asking (`leadAsks`) with what their calls are judged by. A lead answers a read from
 * what its launch said, so a tool no longer marked as one reaches it by a fresh start, as a changed connection does.
 * `agents`: the Agents pick a person made for its bot, which its prompt names (../projects/picks.ts `agentsPin`), so
 * another pick reaches it the same way; absent on Auto. */
export type LeadSet = LeadMcpSet & { judged?: string; agents?: string };

/** What a lead's session of the project gets: each lead server as a fingerprint of what the node writes for it, and,
 * for a bot that asks, the connections its claude is told to ask for (`asking`, `judged`): absent on Never and for a
 * lead with no connection, so a change of the setting starts a lead with one afresh, once, with the other rules.
 * `asking`: what `leadAsks` just said, at a lead's launch, which names the same ones (../leads/start.ts). */
export async function leadSet(tx: Tx, r: ProjectRef, asking?: AskingServer[]): Promise<LeadSet> {
  const out: Record<string, string> = {};
  const accounts: Record<string, string> = {};
  const suffix = await tailnetSuffix(tx);
  for (const s of (await serversFor(tx, r)).filter((s) => s.enabled && s.roles.lead && forBot(s, r))) {
    const session = forSession(s, r.machineId, suffix);
    if (!session) continue;
    // A replaced key is a new value on the node; a renewed OAuth token isn't a change.
    const keys = valuesOf(s)
      .filter(([f, v]) => !isOauthToken(s, f, v))
      .map(([, v]) => (v.sealedOn ?? []).find((k) => k.machineId === r.machineId))
      .filter((k) => k !== undefined)
      .map((k) => k.fingerprint);
    // A server that signs in counts its relay (`oauth`), so a lead that started before it reached it through one
    // starts afresh once and is relayed from then on.
    const what = { secrets: session.secrets, transport: session.transport, env: session.env, headers: session.headers, keys, ...(session.oauth ? { oauth: true } : {}) };
    out[s.name] = createHash("sha256").update(JSON.stringify(sortedValue(what))).digest("hex");
    if (session.account !== undefined) accounts[s.name] = session.account;
  }
  asking ??= await leadAsks(tx, r);
  const judged = asking.length ? { asking: asking.map((s) => s.name), judged: createHash("sha256").update(JSON.stringify(sortedValue(asking))).digest("hex") } : {};
  return { userServers: true, servers: out, ...judged, ...(Object.keys(accounts).length ? { accounts } : {}) };
}

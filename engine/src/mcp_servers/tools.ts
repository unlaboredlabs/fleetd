// The MCP server tools and `mcp_oauth_start` (the hub's hub/mcp_servers/tools.ts and hub/mcp_oauth/tools.ts), with
// their checks and words. Saving a server relays each secret's boxes to the nodes they were sealed to and records the
// fingerprints they answer; the boxes are never stored, logged or returned.
//
// What changes in the service: a tool that waits on a machine or on another service (`mcp_server_set`,
// `mcp_server_remove`, `mcp_server_test`, `mcp_oauth_start`) holds no transaction while it waits. It reads in one
// short transaction, calls out, and writes in another, reading the server again under its row's lock, as the hub
// read it again after its nodes answered. A secret a node didn't forget because it was offline is queued in
// `mcp_secret_forgets` for the forgets job, where the hub left it on the node unused.
import type { McpScope, McpSealedOn, McpServer, McpServerSetInput, McpServersGetInput, McpTestResult, McpValue, McpValueSet, ProjectRef } from "fleetd/contracts";
import { toolPolicy } from "fleetd/hub/integrations/policy";
import { CAP_MCP_SERVERS, CAP_ONE_LEAD_MODE, checkInput, checkScope, mayAddPlain, mayChange, mayConnect, notFound, optionalSignIn, sameTransport, signsInOnly } from "fleetd/hub/mcp_servers/rules";
import { keptVaultValue, vaultProblem } from "fleetd/hub/mcp_servers/vault_values";
import type { ItemRow } from "fleetd/hub/vault/item";
import { isoMs } from "fleetd/hub/store/time";
import { NeedsHttps } from "fleetd/hub/mcp_oauth/flow";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, allows, allowsEverywhere, type Call, projectExists, requireRole, type Service, together, type Tx } from "../area.ts";
import * as googleAccounts from "../google/store.ts";
import { isGoogle } from "../google/server.ts";
import * as google from "../google/settings.ts";
import { settleEveryBot } from "../leads/connects.ts";
import { callsAs } from "../plugs/own.ts";
import { countRoom, wakeErasures } from "../plugs/sign_in.ts";
import { projectsList } from "../projects/store.ts";
import { canShow, viewer } from "../vault/access.ts";
import { get as vaultItem } from "../vault/store.ts";
import { discover, offersSignIn } from "./oauth.ts";
import { checkPasted, keepPasted } from "./pasted.ts";
import { ports, text } from "./ports.ts";
import * as signIn from "./sign_in.ts";
import * as tests from "./tests.ts";
import { ensureVaultSync, syncVault } from "./vault_sync.ts";
import {
  botServers,
  count,
  forgot as forgotten,
  forgets,
  forSession,
  get,
  isOauthToken,
  list,
  type McpField,
  type McpSecretScope,
  type McpSessionServer,
  MCP_SERVERS_MAX,
  OAUTH_HEADER,
  oneSwitch,
  onTailnet,
  put,
  queueForget,
  remove,
  secretScope,
  secretsMissingOn,
  signedIn,
  tailnetSuffix,
  valuesOf,
} from "./store.ts";

export const FORGETS_JOB = "mcp_servers.forgets";
const FORGETS_EVERY_SECONDS = 60;

export async function projectOf(tx: Tx, scope: McpScope): Promise<ProjectRef | undefined> {
  if (scope.kind !== "project") return undefined;
  const r = { machineId: scope.machineId, projectId: scope.projectId };
  if (!(await projectExists(tx, r))) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, `Call project_get with machineId ${r.machineId} and no projectId.`);
  return r;
}

/** The refusal for a machine that isn't linked, in the hub's words. */
const offline = (m: string) => new ToolError("machine_offline", `Machine ${m} is offline.`, `Start the node on ${m} or check its network, then retry.`);

/** The node can take MCP calls: online and new enough. */
export async function nodeReady(service: Service, team: string, m: string): Promise<void> {
  const { machines } = ports(service);
  if (!(await machines.linked(team, m))) throw offline(m);
  if (!(await machines.can(team, m, CAP_MCP_SERVERS))) throw new ToolError("invalid", `fleetd on ${m} is too old to run MCP servers.`, `Update fleetd on ${m}, then try again.`);
}

const ready = async (service: Service, team: string, m: string) => {
  const { machines } = ports(service);
  return (await machines.linked(team, m)) && (await machines.can(team, m, CAP_MCP_SERVERS));
};

const byMachine = (a: { machineId: string }, b: { machineId: string }) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0);

type Ctx = Omit<Call, "tx">;

export async function serversGet(call: Call, input: McpServersGetInput) {
  const servers = await serversOf(call, input);
  return { ...servers, google: await google.state(call.tx, call.service, call.team) };
}

async function serversOf({ tx, caller }: Call, input: McpServersGetInput) {
  if (input.allProjects === true) {
    if (input.project !== undefined) throw new ToolError("invalid", "Pass either project or allProjects, not both.");
    requireRole(caller, "read");
    const [global, bots] = await together(list(tx, { kind: "global" }), botServers(tx));
    const shown = new Set<string>();
    if (bots.length) {
      for (const bot of await projectsList(tx, { shown: true })) {
        if (bot.archivedAt === undefined && allows(caller, "read", bot.machineId)) shown.add(`${bot.machineId}\0${bot.projectId}`);
      }
    }
    const own = bots.filter(({ scope }) => scope.kind === "project" && shown.has(`${scope.machineId}\0${scope.projectId}`));
    const tested = await tests.withTests(tx, [...global, ...own]);
    return { global: tested.slice(0, global.length), project: [], projects: tested.slice(global.length) };
  }
  if (input.project === undefined) {
    requireRole(caller, "read");
    return { global: await tests.withTests(tx, await list(tx, { kind: "global" })), project: [] };
  }
  requireRole(caller, "read", input.project.machineId);
  const scope: McpScope = { kind: "project", machineId: input.project.machineId, projectId: input.project.projectId };
  const [exists, projectRows, globalRows] = await together(projectExists(tx, input.project), list(tx, scope), list(tx, { kind: "global" }));
  if (!exists) {
    throw new ToolError("not_found", `No bot ${input.project.projectId} on ${input.project.machineId}.`, `Call project_get with machineId ${input.project.machineId} and no projectId.`);
  }
  // Each with its last Test's failure while it stands: the apps show it as not working (./tests.ts).
  const [global, project] = await together(tests.withTests(tx, globalRows), tests.withTests(tx, projectRows));
  return { global, project };
}

/** The server, or for a bot's that moved to the team when it signed in, the team's of that name: an app that
 * still shows it as the bot's reaches it. */
export async function teamOr(tx: Tx, scope: McpScope, name: string): Promise<McpServer | undefined> {
  const own = await get(tx, scope, name);
  if (own || scope.kind === "global") return own;
  const team = await get(tx, { kind: "global" }, name);
  return team?.oauth !== undefined ? team : undefined;
}

export async function serverSet({ team, caller, service, ...rest }: Ctx, input: McpServerSetInput) {
  const googles = await google.save({ team, caller, service, ...rest }, input);
  if (googles) return { server: googles, next: "Agents started from now on get it; a running agent gets it at its next start, after its next message." };
  const { db, clock } = service;
  const { machines } = ports(service);
  const asked = checkScope(input.scope);
  // A bot's save of a server whose sign-in moved it to the team (an app's second save after Sign in) is the team's:
  // a bot copy with no sign-in would hide the team's from that bot.
  const moved = asked.kind === "project" && signsInOnly(input) ? await db.transaction(team, (tx) => teamOr(tx, asked, input.name)) : undefined;
  const scope = moved && sameTransport(moved.transport, input.transport) ? moved.scope : asked;
  if (scope !== asked) input = { ...input, scope };
  // A URL with no key saved for the team is asked whether it signs in. One that asks (MCP's OAuth) is a service the
  // team signs in to, connected once for every bot by any person; one that asks no one is a plain server,
  // which reaches every bot's agents as it is, so it is the admins' like any team server.
  const keyless = scope.kind === "global" && signsInOnly(input);
  const existing = keyless ? await db.transaction(team, (tx) => get(tx, scope, input.name)) : undefined;
  const typedToken = (input.headers ?? []).some((v) => v.name.toLowerCase() === OAUTH_HEADER.toLowerCase());
  const keepsSignIn = existing?.oauth !== undefined && !typedToken && sameTransport(existing.transport, input.transport);
  const knocked = keyless && !keepsSignIn && !typedToken && !hasKey(input);
  let asks: McpServer["oauth"];
  if (knocked) {
    if (caller.kind !== "human" || caller.person === undefined) mayChange(caller, scope);
    checkInput(input);
    asks = await offered(service, team, input.transport);
  }
  const teamSignIn = keyless && (keepsSignIn || asks !== undefined);
  if (teamSignIn && (existing === undefined || existing.oauth !== undefined || existing.connectedBy !== undefined)) mayConnect(caller, existing);
  // A kept Authorization is a key already saved, not a server that asks no one: refused as any team server is.
  else if (keyless && !teamSignIn && !hasKey(input)) mayAddPlain(caller, input.transport);
  else mayChange(caller, scope);
  checkInput(input);
  const read = await db.transaction(team, async (tx) => {
    const project = await projectOf(tx, scope);
    // The vault items its values name, as they are now: a value whose item it may not use is refused.
    const items = new Map<string, ItemRow | undefined>();
    for (const v of [...(input.env ?? []), ...(input.headers ?? [])]) if (v.kind === "vault" && !items.has(v.itemId)) items.set(v.itemId, await vaultItem(tx, v.itemId));
    await checkPasted(tx, service, caller, scope, input.name, input.env, input.headers);
    // Who asks, as the vault reads them when a value is to be shown.
    return { project, before: await get(tx, scope, input.name), n: await count(tx, scope), items, asks: items.size > 0 ? await viewer(tx, caller) : undefined };
  });
  const { project, before, items } = read;
  // What a machine holds for a server stays with the address or command it was saved for: a save that changes either
  // keeps nothing of it, so each value is typed, pasted, picked or signed in to again.
  const same = before !== undefined && sameTransport(before.transport, input.transport) ? before : undefined;
  const secretIn = (s: McpServer | undefined, field: McpField, name: string): McpValue | undefined => (s ? valuesOf(s).find(([f, v]) => f === field && v.name === name && v.kind === "secret")?.[1] : undefined);
  const savedSecret = (field: McpField, name: string): McpValue | undefined => secretIn(same, field, name);
  // A vault value saved before from the same item, which its machines keep until the sync seals it again.
  const savedVault = (field: McpField, v: McpValueSet): McpValue | undefined =>
    v.kind !== "vault" || !same
      ? undefined
      : valuesOf(same).find(([f, x]) => f === field && x.name === v.name && x.kind === "vault" && x.itemId === v.itemId && x.prefix === (v.prefix || undefined) && x.field === v.field)?.[1];
  // Any non-plain value saved before under (field, name): kept on nodes during a paste until syncVault replaces it, so
  // a vault refusal or failure can never strip a working token from its machines.
  const savedNonPlain = (field: McpField, name: string): McpValue | undefined =>
    same ? valuesOf(same).find(([f, x]) => f === field && x.name === name && x.kind !== "plain")?.[1] : undefined;
  // A command reads its variables too: one added, changed or dropped can send what the others hold elsewhere. So a
  // save that touches a command's variables keeps a secret only for an admin, and a login only for whoever may give it.
  const asSaved = (v: McpValueSet): boolean =>
    v.kind === "keep"
      ? savedSecret("env", v.name) !== undefined
      : v.kind === "vault"
        ? savedVault("env", v) !== undefined
        : v.kind === "plain" && (same?.env ?? []).some((x) => x.kind === "plain" && x.name === v.name && x.value === v.value);
  const steady = same !== undefined && (same.transport.type !== "stdio" || ((input.env ?? []).length === (same.env ?? []).length && (input.env ?? []).every(asSaved)));
  for (const field of ["env", "header"] as const) {
    for (const v of field === "env" ? (input.env ?? []) : (input.headers ?? [])) {
      if (v.kind === "keep") {
        const saved = secretIn(before, field, v.name);
        if (!saved || !before) throw new ToolError("invalid", `${v.name} has no saved secret to keep.`, "Type its value.");
        if (same && (steady || allowsEverywhere(caller, "admin"))) continue;
        if (same) throw new ToolError("forbidden", `${v.name} stays with the variables it was saved with: only an admin changes one and keeps it.`, "Paste its value again, or ask an admin.");
        const what = before.transport.type === "stdio" ? "command" : "address";
        throw new ToolError(
          "invalid",
          `${v.name} stays with the ${what} it was saved for: a new ${what} doesn't get it.`,
          isOauthToken(before, field, saved) ? "Sign in again at the new address." : "Paste its value again.",
        );
      }
      if (v.kind !== "vault") continue;
      const item = items.get(v.itemId);
      const problem = vaultProblem(scope, item, v.field);
      if (problem !== undefined) throw new ToolError("invalid", `${v.name}: ${problem}`);
      // A team login goes to a server from whoever may show its password, its maker or an admin (../vault/access.ts
      // `canShow`); one the server holds already, for this address or command and its variables, stays through
      // anyone's save.
      const holds = savedVault(field, v) !== undefined;
      if (item?.kind === "login" && !(holds && steady) && !(read.asks && canShow(read.asks, item))) {
        if (holds) throw new ToolError("forbidden", `${v.name}: ${item.label} was added to the vault by someone else: only they or an admin change the variables of a server that has it.`, "Ask them or an admin.");
        throw new ToolError("forbidden", `${v.name}: ${item.label} was added to the vault by someone else: only they or an admin give it to a server.`, "Ask them or an admin, or paste a value of your own.");
      }
    }
  }
  if (input.integration && !project && !teamSignIn) {
    // A project's lead is what asks before a tool runs, so an integration belongs to one project.
    throw new ToolError("invalid", "An integration asks you before its tools send anything, which only a bot's lead does.", "Add it in one bot's settings: its lead asks you before each send.");
  }
  if (project && input.integration && project.machineId !== RUNNER_ID && !(await machines.can(team, project.machineId, CAP_ONE_LEAD_MODE))) {
    // Leads on fleetd's computers ask (../leads/start.ts); a linked node's do from this ability on.
    throw new ToolError("invalid", `${project.machineId}'s node is too old for its lead to ask before a send.`, `Run fleetd update on ${project.machineId}, then add it again.`);
  }
  if (!before && read.n >= MCP_SERVERS_MAX) {
    const place = scope.kind === "global" ? "for every bot" : "in this bot";
    throw new ToolError("invalid", `There are already ${MCP_SERVERS_MAX} MCP servers ${place}, the most fleetd takes.`, "Remove one first.");
  }
  if (!before) await db.transaction(team, (tx) => countRoom(tx, "mcp_servers"));
  // A server signed in with OAuth keeps its sign-in through a save that leaves its URL and its Authorization header
  // alone; a new URL, or a typed Authorization, ends it.
  const hadSignIn = before?.oauth !== undefined;
  const signsIn = hadSignIn && !typedToken && sameTransport(before.transport, input.transport);
  const env: McpValueSet[] = [...(input.env ?? [])];
  const headers: McpValueSet[] = [...(input.headers ?? [])];
  if (signsIn && savedSecret("header", OAUTH_HEADER)) headers.push({ kind: "keep", name: OAUTH_HEADER });
  const fieldOf = (field: McpField) => (field === "env" ? env : headers);
  // Every machine that gets a node call: those the new boxes are for, and those holding this server's secrets now.
  const targets = new Set<string>();
  for (const field of ["env", "header"] as const) {
    for (const v of fieldOf(field)) {
      if (v.kind === "secret") {
        for (const x of v.sealed) {
          if (project && x.machineId !== project.machineId) {
            throw new ToolError("invalid", `${v.name} is sealed to ${x.machineId}, but the bot's machine is ${project.machineId}.`, "Seal a bot server's secrets to its own machine.");
          }
          targets.add(x.machineId);
        }
      }
    }
  }
  if (before) for (const [, v] of valuesOf(before)) for (const x of v.sealedOn ?? []) targets.add(x.machineId);
  if (project && targets.size > 0) await nodeReady(service, team, project.machineId);
  // A new URL with no values of its own that offers OAuth is saved as signed out, so the app offers Sign in before any Test.
  // Asked before any machine is: a save that is refused must leave them what they hold.
  const offer = signsIn || typedToken || hasKey(input) ? undefined : knocked ? asks : await offered(service, team, input.transport);
  const held = new Map<string, McpSealedOn[]>();
  const reached = new Set<string>();
  const problems: string[] = [];
  const sScope = secretScope(scope);
  for (const m of [...targets].sort()) {
    try {
      await nodeReady(service, team, m);
    } catch (e) {
      problems.push((e as Error).message);
      continue;
    }
    const setList: { field: McpField; name: string; sealed: string }[] = [];
    const keep: { field: McpField; name: string }[] = [];
    for (const field of ["env", "header"] as const) {
      for (const v of fieldOf(field)) {
        if (v.kind === "secret") {
          const x = v.sealed.find((y) => y.machineId === m);
          if (x) setList.push({ field, name: v.name, sealed: x.sealed });
        } else if (v.kind === "keep" && (savedSecret(field, v.name)?.sealedOn ?? []).some((y) => y.machineId === m)) {
          keep.push({ field, name: v.name });
        } else if (v.kind === "vault" && (savedVault(field, v)?.sealedOn ?? []).some((y) => y.machineId === m)) {
          keep.push({ field, name: v.name });
        } else if (v.kind === "paste" && (savedNonPlain(field, v.name)?.sealedOn ?? []).some((y) => y.machineId === m)) {
          keep.push({ field, name: v.name });
        }
      }
    }
    try {
      const out = await machines.sessionCall(team, m, { op: "mcp_secrets", scope: sScope, server: input.name, set: setList, keep });
      reached.add(m);
      for (const saved of (out.secrets as { field: McpField; name: string; fingerprint: string }[] | undefined) ?? []) {
        const k = `${saved.field}\u0000${saved.name}`;
        held.set(k, [...(held.get(k) ?? []), { machineId: m, fingerprint: saved.fingerprint }]);
      }
    } catch (e) {
      // A project server's machine is the only one: all or nothing.
      if (project) throw e;
      problems.push(`${m}: ${(e as Error).message}`);
    }
  }
  const values = (field: McpField, list: McpValueSet[], allItems: Map<string, ItemRow | undefined>, pasted: Set<string>): McpValue[] =>
    list.map((v): McpValue => {
      if (v.kind === "plain") return { name: v.name, kind: "plain", value: v.value };
      if (v.kind === "vault") {
        // What a machine kept of the same item (or of a value being replaced by a paste); syncVault seals the rest.
        const saved = pasted.has(v.name) ? savedNonPlain(field, v.name) : savedVault(field, v);
        const sealedOn = saved ? [...(held.get(`${field}\u0000${v.name}`) ?? []), ...(saved.sealedOn ?? []).filter((x) => !reached.has(x.machineId))] : [];
        return keptVaultValue(v, allItems.get(v.itemId), sealedOn.sort(byMachine), undefined);
      }
      const sealedOn = [...(held.get(`${field}\u0000${v.name}`) ?? [])];
      // A kept secret stays recorded on a machine this save didn't reach: its node still has it.
      if (v.kind === "keep") {
        const saved = savedSecret(field, v.name);
        if (saved) sealedOn.push(...(saved.sealedOn ?? []).filter((x) => !reached.has(x.machineId)));
      }
      sealedOn.sort(byMachine);
      return { name: v.name, kind: "secret", ...(sealedOn.length > 0 ? { sealedOn } : {}) };
    });
  const ids = project ? [project.machineId] : await machines.ids(team);
  const { saved: put_, revoke } = await db.transaction(team, async (tx) => {
    // A value pasted in the form goes into the team vault here, atomically with the server row: from here on it is
    // that item's vault value, as if the person had picked it.
    const pastedEnv = await keepPasted(tx, service, caller, scope, input.name, "env", env);
    const pastedHeaders = await keepPasted(tx, service, caller, scope, input.name, "header", headers);
    const allItems = new Map(items);
    for (const [id, row] of [...pastedEnv.items, ...pastedHeaders.items]) allItems.set(id, row);
    // Read again under its lock: a renewal may have changed the sign-in while the nodes answered.
    const now = await get(tx, scope, input.name, true);
    const kept = signsIn ? now?.oauth : offer;
    // The person who connected a team sign-in, kept through later saves.
    const connectedBy = !teamSignIn ? undefined : now ? now.connectedBy : caller.person?.personId;
    const server: McpServer = {
      scope,
      name: input.name,
      ...oneSwitch(input.roles, input.enabled),
      transport: input.transport,
      env: values("env", pastedEnv.list, allItems, pastedEnv.pasted),
      headers: values("header", pastedHeaders.list, allItems, pastedHeaders.pasted),
      ...(input.integration ? { integration: input.integration } : {}),
      ...(kept ? { oauth: kept } : {}),
      ...(connectedBy !== undefined ? { connectedBy } : {}),
      ...(scope.kind === "global" && input.projects !== undefined ? { projects: input.projects } : {}),
      updatedAt: isoMs(clock.now()),
    };
    await put(tx, server);
    // Saved again, it is untested, as a new server is: a Test that failed before no longer stands.
    await tests.forget(tx, scope, input.name);
    if (valuesOf(server).some(([, v]) => v.kind === "vault")) await ensureVaultSync(tx);
    const revoke = hadSignIn && !signsIn ? await signIn.forget(tx, service, scope, input.name) : undefined;
    // Turned on, or given to a bot whose chat asks for it.
    await settleEveryBot(tx, service);
    return { saved: (await get(tx, scope, input.name)) ?? server, revoke };
  });
  await signIn.revokeLater(service, team, revoke);
  const saved = await syncVault(service, team, put_);
  const missingOn = ids.filter((m) => secretsMissingOn(saved, m).length > 0);
  let next = "Agents started from now on get it; a running agent gets it at its next start, after its next message.";
  if (missingOn.length > 0) next = `${next} Its secrets aren't on ${missingOn.join(", ")}, whose agents go without it until it is saved again while they are online.`;
  if (problems.length > 0) next = `${next} ${problems.join(" ")}`;
  return { server: saved, ...(missingOn.length > 0 ? { missingOn } : {}), next };
}

export async function serverRemove({ team, caller, service }: Ctx, input: { scope: McpScope; name: string }) {
  const scope = checkScope(input.scope);
  const { before, revoke } = await service.db.transaction(team, async (tx) => {
    const before = await get(tx, scope, input.name, true);
    // The team's signed-in server is its connector's or an admin's to disconnect; anything else as before.
    if (scope.kind === "global" && before?.oauth !== undefined) mayConnect(caller, before);
    else mayChange(caller, scope);
    if (!before) throw notFound(scope, input.name);
    await remove(tx, scope, input.name);
    // A Google connection's account at Composio goes with it: its rows here now, revoked and deleted there at once after.
    if (scope.kind === "global" && isGoogle(before)) await googleAccounts.disconnect(tx, input.name);
    await tests.forget(tx, scope, input.name);
    const revoke = before.oauth ? await signIn.forget(tx, service, scope, input.name) : undefined;
    await signIn.removed(tx, service, scope, input.name);
    return { before, revoke };
  });
  await signIn.revokeLater(service, team, revoke);
  if (isGoogle(before)) wakeErasures(service);
  // Each node holding its secrets forgets them; one offline is queued, and forgets them once it is back.
  const holders = [...new Set(valuesOf(before).flatMap(([, v]) => (v.sealedOn ?? []).map((x) => x.machineId)))].sort();
  const left: string[] = [];
  for (const m of holders) {
    try {
      if (!(await ready(service, team, m))) throw offline(m);
      await ports(service).machines.sessionCall(team, m, { op: "mcp_secrets", scope: secretScope(scope), server: input.name, set: [], keep: [] });
    } catch (e) {
      console.warn(`MCP secrets of a removed server not forgotten on a machine yet: ${(e as Error).message}`);
      left.push(m);
    }
  }
  if (left.length > 0) {
    await service.db.transaction(team, async (tx) => {
      for (const m of left) await queueForget(tx, m, secretScope(scope), input.name);
      await ensureForgets(tx);
    });
  }
  return { ok: true as const, next: "Agents started from now on go without it; a running agent keeps it until its next start." };
}

/** The forgets job, once per team: it repeats while secrets wait to be forgotten. Whoever queues one calls it. */
export async function ensureForgets(tx: Tx): Promise<void> {
  const [found] = await tx`select 1 from jobs where kind = ${FORGETS_JOB} limit 1`;
  if (!found) await addJob(tx, FORGETS_JOB, {}, FORGETS_EVERY_SECONDS);
}

/**
 * The forgets job, quick inside its transaction: starts `deliverForgets` for what is queued and comes again in a
 * minute while anything is. The node calls run after the job's transaction, holding none.
 */
export async function forgetQueued(tx: Tx, service: Service, team: string): Promise<void> {
  const queued = await forgets(tx);
  if (queued.length === 0) return;
  void deliverForgets(service, team, queued);
  await addJob(tx, FORGETS_JOB, {}, FORGETS_EVERY_SECONDS);
}

/** Has each online node forget the secrets queued for it; one offline, or too old, is asked again next round. */
async function deliverForgets(service: Service, team: string, queued: [string, McpSecretScope, string][]): Promise<void> {
  for (const [m, scope, name] of queued) {
    try {
      if (!(await ready(service, team, m))) continue;
      await ports(service).machines.sessionCall(team, m, { op: "mcp_secrets", scope, server: name, set: [], keep: [] });
      await service.db.transaction(team, (tx) => forgotten(tx, m, scope, name));
    } catch (e) {
      console.warn(`MCP secrets not forgotten on a machine yet: ${(e as Error).message}`);
    }
  }
}

export async function serverTest(ctx: Ctx, input: { scope: McpScope; name: string; machineId?: string }) {
  const out = await testOn(ctx, input);
  // What it found is kept, against the server as it was tested: one that failed shows as not working until it passes or
  // is saved again (./tests.ts).
  const { team, service } = ctx;
  await service.db.transaction(team, (tx) => tests.kept(tx, out.server, out.machineId, out.result, isoMs(service.clock.now())));
  const { server: _server, ...answer } = out;
  return answer;
}

async function testOn({ team, caller, service }: Ctx, input: { scope: McpScope; name: string; machineId?: string }) {
  const given = checkScope(input.scope);
  const { machines } = ports(service);
  const { project, server, access, suffix } = await service.db.transaction(team, async (tx) => {
    await projectOf(tx, given);
    const server = await teamOr(tx, given, input.name);
    if (!server) throw notFound(given, input.name);
    return { project: await projectOf(tx, server.scope), server, access: (await signIn.getRow(tx, server.scope, input.name))?.access, suffix: await tailnetSuffix(tx) };
  });
  if (isGoogle(server)) {
    requireRole(caller, "operate");
    // Tested here: the machine only names where, in an answer that must name one.
    return { server, machineId: input.machineId ?? RUNNER_ID, result: await google.test(service, team, server) };
  }
  let machineId: string;
  if (project) machineId = project.machineId;
  else if (input.machineId !== undefined) machineId = input.machineId;
  // The team's, asked for as a bot's: tested where that bot's agents reach it.
  else if (given.kind === "project") machineId = given.machineId;
  else {
    let found: string | undefined;
    for (const m of await machines.ids(team)) {
      if (await ready(service, team, m)) {
        found = m;
        break;
      }
    }
    if (found === undefined) throw new ToolError("machine_offline", "No machine is online to test the server on.", "Start a node, then test again.");
    machineId = found;
  }
  requireRole(caller, "operate", machineId);
  if (server.oauth && !signedIn(server)) {
    return {
      server,
      machineId,
      result: { tools: [], error: server.oauth.problem ?? `${server.name} asks you to sign in: sign in with your own account.`, signIn: true },
      next: "mcp_oauth_start opens its sign-in.",
    };
  }
  await nodeReady(service, team, machineId);
  const missing = secretsMissingOn(server, machineId);
  const session = forSession(server, machineId, suffix);
  if (!session) {
    // Why no agent gets it: a vault item that can't be used, a secret the machine doesn't hold, a sign-in with no
    // token yet, or a keyless team server a member added before fleetd asked whether it signs in.
    const problem = valuesOf(server).find(([, v]) => v.kind === "vault" && v.problem !== undefined)?.[1];
    if (problem !== undefined) return { server, machineId, result: { tools: [], error: `${problem.name}: ${problem.problem}` } };
    if (missing.length > 0) {
      return { server, machineId, result: { tools: [], error: `${missing.join(", ")} isn't on ${machineId}: save the server again while ${machineId} is online.` } };
    }
    if (server.oauth !== undefined) {
      return { server, machineId, result: { tools: [], error: `${server.name} asks you to sign in: sign in with your own account.`, signIn: true } };
    }
    const error = `${server.name} asks no one to sign in, and only an owner or admin gives every bot a server with no key: ask one to save it again in Connections.`;
    return { server, machineId, result: { tools: [], error } };
  }
  const projectId = project?.projectId;
  let result = await mcpTest(service, team, machineId, projectId, session);
  if (result.error?.includes("401")) result = await turnedAway(service, team, server, access, machineId, projectId, session, result);
  for (const tool of result.tools ?? []) tool.policy = toolPolicy(server, tool.name);
  if (onTailnet(server, suffix)) {
    result = result.error === undefined ? { ...result, via: "tailnet" } : { ...result, error: tailnetHint(result.error, machineId, server.scope.kind === "global") };
  }
  return { server, machineId, result };
}

/**
 * A tailnet server the machine couldn't reach: the fix, when the words don't name one already (the hub's
 * `tailnetHint`). fleetd's computers reach the whole tailnet through the team's Tailscale connection, a bot's own server
 * too; a person's machine off the tailnet is relayed only to the team's (`team`).
 */
export const tailnetHint = (error: string, m: string, team = true) =>
  /tailscale/iu.test(error)
    ? error
    : m === RUNNER_ID
      ? `${error}. It's on your tailnet: check Tailscale in Connections is connected and the host is up.`
      : team
        ? `${error}. It's on your tailnet: put ${m} on it, or connect Tailscale in Connections so fleetd reaches it for ${m}.`
        : `${error}. It's on your tailnet, and a server added to one bot reaches the tailnet only from a machine on it: put ${m} on the tailnet, or add the server in Connections for the workspace with this bot picked.`;

/** Whether a save gives the server values of its own (any header or env): one that has them isn't asked to sign in. */
const hasKey = (input: McpServerSetInput) => (input.headers ?? []).length > 0 || (input.env ?? []).length > 0;

/** How long a save waits to learn whether a new URL signs in. */
export const DISCOVER_WAIT_MS = 5_000;

/** A URL server's sign-in, signed out, when it asks for OAuth as MCP's spec has it (a 401 with a Bearer challenge or
 * resource metadata); undefined when it asks no one to sign in, or doesn't say in time. */
async function offered(service: Service, team: string, t: McpServer["transport"]): Promise<McpServer["oauth"]> {
  if (t.type === "stdio") return undefined;
  const optional = optionalSignIn(t);
  if (optional) return optional;
  const sse = t.type === "sse";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([
      offersSignIn(callsAs(service), team, t.url, sse).then((asks) => (asks ? discover(callsAs(service), team, t.url, sse) : undefined)),
      new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), DISCOVER_WAIT_MS))),
    ]);
    return found ? { status: "signed_out", issuer: found.issuer } : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function mcpTest(service: Service, team: string, m: string, projectId: string | undefined, server: McpSessionServer): Promise<McpTestResult> {
  const out = await ports(service).machines.sessionCall(team, m, { op: "mcp_test", ...(projectId !== undefined ? { projectId } : {}), server });
  const { kind: _kind, ...result } = out as McpTestResult & { kind?: string };
  return { ...result, tools: result.tools ?? [] };
}

/** A test the server turned away (HTTP 401): a signed-in server's token is renewed and tested again. */
async function turnedAway(
  service: Service,
  team: string,
  server: McpServer,
  access: Uint8Array | undefined,
  machineId: string,
  projectId: string | undefined,
  session: McpSessionServer,
  result: McpTestResult,
): Promise<McpTestResult> {
  if (server.oauth) {
    let renewed: signIn.Renewed;
    try {
      renewed = await signIn.renewNow(service, team, server.scope, server.name, access);
    } catch (e) {
      throw new ToolError("failed", (e as Error).message);
    }
    const now = await service.db.transaction(team, (tx) => get(tx, server.scope, server.name));
    if (renewed === "yes") {
      // Tested again as the server is now: its header may have reached the machine since the first test.
      return mcpTest(service, team, machineId, projectId, (now && forSession(now, machineId)) ?? session);
    }
    if (renewed === "signed_out") return { ...result, error: now?.oauth?.problem ?? `${server.name} signed fleetd out: sign in again.`, signIn: true };
    return result;
  }
  const keyed = (server.headers ?? []).some((v) => v.name.toLowerCase() === OAUTH_HEADER.toLowerCase());
  const at = signIn.urlOf(server);
  if (at && !keyed && (await offersSignIn(callsAs(service), team, at[0], at[1]))) return { ...result, error: `${server.name} asks you to sign in with your own account, not a key.`, signIn: true };
  if (at && (server.headers ?? []).length === 0) {
    return { ...result, error: `${server.name} turned fleetd away (HTTP 401) without asking anyone to sign in: it wants a key, added under Headers.` };
  }
  return result;
}

/** Where the service sends the browser back: the team's own address, whatever the app reaches it by. */
export const redirectUri = async (service: Service, team: string) => `${(await service.hubUrl(team)).replace(/\/+$/, "")}/oauth/callback`;

export async function oauthStart(
  { team, caller, service }: Ctx,
  input: { scope: McpScope; name: string; hubUrl?: string; returnTo?: string; client?: { clientId: string; sealedSecret?: string } },
) {
  const scope = checkScope(input.scope);
  const found = await service.db.transaction(team, (tx) => teamOr(tx, scope, input.name));
  // Any person signs the team in to a service that takes no key; a server with keys of its own is changed only
  // by who may change it.
  if (scope.kind === "global" && found !== undefined && signIn.teamable(found)) {
    if (caller.kind !== "human" || caller.person === undefined) throw new ToolError("forbidden", "Only a person signs the workspace in to a service.");
  } else {
    mayChange(caller, scope);
    await service.db.transaction(team, (tx) => projectOf(tx, scope));
  }
  if (!found) throw notFound(scope, input.name);
  // The sign-in is finished only in a browser signed in to fleetd as its person (./browser.ts): a key of no one's has none.
  const person = caller.person?.personId;
  if (person === undefined) throw new ToolError("forbidden", "Only a person signs in to a service, from one of their own devices.", "Pair the app as yourself, then sign in from Connections.");
  if (isGoogle(found)) throw new ToolError("invalid", "Google connects with its own Connect button, not as an MCP server.", "Press Connect on Google in Connections, or update the app.");
  const way = signIn.throughApp(service).way;
  const returnTo = way?.returnTo(input.returnTo);
  // A bot's server that signs in is the team's from now on: one sign-in for every bot. One the team can't take (a
  // key of its own, or a team server of that name with one) stays the bot's.
  const at = found.scope.kind === "project" && signIn.teamable(found) ? ((await signIn.toTeam(service, team, found.scope, input.name, person))?.scope ?? found.scope) : found.scope;
  const { box } = ports(service);
  const { server, own } = await service.db.transaction(team, async (tx) => {
    const server = await get(tx, at, input.name);
    if (!server) throw notFound(at, input.name);
    if (!signIn.urlOf(server)) throw new ToolError("invalid", `${input.name} is a command; only a server reached by URL signs in.`, "Give a command server its key in its environment instead.");
    let own: { id: string; secret?: string } | undefined;
    if (input.client) {
      let secret: string | undefined;
      if (input.client.sealedSecret !== undefined) {
        const opened = text(await box.openBox(tx, new Uint8Array(Buffer.from(input.client.sealedSecret, "base64"))).catch((e) => {
          if (e instanceof ToolError) throw e;
          return undefined;
        }));
        if (opened === undefined) throw new ToolError("invalid", "The client secret wasn't sealed to this workspace's key.", "Type it again: the app seals it to the key mcp_oauth_start gives.");
        secret = opened.trim();
      }
      own = { id: input.client.clientId.trim(), ...(secret !== undefined ? { secret } : {}) };
    }
    return { server, own };
  });
  const redirect = way ? await way.redirect({ team, caller, service }, input.hubUrl) : await redirectUri(service, team);
  let started: signIn.Started;
  try {
    started = await signIn.start(service, team, { keyId: caller.keyId, personId: person }, server, redirect, own, returnTo);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    if (way && e instanceof NeedsHttps) throw way.needsHttps(input.name, service);
    throw new ToolError("failed", `${input.name} can't sign in: ${(e as Error).message}.`, "Check the URL. If the service gives keys instead, add the server with one.");
  }
  if ("signIn" in started) {
    return {
      authorizeUrl: started.signIn,
      redirectUri: redirect,
      scope: server.scope,
      next: way ? "Open authorizeUrl in the person's browser. Once they sign in, it comes to returnTo: call oauth_finish with its query, and the server's oauth shows connected (event mcp.oauth); then test it." : "Open authorizeUrl in the person's own browser: only one signed in to fleetd as them goes on to the service and finishes. Once they sign in, the server's oauth shows connected (event mcp.oauth); then test it.",
    };
  }
  const boxPubKey = await service.db.transaction(team, (tx) => box.boxPublicKey(tx));
  return {
    redirectUri: redirect,
    scope: server.scope,
    needsClient: { issuer: started.needsClient, boxPubKey, ...(started.known === undefined ? {} : { known: started.known }) },
    next: started.known ? "fleetd's return address changed: the person puts redirectUri in their OAuth client at the service, then start again with client (known.clientId; no secret keeps the one the workspace holds)." : "The service lets no app register itself: make an OAuth client there allowing redirectUri, then start again with client.",
  };
}


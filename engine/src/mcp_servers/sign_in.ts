// MCP servers that sign in with OAuth, with no fleetd-run OAuth app (the hub's hub/mcp_oauth/index.ts and
// callback.ts): the service registers itself with the server's sign-in service where it may, else takes the person's
// own client. `mcp_oauth_start` discovers where a saved server signs in and hands the app the sign-in page, opened with
// PKCE and a redirect to `<team's address>/oauth/callback`. The callback trades the code for the tokens (`finish`). The
// tokens are kept sealed under the team's box key in `mcp_oauth`, and the access token is sealed to the project's
// machine as the server's `Authorization` header (`push`). The renewal job renews a token before it ends; a service
// that refuses signs the server out, and the token leaves the machine (`erase`). A service with no key of its own is
// signed in once for the whole team: its server and sign-in are the global scope's, its token goes to every machine a
// bot runs on, and a bot's sign-in from before moves there at its job's next round (`toTeam`).
//
// What the hub held that an instance doesn't:
// - One lock, hub-wide, around every token change, so a renewal and a sign-in never replaced each other's tokens.
//   Here it is a lease per sign-in (`mcp_oauth:<machine>/<project>/<name>`), taken and given back in short
//   transactions of their own and held through the call to the token endpoint and the hand-over to the machine,
//   with no transaction open while they wait (one team's slow sign-in service holds no pooled connection). A renewal
//   on another instance finds the lease taken and leaves it to the next round, or (a test the server turned away)
//   waits for it and finds the token already replaced: a refresh token is never spent twice, and the newer token is
//   never overwritten by an older one. Rows are written in short transactions that lock the server's row, then its
//   sign-in's, in that order everywhere.
// - Its loop every 30 s over all sign-ins. Here each sign-in has its own job (`mcp_servers.oauth`), which repeats
//   every 30 s while the row is there, on whichever instance takes it; the job only looks, and starts the renewal
//   after its own transaction.
// - Its own box key on disk. Here the team's, from the vault (`ports.box`).
// - A pending sign-in's `state`, matched by the callback anywhere on the hub. Here it is looked up in the team of the
//   address only, used once (claimed and cleared in a transaction of its own before the token call), ends after 15
//   minutes, and is bound to the device that started it: a sign-in its person can no longer make (the key revoked,
//   the person removed) doesn't finish.
// - The way back is finished only in its person's own browser: the app is handed fleetd's own start page instead of the service's, and both it and the way
//   back ask whose browser it is (./browser.ts): `finish` trades a code only for the person who started the sign-in,
//   named by the page that checked the browser.
import type { McpOauth, McpScope, McpServer, ProjectRef } from "fleetd/contracts";
import {
  type Client,
  clientOf,
  clientText,
  due,
  type Pending as HubPending,
  PENDING_MS,
  projectOfRow as hubProjectOfRow,
  type Record_ as HubRecord,
  RENEW_TICK_MS,
  RETRY_MS,
  RETURN_MS,
  type Row as HubRow,
  tidy,
} from "fleetd/hub/mcp_oauth/record";
import { CAP_MCP_SERVERS, sameTransport } from "fleetd/hub/mcp_servers/rules";
import { isoMs } from "fleetd/hub/store/time";
import { createHash, randomUUID } from "node:crypto";
import { webAddress } from "../web/origin.ts";
import { acquireLease, addJob, append, type Call, perInstance, releaseLease, type Service, type Tx } from "../area.ts";
import { type ChatActivityTone, connectionBrokenWake } from "../chat/activity.ts";
import { forEveryBot } from "../hidden.ts";
import { forAll } from "../seeing.ts";
import { settleEveryBot } from "../leads/connects.ts";
import { callsAs } from "../plugs/own.ts";
import * as oauth from "./oauth.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { hostedKey, hostedServers } from "./on_hosted.ts";
import { ports, text } from "./ports.ts";
import { bots, OAUTH_HEADER, perBot, put, queueForget, remove as removeServer, scopeKey, secretScope, update, valuesOf, get as serverGet } from "./store.ts";
import { ensureForgets, nodeReady } from "./tools.ts";

export { PENDING_MS };
/** How often a sign-in's job looks. */
export const RENEW_TICK_SECONDS = RENEW_TICK_MS / 1000;
export const JOB = "mcp_servers.oauth";

/**
 * The hub's pending sign-in, and who started it: `by`, their key, which must still be live at the callback, and
 * `person`, whose browser alone goes on to the service and finishes (./browser.ts). One from before `person` was kept
 * finishes for nobody.
 */
export type Pending = HubPending & { by?: string; person?: string };

/** What the app opens, and where the team's own /oauth/callback sends the browser on: both on the web app's host (./browser.ts). */
export const START_PATH = "/oauth/mcp/start";
export const RETURN_PATH = "/oauth/mcp";

/**
 * How a sign-in comes back where a browser has no fleetd sign-in of its own (a self-hosted
 * fleetd): the app opens the service's own page, the browser goes back to that app's address
 * on its computer, and the device that started the sign-in finishes it with its key. Unset, as on fleetd's cloud, it
 * comes back through the web app's pages (./browser.ts).
 */
export type ThroughApp = {
  /** The starting app's own address, checked. */
  returnTo(asked: string | undefined): string;
  /** Where the service sends the browser back, for an app that reaches the workspace at `appUrl`. */
  redirect(call: Pick<Call, "team" | "caller" | "service">, appUrl: string | undefined): Promise<string>;
  /** The sign-in's state, for a client whose service sends the browser back to `redirect`. */
  state(redirect: string): string;
  /** The refusal for a service that takes only an https address to come back to. */
  needsHttps(name: string, service: Service): Error;
  /** Where a browser that came back goes on to, or the page it ends on. */
  back(url: URL, team: string, service: Service): Promise<Response>;
};
export const throughApp = perInstance((): { way?: ThroughApp } => ({}));

/** What the service keeps of a server's sign-in besides its sealed tokens (`mcp_oauth.data`): the hub's, with `by`. */
export type Record_ = Omit<HubRecord, "pending"> & { pending?: Pending };

export type Row = Omit<HubRow, "record"> & { record: Record_ };

export const projectOfRow = (row: Row): ProjectRef | undefined => hubProjectOfRow(row as HubRow);

type DbRow = { machine_id: string; project_id: string; name: string; data: Record_; state: string | null; sealed_access: Uint8Array | null; sealed_refresh: Uint8Array | null };

/** serde writes an absent Option as null: read as absent. */
const dropNulls = (v: unknown): unknown =>
  v === null ? undefined : Array.isArray(v) ? v.map(dropNulls) : typeof v === "object" ? Object.fromEntries(Object.entries(v as object).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)])) : v;

function rowOf(r: DbRow): Row {
  const scope: McpScope = r.machine_id === "" && r.project_id === "" ? { kind: "global" } : { kind: "project", machineId: r.machine_id, projectId: r.project_id };
  return {
    scope,
    name: r.name,
    record: (dropNulls(r.data) ?? {}) as Record_,
    ...(r.state !== null ? { state: r.state } : {}),
    ...(r.sealed_access !== null ? { access: new Uint8Array(r.sealed_access) } : {}),
    ...(r.sealed_refresh !== null ? { refresh: new Uint8Array(r.sealed_refresh) } : {}),
  };
}

/** The record as serde writes it (the package's `recordText`, with the pending sign-in's `by` and `person`): every field in the struct's order, an absent one as null. */
const recordData = (r: Record_) => ({
  client: r.client ? clientText(r.client) : null,
  expiresMs: r.expiresMs ?? null,
  lifetimeMs: r.lifetimeMs ?? null,
  pushed: r.pushed ?? false,
  failingSinceMs: r.failingSinceMs ?? null,
  retryMs: r.retryMs ?? null,
  told: r.told ?? false,
  pending: r.pending ? { client: clientText(r.pending.client), verifier: r.pending.verifier, startedMs: r.pending.startedMs, by: r.pending.by ?? null, person: r.pending.person ?? null, ...(r.pending.returnTo === undefined ? {} : { returnTo: r.pending.returnTo }), ...(r.pending.returnedMs === undefined ? {} : { returnedMs: r.pending.returnedMs }) } : null,
});

/** The server's sign-in; `lock` holds its row until the transaction ends: every token change takes it first. */
export async function getRow(tx: Tx, scope: McpScope, name: string, lock = false): Promise<Row | undefined> {
  const [m, p] = scopeKey(scope);
  const [r] = lock
    ? await tx<DbRow[]>`select machine_id, project_id, name, data, state, sealed_access, sealed_refresh from mcp_oauth
        where machine_id = ${m} and project_id = ${p} and name = ${name} for update`
    : await tx<DbRow[]>`select machine_id, project_id, name, data, state, sealed_access, sealed_refresh from mcp_oauth
        where machine_id = ${m} and project_id = ${p} and name = ${name}`;
  return r ? rowOf(r) : undefined;
}

/** The sign-in a state belongs to, unlocked: the caller locks it with `locked` and checks the state again. */
async function byState(tx: Tx, st: string): Promise<Row | undefined> {
  const [r] = await tx<DbRow[]>`select machine_id, project_id, name, data, state, sealed_access, sealed_refresh from mcp_oauth where state = ${st}`;
  return r ? rowOf(r) : undefined;
}

export async function putRow(tx: Tx, row: Row): Promise<void> {
  const [m, p] = scopeKey(row.scope);
  await tx`insert into mcp_oauth (machine_id, project_id, name, data, state, sealed_access, sealed_refresh)
    values (${m}, ${p}, ${row.name}, ${recordData(row.record)}::jsonb, ${row.state ?? null}, ${row.access ?? null}, ${row.refresh ?? null})
    on conflict (team_id, machine_id, project_id, name) do update set data = excluded.data, state = excluded.state,
      sealed_access = excluded.sealed_access, sealed_refresh = excluded.sealed_refresh`;
}

async function removeRow(tx: Tx, scope: McpScope, name: string): Promise<void> {
  const [m, p] = scopeKey(scope);
  await tx`delete from mcp_oauth where machine_id = ${m} and project_id = ${p} and name = ${name}`;
}

/** The sign-in's job, once: added with the row, it repeats while the row is there. */
export async function ensureJob(tx: Tx, scope: McpScope, name: string, inSeconds = RENEW_TICK_SECONDS): Promise<void> {
  const [m, p] = scopeKey(scope);
  const data = { machineId: m, projectId: p, name };
  const [found] = await tx`select 1 from jobs where kind = ${JOB} and data = ${data}::jsonb limit 1`;
  if (!found) await addJob(tx, JOB, data, inSeconds);
}

const sealOwn = async (tx: Tx, service: Service, plain: string) => ports(service).box.seal(tx, new TextEncoder().encode(plain));

export async function openOwn(tx: Tx, service: Service, sealed: Uint8Array): Promise<string> {
  const plain = text(await ports(service).box.open(tx, sealed));
  if (plain === undefined) throw new Error("a token doesn't open under the team's key. Sign in again");
  return plain;
}

async function clientSecret(tx: Tx, service: Service, client: Client): Promise<string | undefined> {
  if (client.sealedSecret === undefined) return undefined;
  const bytes = Buffer.from(client.sealedSecret, "base64");
  if (bytes.toString("base64") !== client.sealedSecret) throw new Error("a client secret isn't base64");
  return openOwn(tx, service, new Uint8Array(bytes));
}

const tokenClient = async (tx: Tx, service: Service, c: Client): Promise<oauth.Client> => {
  const secret = await clientSecret(tx, service, c);
  return { id: c.clientId, ...(secret !== undefined ? { secret } : {}), ...(c.tokenAuth !== undefined ? { auth: c.tokenAuth } : {}) };
};

/** McpOauth in serde's order with absent fields left out; `signingIn` always. */
/** Sets the server's sign-in as the app sees it, and tells the app (`mcp.oauth`). */
export async function show(tx: Tx, service: Service, row: Row, change: (o: McpOauth) => void): Promise<void> {
  const issuer = (row.record.pending?.client ?? row.record.client)?.issuer ?? "";
  const server = await update(tx, row.scope, row.name, (s) => {
    const o: McpOauth = s.oauth ?? { status: "signed_out", issuer, signingIn: false };
    change(o);
    s.oauth = tidy(o);
  });
  if (!server) return;
  const project = projectOfRow(row);
  await append(tx, service.clock, {
    at: isoMs(service.clock.now()),
    type: "mcp.oauth",
    ...(project ? { machineId: project.machineId, projectId: project.projectId } : {}),
    summary: `${row.name}'s sign-in changed`,
    data: { projectRef: project ?? null, name: row.name, status: server.oauth?.status ?? null },
  });
}

/** `mcp.oauth` for a server removed from `scope`: every open app reads its servers again. */
export async function removed(tx: Tx, service: Pick<Service, "clock">, scope: McpScope, name: string): Promise<void> {
  const project = scope.kind === "project" ? { machineId: scope.machineId, projectId: scope.projectId } : undefined;
  await append(tx, service.clock, {
    at: isoMs(service.clock.now()),
    type: "mcp.oauth",
    ...(project ? { machineId: project.machineId, projectId: project.projectId } : {}),
    summary: `${name} removed`,
    data: { projectRef: project ?? null, name, removed: true },
  });
}

/** A connection status in Activity (and lead wake when broken) for the server's bot, or for the team's every bot,
 * or those `to` takes. */
export async function say(tx: Tx, service: Service, row: Row, line: string, { to, ...opts }: { label?: string; tone?: ChatActivityTone; wake?: string; to?: (r: ProjectRef) => boolean } = {}): Promise<void> {
  const own = projectOfRow(row);
  const tell = async (refs: readonly ProjectRef[]) => {
    for (const r of refs) {
      if (to && !to(r)) continue;
      try {
        await ports(service).chat.say(tx, r, line, opts);
      } catch (e) {
        console.warn(`an MCP sign-in notice was not recorded: ${(e as Error).message}`);
      }
    }
  };
  if (own) await tell([own]);
  else await forEveryBot(tx, "the workspace's connection is every bot's", async () => tell(await bots(tx)));
}

/** Where a person signs the server in again: the Connections sheet, for the team's servers and a bot's alike. */
const reconnectAt = (_scope: McpScope) => "Connections";

/** The URL and transport kind of a server that can sign in. */
export function urlOf(s: McpServer): [string, boolean] | undefined {
  if (s.transport.type === "http") return [s.transport.url, false];
  if (s.transport.type === "sse") return [s.transport.url, true];
  return undefined;
}

export type Started = { signIn: string } | { needsClient: string; known?: { clientId: string; secretKept: boolean } };

/**
 * Opens a sign-in for a saved HTTP or SSE server of a project, as `by`: where it signs in, which client (the one it
 * signed in with before, the person's own, or one fleetd registers now for `redirect`), and the page to open:
 * fleetd's own (START_PATH), which sends only `by`'s browser on to the service's, or, for one that comes back through
 * the app at `returnTo` (`ThroughApp`), the service's. Calls out with no transaction held. Errors are for the person.
 */
export async function start(service: Service, team: string, by: { keyId: string; personId: string }, server: McpServer, redirect: string, own?: { id: string; secret?: string }, returnTo?: string): Promise<Started> {
  const at = urlOf(server);
  if (!at) throw new Error("only a server reached by URL signs in");
  const { db } = service;
  const found = await oauth.discover(callsAs(service), team, at[0], at[1]);
  const before = await db.transaction(team, (tx) => getRow(tx, server.scope, server.name));
  const earlierAny = before?.record.pending?.client ?? before?.record.client;
  const earlier = earlierAny && earlierAny.issuer === found.issuer ? earlierAny : undefined;
  let client: Client | undefined;
  let secret: string | undefined;
  const way = throughApp(service).way;
  const ownBefore = way && earlier && !earlier.registered ? earlier : undefined;
  // A workspace that is reached at another address than the person's own client allows: it allows this one first.
  if (!own && ownBefore && ownBefore.redirectUri !== redirect) return { needsClient: found.issuer, known: { clientId: ownBefore.clientId, secretKept: ownBefore.sealedSecret !== undefined } };
  if (own && own.secret === undefined && ownBefore?.clientId === own.id && ownBefore.sealedSecret !== undefined) {
    // The same client given again with no secret keeps the one the workspace holds: a new address changes neither.
    client = { ...clientOf(found), clientId: own.id, registered: false, redirectUri: redirect, sealedSecret: ownBefore.sealedSecret, tokenAuth: oauth.tokenAuthFor(found.authMethods) };
  } else if (own) {
    client = { ...clientOf(found), clientId: own.id, registered: false, redirectUri: redirect, ...(own.secret !== undefined ? { tokenAuth: oauth.tokenAuthFor(found.authMethods) } : {}) };
    secret = own.secret;
  } else if (earlier && (!earlier.registered || earlier.redirectUri === redirect)) {
    // The person's own client keeps the redirect they gave it; a registered one is fleetd's for its redirect.
    client = {
      ...clientOf(found),
      clientId: earlier.clientId,
      registered: earlier.registered,
      redirectUri: earlier.redirectUri,
      ...(earlier.sealedSecret !== undefined ? { sealedSecret: earlier.sealedSecret } : {}),
      ...(earlier.tokenAuth !== undefined ? { tokenAuth: earlier.tokenAuth } : {}),
    };
  } else if (found.registrationEndpoint !== undefined) {
    const reg = await oauth.register(callsAs(service), team, found, redirect);
    client = { ...clientOf(found), clientId: reg.clientId, registered: true, redirectUri: redirect, ...(reg.tokenAuth !== undefined ? { tokenAuth: reg.tokenAuth } : {}) };
    secret = reg.clientSecret;
  } else {
    return { needsClient: found.issuer };
  }
  const [verifier, challenge] = oauth.pkce();
  const opened = client;
  const st = way ? way.state(opened.redirectUri) : oauth.state();
  await db.transaction(team, async (tx) => {
    if (secret !== undefined) opened.sealedSecret = Buffer.from(await sealOwn(tx, service, secret)).toString("base64");
    const row: Row = (await locked(tx, server.scope, server.name)) ?? { scope: server.scope, name: server.name, record: {} };
    row.record.pending = { client: opened, verifier, startedMs: service.clock.now(), by: by.keyId, person: by.personId, ...(returnTo === undefined ? {} : { returnTo }) };
    row.state = st;
    await putRow(tx, row);
    await ensureJob(tx, row.scope, row.name);
    await show(tx, service, row, (o) => {
      o.signingIn = true;
      // Until the browser finishes, the existing connection and its warning still apply.
      if (o.status !== "connected") {
        o.issuer = opened.issuer;
        o.clientId = opened.registered ? undefined : opened.clientId;
      }
    });
  });
  if (way) return { signIn: oauth.authorizeUrl(opened.authorizationEndpoint, opened.clientId, opened.redirectUri, challenge, st, opened.scope, opened.resource) };
  return { signIn: webAddress(service.config, START_PATH, { team, state: st }) };
}

/** A sign-in under way, for the pages its browser meets: whose it is, and the service's own sign-in page. */
export type Open = { name: string; person: string | undefined; by: string | undefined; startedMs: number; link: string };

/** The sign-in `st` names in the team, read only: nothing of it is used up. */
export async function open(service: Service, team: string, st: string): Promise<Open | undefined> {
  const row = await service.db.transaction(team, (tx) => byState(tx, st));
  const pending = row?.record.pending;
  if (!row || !pending) return undefined;
  const c = pending.client;
  const challenge = createHash("sha256").update(pending.verifier).digest("base64url");
  return { name: row.name, person: pending.person, by: pending.by, startedMs: pending.startedMs, link: oauth.authorizeUrl(c.authorizationEndpoint, c.clientId, c.redirectUri, challenge, st, c.scope, c.resource) };
}

/** The service sent a browser back with `st`: the app's address it goes on to. Whose browser it is, its app says with its key. */
export async function cameBack(service: Service, team: string, st: string): Promise<string | undefined> {
  return service.db.transaction(team, async (tx) => {
    const found = await byState(tx, st);
    const row = found && (await locked(tx, found.scope, found.name));
    const pending = row?.record.pending;
    if (!row || row.state !== st || pending?.returnTo === undefined) return undefined;
    if (pending.returnedMs === undefined) {
      pending.returnedMs = service.clock.now();
      await putRow(tx, row);
    }
    return pending.returnTo;
  });
}

export type Finished = { connected: string; onMachine: boolean } | { failed: string; name?: string };

/** One token change at a time per sign-in, across instances: the lease `mcp_oauth:<machine>/<project>/<name>`. */
const LEASE_SECONDS = 60;
const leaseOf = (scope: McpScope, name: string) => {
  const [m, p] = scopeKey(scope);
  return `mcp_oauth:${m}/${p}/${name}`;
};

/**
 * Runs `work` holding the sign-in's lease, taken and given back in short transactions of their own, so no
 * transaction is open while `work` waits on the outside. "busy" when another holder keeps it past `waitMs`. Its
 * holder dying leaves a lease that runs out in LEASE_SECONDS, longer than a token call and a hand-over together.
 */
async function leased<T>(service: Service, team: string, scope: McpScope, name: string, waitMs: number, work: () => Promise<T>): Promise<T | "busy"> {
  const lease = leaseOf(scope, name);
  const holder = `${service.instance.id}:${randomUUID()}`;
  const until = performance.now() + waitMs;
  while (!(await service.db.transaction(team, (tx) => acquireLease(tx, lease, holder, LEASE_SECONDS)))) {
    if (performance.now() >= until) return "busy";
    await Bun.sleep(250);
  }
  try {
    return await work();
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, lease, holder)).catch(() => {});
  }
}

/**
 * The server's row, then its sign-in's, locked: every writer takes them in this order (the tools too), so two never
 * wait on each other. The sign-in, or undefined.
 */
async function locked(tx: Tx, scope: McpScope, name: string): Promise<Row | undefined> {
  await serverGet(tx, scope, name, true);
  return getRow(tx, scope, name, true);
}

/** The print the node gives the header that carries `access` (its `fingerprintOf`): sha256 of `Bearer <token>`, 8 hex. */
const printOf = (access: string) => createHash("sha256").update(`Bearer ${access}`).digest("hex").slice(0, 8);

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined) => a !== undefined && b !== undefined && Buffer.from(a).equals(Buffer.from(b));

/** Whether the browser came back and the device that started the sign-in hasn't finished it for a minute: the browser is on another one. */
const notBack = (pending: Pending, at: number): boolean => pending.returnedMs !== undefined && at - pending.returnedMs > RETURN_MS;
/** What a sign-in says whose browser came back and whose app never finished it. */
export const NOT_BACK = "The sign-in didn't finish: its browser has to be on the device that started it. Start it again.";

/** What the app shows of a sign-in whose way back came to someone else's browser; the page there says whose (./browser.ts). */
export const NOT_THEIRS = "The service's page was finished in a browser where someone else is signed in to fleetd, so nothing was connected. Start the sign-in again from fleetd.";

/**
 * The service sent the browser back with `state` and a `code`, or an `error`: trades the code for the tokens. The
 * state is claimed (cleared) in a transaction of its own first, so it is used once; the token call and the hand-over
 * to the machine then run under the sign-in's lease, with no transaction open while they wait.
 *
 * `person`: who the browser is signed in to fleetd as, in this team; undefined for anyone the team doesn't know as
 * the sign-in's own person. A code is traded only when they are the person who started the sign-in: for anyone else
 * the sign-in ends here, its code never sent anywhere, so no token is ever granted for it.
 */
export async function finish(service: Service, team: string, st: string, person: string | undefined, code: string | undefined, error: string | undefined): Promise<Finished> {
  const { db, clock } = service;
  type Claimed = { scope: McpScope; name: string; pending: Pending; client: oauth.Client; code: string };
  let claimed: Claimed | Finished;
  try {
    claimed = await db.transaction(team, async (tx): Promise<Claimed | Finished> => {
      const found = await byState(tx, st);
      const row = found && (await locked(tx, found.scope, found.name));
      if (!row || row.state !== st) return { failed: "This sign-in link was already used, or replaced by a newer one. Start the sign-in again from fleetd." };
      const pending = row.record.pending;
      if (!pending) return { failed: "This sign-in was already finished. Start it again from fleetd.", name: row.name };
      delete row.record.pending;
      delete row.state;
      const host = oauth.hostOf(pending.client.issuer);
      const timedOut = clock.now() - pending.startedMs > PENDING_MS;
      let problem: string | undefined;
      if (pending.person === undefined || pending.person !== person) problem = NOT_THEIRS;
      else if (timedOut) problem = "This sign-in took over 15 minutes. Start it again from fleetd.";
      else if (pending.by !== undefined && !(await ports(service).keys.live(tx, pending.by))) problem = "The device that started this sign-in was signed out of the workspace. Start it again from fleetd.";
      else if (error !== undefined) problem = `${host} didn't sign you in (${error}).`;
      else if (code === undefined) problem = `${host} sent the browser back without a sign-in code.`;
      await putRow(tx, row);
      if (problem !== undefined || code === undefined) {
        const said = problem ?? "";
        await show(tx, service, row, (o) => {
          o.signingIn = false;
          if (!timedOut || o.status !== "connected") o.problem = said;
        });
        return { failed: said, name: row.name };
      }
      return { scope: row.scope, name: row.name, pending, client: await tokenClient(tx, service, pending.client), code };
    });
  } catch (e) {
    console.error(`an MCP sign-in's callback failed: ${(e as Error).message}`);
    return { failed: "fleetd can't read its sign-ins right now. Start the sign-in again from fleetd." };
  }
  if (!("pending" in claimed)) return claimed;
  const { scope, name, pending, client } = claimed;
  const done = await leased(service, team, scope, name, 25_000, () => exchange(service, team, scope, name, pending, client, claimed.code)).catch(
    (e: Error): Finished => ({ failed: e.message, name }),
  );
  return done === "busy" ? { failed: "Another sign-in of this server is under way. Start it again from fleetd.", name } : done;
}

async function exchange(service: Service, team: string, scope: McpScope, name: string, pending: Pending, client: oauth.Client, code: string): Promise<Finished> {
  const { db, clock } = service;
  const host = oauth.hostOf(pending.client.issuer);
  let tokens: oauth.Tokens;
  try {
    tokens = await oauth.token(callsAs(service), team, pending.client.tokenEndpoint, client, pending.client.resource, [
      ["grant_type", "authorization_code"],
      ["code", code],
      ["redirect_uri", pending.client.redirectUri],
      ["code_verifier", pending.verifier],
    ]);
  } catch (e) {
    if (!(e instanceof oauth.TokenError)) throw e;
    const problem = e.kind === "refused" ? `${host} refused the sign-in (${e.message}). Start it again.` : `Signing in failed: ${e.message}.`;
    await db.transaction(team, async (tx) => {
      const row = await locked(tx, scope, name);
      if (row) {
        await show(tx, service, row, (o) => {
          o.signingIn = false;
          o.problem = problem;
        });
      }
    });
    return { failed: problem, name };
  }
  const at = clock.now();
  const kept = await db.transaction(team, async (tx) => {
    const row = await locked(tx, scope, name);
    if (!row) return false;
    row.record.client = pending.client;
    await keepTokens(tx, service, row, tokens, at);
    await putRow(tx, row);
    return true;
  });
  if (!kept) return { failed: "The server was removed while you signed in.", name };
  // The token goes to the machine first: the app tests the server as soon as it reads Connected.
  let onMachine = true;
  try {
    await push(service, team, scope, name);
  } catch (e) {
    console.info(`a signed-in MCP server's token waits for its machine: ${(e as Error).message}`);
    onMachine = false;
  }
  await db.transaction(team, async (tx) => {
    const row = await locked(tx, scope, name);
    if (!row) return;
    const expires = row.record.expiresMs;
    await show(tx, service, row, (o) => {
      o.status = "connected";
      o.issuer = pending.client.issuer;
      o.clientId = pending.client.registered ? undefined : pending.client.clientId;
      o.signingIn = false;
      o.signedInAt = isoMs(at);
      o.expiresAt = expires !== undefined ? isoMs(expires) : undefined;
      o.problem = undefined;
    });
    await settleEveryBot(tx, service);
  });
  return { connected: name, onMachine };
}

/** Seals new tokens in the row: a refresh token the service didn't replace stays. */
async function keepTokens(tx: Tx, service: Service, row: Row, tokens: oauth.Tokens, at: number): Promise<void> {
  row.access = await sealOwn(tx, service, tokens.access);
  if (tokens.refresh !== undefined) row.refresh = await sealOwn(tx, service, tokens.refresh);
  row.record.lifetimeMs = tokens.expiresIn !== undefined ? tokens.expiresIn * 1000 : undefined;
  row.record.expiresMs = tokens.expiresIn !== undefined ? at + tokens.expiresIn * 1000 : undefined;
  row.record.pushed = false;
  row.record.told = false;
  delete row.record.failingSinceMs;
  delete row.record.retryMs;
}

const isToken = (field: string, name: string) => field === "header" && name.toLowerCase() === OAUTH_HEADER.toLowerCase();

/** The server's secrets on machine `m` other than its token: they stay there when the token changes or goes. */
const othersOn = (server: McpServer, m: string) =>
  valuesOf(server)
    .filter(([f, v]) => v.kind === "secret" && !isToken(f, v.name) && (v.sealedOn ?? []).some((s) => s.machineId === m))
    .map(([field, v]) => ({ field, name: v.name }));

/** The machines that keep the server's token: its bot's, or, for the team's, every machine a bot runs on; and the
 * hosted machine while an agent there of a bot of another computer gets the server (./on_hosted.ts). */
const machinesOf = (tx: Tx, scope: McpScope, name: string): Promise<string[]> =>
  forEveryBot(tx, "a sign-in's token goes to every computer that uses it, a limited bot's too", async () => {
    const spill = (await hostedServers(tx)).has(hostedKey(scope, name)) ? [RUNNER_ID] : [];
    if (scope.kind === "project") return [scope.machineId, ...spill];
    return [...new Set([...(await bots(tx)).map((r) => r.machineId), ...spill])].sort();
  });

/** A bot's server whose token the hosted machine holds while no agent there gets the server: `takeBack` is due. */
const heldAway = async (tx: Tx, scope: McpScope, server: McpServer | undefined) =>
  scope.kind === "project" &&
  server !== undefined &&
  tokenOn(server, RUNNER_ID) &&
  !(await machinesOf(tx, scope, server.name)).includes(RUNNER_ID);

const tokenOn = (server: McpServer, m: string) => ((server.headers ?? []).find((v) => isToken("header", v.name))?.sealedOn ?? []).some((x) => x.machineId === m);

/**
 * Takes a bot's server's token off the hosted machine once no agent there gets the server, keeping its other secrets
 * there, and only then out of the server's headers. Its caller holds the sign-in's lease.
 */
async function takeBack(service: Service, team: string, scope: McpScope, name: string): Promise<void> {
  const read = await service.db.transaction(team, async (tx) => {
    const server = await serverGet(tx, scope, name);
    return server && (await heldAway(tx, scope, server)) ? server : undefined;
  });
  if (!read || !(await reachable(service, team, RUNNER_ID))) return;
  await ports(service).machines.sessionCall(team, RUNNER_ID, { op: "mcp_secrets", scope: secretScope(scope), server: name, set: [], keep: othersOn(read, RUNNER_ID) });
  await service.db.transaction(team, (tx) =>
    update(tx, scope, name, (s) => {
      for (const v of s.headers ?? []) if (isToken("header", v.name) && v.sealedOn) v.sealedOn = v.sealedOn.filter((x) => x.machineId !== RUNNER_ID);
    }),
  );
}

const reachable = async (service: Service, team: string, m: string) => {
  const { machines } = ports(service);
  return (await machines.linked(team, m)) && (await machines.can(team, m, CAP_MCP_SERVERS));
};

/**
 * Seals the access token to each machine that keeps it (`machinesOf`) as the server's `Authorization` header, keeping
 * its other secrets there, and records the fingerprint each node answers. A machine whose recorded fingerprint is the
 * token's already is skipped; one offline gets it on a later round of the sign-in's job (`pushed` stays false). A
 * bot's server needs its own machine (else it throws), not the hosted one; the team's throws only when it reached
 * none. Read in one transaction, handed over with none open, recorded in another, and only while the token is still
 * the one handed over. Its caller holds the sign-in's lease.
 */
export async function push(service: Service, team: string, scope: McpScope, name: string): Promise<void> {
  const { machines, box } = ports(service);
  if (scope.kind === "project") await nodeReady(service, team, scope.machineId);
  const read = await service.db.transaction(team, async (tx) => {
    const row = await getRow(tx, scope, name);
    if (!row?.access) throw new Error("no token to hand over");
    const server = await serverGet(tx, scope, name);
    if (!server) throw new Error("the server was removed");
    return { sealed: row.access, access: await openOwn(tx, service, row.access), server, on: await machinesOf(tx, scope, name) };
  });
  const print = printOf(read.access);
  const holding = (read.server.headers ?? []).find((v) => isToken("header", v.name))?.sealedOn ?? [];
  const held: { machineId: string; fingerprint: string }[] = [];
  const missed: string[] = [];
  for (const m of read.on) {
    if (holding.some((x) => x.machineId === m && x.fingerprint === print)) continue;
    if (!(await reachable(service, team, m))) {
      missed.push(`${m} is offline`);
      continue;
    }
    try {
      const boxKey = await machines.boxKey(team, m);
      const pub = boxKey ? Buffer.from(boxKey, "base64") : undefined;
      if (!pub || pub.length !== 32) throw new Error(`${m} has no box key to seal the token to`);
      const sealedBox = Buffer.from(box.sealTo(new Uint8Array(pub), new TextEncoder().encode(`Bearer ${read.access}`))).toString("base64");
      const out = await machines.sessionCall(team, m, {
        op: "mcp_secrets",
        scope: secretScope(scope),
        server: name,
        set: [{ field: "header", name: OAUTH_HEADER, sealed: sealedBox }],
        keep: othersOn(read.server, m),
      });
      const saved = (out.secrets as { field: string; name: string; fingerprint: string }[] | undefined) ?? [];
      const fingerprint = saved.find((x) => x.field === "header" && x.name === OAUTH_HEADER)?.fingerprint;
      if (!fingerprint) throw new Error(`${m} didn't keep the token`);
      held.push({ machineId: m, fingerprint });
    } catch (e) {
      if (scope.kind === "project" && m === scope.machineId) throw e;
      missed.push(`${m}: ${(e as Error).message}`);
    }
  }
  await service.db.transaction(team, async (tx) => {
    const row = await locked(tx, scope, name);
    // A newer token came meanwhile: its own hand-over records it.
    if (!row || !sameBytes(row.access, read.sealed)) return;
    if (held.length > 0) {
      await update(tx, scope, name, (s) => {
        const before = (s.headers ?? []).find((v) => isToken("header", v.name))?.sealedOn ?? [];
        const sealedOn = [...before.filter((x) => !held.some((h) => h.machineId === x.machineId)), ...held].sort((x, y) => (x.machineId < y.machineId ? -1 : x.machineId > y.machineId ? 1 : 0));
        s.headers = (s.headers ?? []).filter((v) => !isToken("header", v.name));
        s.headers.push({ name: OAUTH_HEADER, kind: "secret", sealedOn });
      });
    }
    row.record.pushed = missed.length === 0;
    await putRow(tx, row);
  });
  if (missed.length > 0 && held.length === 0 && !holding.some((x) => x.fingerprint === print)) throw new Error(missed.join("; "));
}

/** The server's `Authorization` lists a machine whose node may still hold a token the sign-in no longer has. */
const tokenListed = (server: McpServer | undefined) => (server?.headers ?? []).some((v) => isToken("header", v.name));

/**
 * Takes a signed-out server's token off each machine holding it, keeping the server's other secrets there, and only
 * then out of the server's headers: a machine offline stays listed, and the sign-in's job comes back for it. Nothing
 * while the sign-in has a token again. Its caller holds the sign-in's lease.
 */
async function erase(service: Service, team: string, scope: McpScope, name: string): Promise<void> {
  const read = await service.db.transaction(team, async (tx) => {
    const row = await getRow(tx, scope, name);
    const server = await serverGet(tx, scope, name);
    if (row?.access || !server || !tokenListed(server)) return undefined;
    return server;
  });
  if (!read) return;
  if (scope.kind === "project") await nodeReady(service, team, scope.machineId);
  const gone: string[] = [];
  for (const { machineId: m } of (read.headers ?? []).find((v) => isToken("header", v.name))?.sealedOn ?? []) {
    if (!(await reachable(service, team, m))) continue;
    await ports(service).machines.sessionCall(team, m, { op: "mcp_secrets", scope: secretScope(scope), server: name, set: [], keep: othersOn(read, m) });
    gone.push(m);
  }
  await service.db.transaction(team, async (tx) => {
    const row = await locked(tx, scope, name);
    // Signed in again meanwhile: its hand-over replaced the header.
    if (row?.access) return;
    await update(tx, scope, name, (s) => {
      const left = ((s.headers ?? []).find((v) => isToken("header", v.name))?.sealedOn ?? []).filter((x) => !gone.includes(x.machineId));
      s.headers = (s.headers ?? []).filter((v) => !isToken("header", v.name));
      if (left.length > 0) s.headers.push({ name: OAUTH_HEADER, kind: "secret", sealedOn: left });
    });
  });
}

/**
 * The service won't renew: agents go without the server until the person signs in again, and the token leaves its
 * machine (`erase`, after the transaction). The rows are locked.
 */
async function signOut(tx: Tx, service: Service, row: Row, problem: string): Promise<void> {
  delete row.access;
  delete row.refresh;
  delete row.record.expiresMs;
  row.record.pushed = false;
  delete row.record.failingSinceMs;
  delete row.record.retryMs;
  row.record.told = false;
  await putRow(tx, row);
  await show(tx, service, row, (o) => {
    o.status = "signed_out";
    o.expiresAt = undefined;
    o.problem = problem;
  });
  await say(
    tx,
    service,
    row,
    `${row.name} is signed out: ${problem} ${row.scope.kind === "global" ? "No bot can" : "Its bot can't"} use it until you sign in again on it in ${reconnectAt(row.scope)}.`,
    {
      label: `${row.name} signed out`,
      tone: "warning",
      wake: connectionBrokenWake(row.name, `is signed out: ${problem}`, `reconnect in ${reconnectAt(row.scope)}`),
    },
  );
}

export type Renewed = "yes" | "later" | "signed_out";

/**
 * Renews the server's access token with its refresh token, and hands the new one to the machine. Its caller holds
 * the sign-in's lease, so no other instance spends the same refresh token. `wanted` looks at the sign-in as it is now
 * and answers early when there is nothing to renew. The token call holds no transaction.
 */
async function renew(service: Service, team: string, scope: McpScope, name: string, wanted: (row: Row) => Renewed | undefined): Promise<Renewed> {
  const { db, clock } = service;
  const at = clock.now();
  type Read = { done: Renewed } | { client: Client; tokenClient: oauth.Client; refresh: string; sealed: Uint8Array };
  const read = await db.transaction(team, async (tx): Promise<Read> => {
    const row = await getRow(tx, scope, name);
    if (!row) return { done: "signed_out" };
    const early = wanted(row);
    if (early !== undefined) return { done: early };
    const client = row.record.client;
    if (!client) return { done: "signed_out" };
    if (!row.refresh) {
      if (row.record.expiresMs !== undefined && row.record.expiresMs <= at) {
        const now = await locked(tx, scope, name);
        if (now) await signOut(tx, service, now, `its sign-in ended, and ${oauth.hostOf(client.issuer)} gives no way to renew it.`);
        return { done: "signed_out" };
      }
      return { done: "later" };
    }
    return { client, tokenClient: await tokenClient(tx, service, client), refresh: await openOwn(tx, service, row.refresh), sealed: row.refresh };
  });
  if ("done" in read) return read.done;
  // The service's answer is for the refresh token that was sent. A sign-in that came in its place meanwhile (signed in
  // again, or loaded again after an Undo) is another one: the answer neither ends it nor replaces its tokens.
  const replaced = (row: Row) => !sameBytes(row.refresh, read.sealed);
  const host = oauth.hostOf(read.client.issuer);
  let tokens: oauth.Tokens;
  try {
    tokens = await oauth.token(callsAs(service), team, read.client.tokenEndpoint, read.tokenClient, read.client.resource, [
      ["grant_type", "refresh_token"],
      ["refresh_token", read.refresh],
    ]);
  } catch (e) {
    if (!(e instanceof oauth.TokenError)) throw e;
    const failure = e;
    return db.transaction(team, async (tx): Promise<Renewed> => {
      const row = await locked(tx, scope, name);
      if (!row) return "signed_out";
      if (replaced(row)) return "later";
      if (failure.kind === "refused") {
        await signOut(tx, service, row, `${host} ended the sign-in (${failure.message}), so you need to sign in again.`);
        return "signed_out";
      }
      row.record.failingSinceMs ??= at;
      row.record.retryMs = at + RETRY_MS;
      const ended = row.record.expiresMs !== undefined && row.record.expiresMs <= at;
      const tell = ended && !row.record.told;
      if (tell) row.record.told = true;
      await putRow(tx, row);
      if (tell) {
        const problem = `fleetd can't renew its sign-in: ${failure.message}. It keeps trying.`;
        await show(tx, service, row, (o) => {
          o.problem = problem;
        });
        await say(tx, service, row, `${row.name} isn't working: ${problem} the lead can't use it until then.`, {
          label: `${row.name} isn't working`,
          tone: "warning",
          wake: connectionBrokenWake(row.name, `isn't working: ${problem}`),
        });
      }
      return "later";
    });
  }
  const kept = await db.transaction(team, async (tx) => {
    const row = await locked(tx, scope, name);
    if (!row) return false;
    if (replaced(row)) return "replaced";
    const told = row.record.told ?? false;
    await keepTokens(tx, service, row, tokens, at);
    await putRow(tx, row);
    const expires = row.record.expiresMs;
    await show(tx, service, row, (o) => {
      o.expiresAt = expires !== undefined ? isoMs(expires) : undefined;
      o.problem = undefined;
    });
    if (told) await say(tx, service, row, `${row.name} works again: the lead can use it.`, { label: `${row.name} works again` });
    return true;
  });
  if (!kept) return "signed_out";
  if (kept === "replaced") return "later";
  try {
    await push(service, team, scope, name);
  } catch (e) {
    console.info(`a renewed MCP token waits for its machine: ${(e as Error).message}`);
  }
  return "yes";
}

const scopeOf = (data: { machineId: string; projectId: string }): McpScope =>
  data.machineId === "" && data.projectId === "" ? { kind: "global" } : { kind: "project", machineId: data.machineId, projectId: data.projectId };

/**
 * The sign-in's job (the hub's renewal loop, for one server), quick inside its transaction: ends a sign-in left
 * unfinished, starts `renewDue` when a token is near its end or wasn't handed to the machine yet, and comes again in
 * 30 s while the sign-in is there. `renewDue` runs after the job's transaction, under the sign-in's lease; when its
 * instance dies the lease runs out and a later round does it.
 */
export async function renewJob(tx: Tx, service: Service, team: string, data: { machineId: string; projectId: string; name: string }): Promise<void> {
  const scope = scopeOf(data);
  const at = service.clock.now();
  const row = await getRow(tx, scope, data.name);
  if (!row) return;
  const over = (pending: Pending | undefined) => pending && (notBack(pending, at) ? NOT_BACK : at - pending.startedMs > PENDING_MS ? "The sign-in wasn't finished within 15 minutes. Start it again." : undefined);
  if (over(row.record.pending) !== undefined) {
    const now = await locked(tx, scope, data.name);
    const why = over(now?.record.pending);
    if (now && why !== undefined) {
      delete now.record.pending;
      delete now.state;
      await putRow(tx, now);
      await show(tx, service, now, (o) => {
        o.signingIn = false;
        if (o.status !== "connected") o.problem = why;
      });
    }
  }
  const server = await serverGet(tx, scope, data.name);
  // An older per-bot sign-in becomes the team's, with its tokens: nobody signs in again. One the team can't
  // take (a team server of that name with a key of its own, or another service under the name) stays the bot's, and
  // is renewed, handed over and erased as before.
  if (await movesToTeam(tx, scope, server)) void toTeam(service, team, scope, data.name).catch((e: Error) => console.warn(`a bot's MCP sign-in not moved to the team yet: ${e.message}`));
  else {
    const renewing = row.access !== undefined && due(row.record, at) && (row.record.retryMs === undefined || row.record.retryMs <= at);
    const erasing = row.access === undefined && tokenListed(server);
    // The token also goes to a machine that keeps it since it was handed over: the team's to one that got its first
    // bot, any to the hosted machine once its bots' agents run there.
    const missed = row.access !== undefined && (!row.record.pushed || (await lacking(tx, scope, server)) || (await heldAway(tx, scope, server)));
    if (renewing || erasing || missed) void renewDue(service, team, scope, data.name);
  }
  await addJob(tx, JOB, data, RENEW_TICK_SECONDS);
}

const TEAM: McpScope = { kind: "global" };

/** A server reached by URL whose one secret is its sign-in's token: the team connects it once, for every bot. */
export const teamable = (s: McpServer) =>
  s.transport.type !== "stdio" && (s.env ?? []).length === 0 && (s.headers ?? []).every((v) => v.kind === "secret" && isToken("header", v.name));

/** The newest working sign-in first: connected before not, then signed in last. */
const newestFirst = (a: McpServer, b: McpServer) => {
  const on = (s: McpServer) => (s.oauth?.status === "connected" ? 1 : 0);
  return on(b) - on(a) || (b.oauth?.signedInAt ?? "").localeCompare(a.oauth?.signedInAt ?? "");
};

const sameScope = (a: McpScope, b: McpScope) => scopeKey(a).join("/") === scopeKey(b).join("/");

/** The bots' servers of `name` that move to the team: teamable, of the one service (`sameTransport`) the team has or
 * picks, signed in or the bot `also`'s; and the one whose sign-in the team keeps when it has none of its own. */
async function movers(tx: Tx, own: McpServer | undefined, also: McpScope, name: string, lock = true): Promise<{ theirs: McpServer[]; keep?: McpServer } | undefined> {
  if (own && own.oauth === undefined) return undefined;
  const candidates = (await perBot(tx, name, lock)).filter((s) => teamable(s) && (s.oauth !== undefined || sameScope(s.scope, also)));
  const ref = own?.transport ?? (candidates.find((s) => sameScope(s.scope, also)) ?? [...candidates].sort(newestFirst)[0])?.transport;
  if (!ref) return undefined;
  // Another service under the same name stays its bot's.
  const theirs = candidates.filter((s) => sameTransport(s.transport, ref));
  return { theirs, ...(own ? {} : { keep: [...theirs].sort(newestFirst)[0] }) };
}

/** Whether the bot's sign-in of `server` (at `scope`) is one `toTeam` moves now: read with no lock, as a job's look. */
export async function movesToTeam(tx: Tx, scope: McpScope, server: McpServer | undefined): Promise<boolean> {
  if (scope.kind !== "project" || !server || !teamable(server)) return false;
  const own = await serverGet(tx, TEAM, server.name);
  const now = await forEveryBot(tx, "which sign-in becomes the team's goes by every bot's", () => movers(tx, own, scope, server.name, false));
  return now?.theirs.some((s) => sameScope(s.scope, scope)) ?? false;
}

/**
 * The bots' sign-ins to server `name` become the team's, with their tokens, so nobody signs in again: the
 * newest working one (`newestFirst`) moves to the global scope, its token to go to every bot's machine on its next
 * push, and every other bot's copy of that service goes (not revoked: the service may hold one grant for all of
 * them). `also` is a bot whose server of that name moves even before it is signed in (a sign-in opening on it).
 * Nothing moves while the team has a server of that name with a key of its own, and a server with a key of its own or
 * another service's URL stays its bot's. Holds the moving sign-in's lease, so no renewal spends its refresh token
 * meanwhile; the hand-over to the machines runs after, under the team's. `by`, the person whose sign-in opens on
 * `also`, is the team server's connector. The team's server when `also`'s is now the team's, else undefined.
 */
export const toTeam = forAll("a sign-in that becomes the team's takes the place of every bot's", async (service: Service, team: string, also: McpScope, name: string, by?: string): Promise<McpServer | undefined> => {
  const { db } = service;
  const pick = await db.transaction(team, async (tx) => movers(tx, await serverGet(tx, TEAM, name), also, name));
  if (!pick || pick.theirs.length === 0) return undefined;
  const move = async () =>
    db.transaction(team, async (tx) => {
      // The server rows, then the sign-ins', in that order as everywhere: the team's first, then each bot's.
      const own = await serverGet(tx, TEAM, name, true);
      const now = await movers(tx, own, also, name);
      if (!now) return false;
      // Another sign-in became the newest since it was picked: the next round moves that one.
      if (!own && (now.keep === undefined || pick.keep === undefined || !sameScope(now.keep.scope, pick.keep.scope))) return false;
      const rows = new Map<string, Row | undefined>();
      for (const s of now.theirs) rows.set(scopeKey(s.scope).join("/"), await getRow(tx, s.scope, name, true));
      if (now.keep) {
        const keep = now.keep;
        // The token is on its bot's machine under the bot's scope: it is pushed again under the team's.
        // A person whose sign-in moves it is its connector; a carried-over one is an admin's to change.
        const connectedBy = by !== undefined && sameScope(keep.scope, also) ? { connectedBy: by } : {};
        await put(tx, { ...keep, scope: TEAM, ...connectedBy, headers: (keep.headers ?? []).map((v) => (isToken("header", v.name) ? { name: v.name, kind: "secret" as const } : v)) });
        const row = rows.get(scopeKey(keep.scope).join("/"));
        if (row) {
          const moved: Row = { ...row, scope: TEAM, record: { ...row.record, pushed: false } };
          await putRow(tx, moved);
          await ensureJob(tx, TEAM, name, 0);
          await show(tx, service, moved, () => {});
        }
      }
      for (const s of now.theirs) {
        if (s.scope.kind !== "project") continue;
        await removeServer(tx, s.scope, name);
        await removeRow(tx, s.scope, name);
        // Its machine forgets what it kept for the bot's copy, once it is online.
        if (valuesOf(s).some(([, v]) => (v.sealedOn ?? []).length > 0)) {
          await queueForget(tx, s.scope.machineId, secretScope(s.scope), name);
          await ensureForgets(tx);
        }
        await removed(tx, service, s.scope, name);
      }
      return now.theirs.some((s) => sameScope(s.scope, also));
    });
  const done = pick.keep ? await leased(service, team, pick.keep.scope, name, 25_000, move) : await move();
  await renewDue(service, team, TEAM, name);
  return done === true ? db.transaction(team, (tx) => serverGet(tx, TEAM, name)) : undefined;
});

/** A machine that keeps the server's token (`machinesOf`) but isn't recorded holding one: a bot's first machine, or
 * the hosted machine. */
async function lacking(tx: Tx, scope: McpScope, server: McpServer | undefined): Promise<boolean> {
  const holding = new Set(((server?.headers ?? []).find((v) => isToken("header", v.name))?.sealedOn ?? []).map((x) => x.machineId));
  return server !== undefined && (await machinesOf(tx, scope, server.name)).some((m) => !holding.has(m));
}

/**
 * Renews the sign-in's token when it is due, hands a token the machine missed to it, and takes one the sign-in no
 * longer has off it; nothing while another instance does.
 */
export async function renewDue(service: Service, team: string, scope: McpScope, name: string): Promise<void> {
  try {
    await leased(service, team, scope, name, 0, async () => {
      const at = service.clock.now();
      await renew(service, team, scope, name, (row) => (row.access !== undefined && due(row.record, at) && (row.record.retryMs === undefined || row.record.retryMs <= at) ? undefined : "later"));
      const now = await service.db.transaction(team, (tx) => getRow(tx, scope, name));
      // A machine offline now gets it on a later round.
      const lacks = now?.access && now.record.pushed ? await service.db.transaction(team, async (tx) => lacking(tx, scope, await serverGet(tx, scope, name))) : false;
      if (now?.access && (!now.record.pushed || lacks)) await push(service, team, scope, name).catch(() => {});
      else if (now && !now.access) await erase(service, team, scope, name).catch(() => {});
      // Off the hosted machine once no agent there gets it; back on it at the next agent's launch.
      if (now?.access) await takeBack(service, team, scope, name).catch((e) => console.warn(`MCP sign-in token not taken back: ${(e as Error).message}`));
    });
  } catch (e) {
    console.warn(`MCP sign-in not renewed: ${(e as Error).message}`);
  }
}

/** What `forget` hands back to revoke after its transaction: the token, opened, and where to revoke it. */
export type Revoke = { endpoint: string; client: oauth.Client; token: string; hint: string };

/**
 * The server was removed, or no longer signs in: forgets its sign-in in the caller's transaction (which has locked
 * the server's row first), and answers what to revoke where the service offers it, for `revokeLater` once that
 * transaction is over.
 */
export async function forget(tx: Tx, service: Service, scope: McpScope, name: string): Promise<Revoke | undefined> {
  const row = await getRow(tx, scope, name, true);
  if (!row) return undefined;
  await removeRow(tx, scope, name);
  const client = row.record.client;
  const endpoint = client?.revocationEndpoint;
  if (!client || endpoint === undefined) return undefined;
  const [sealedToken, hint] = row.refresh ? [row.refresh, "refresh_token"] : row.access ? [row.access, "access_token"] : [undefined, ""];
  if (!sealedToken) return undefined;
  try {
    return { endpoint, client: await tokenClient(tx, service, client), token: await openOwn(tx, service, sealedToken), hint };
  } catch {
    return undefined;
  }
}

export async function revokeLater(service: Service, team: string, revoke: Revoke | undefined): Promise<void> {
  if (!revoke) return;
  if (!(await oauth.revoke(callsAs(service), team, revoke.endpoint, revoke.client, revoke.token, revoke.hint))) console.info("the service didn't confirm an MCP token's revocation");
}

/**
 * Renews the server's token now, as when the server turned the token away before it was due. `seen` is the sealed
 * token the caller was turned away with: when another instance has replaced it meanwhile, that one is newer and is
 * kept, and nothing is renewed. Waits for a renewal under way elsewhere, then looks again.
 */
export async function renewNow(service: Service, team: string, scope: McpScope, name: string, seen: Uint8Array | undefined): Promise<Renewed> {
  const out = await leased(service, team, scope, name, 25_000, async () => {
    const renewed = await renew(service, team, scope, name, (row) => (!row.access ? "signed_out" : seen !== undefined && !sameBytes(row.access, seen) ? "yes" : undefined));
    if (renewed === "signed_out") await erase(service, team, scope, name).catch(() => {});
    return renewed;
  });
  return out === "busy" ? "later" : out;
}

/**
 * An agent's relay was turned away (`mcp_oauth_renew`), with the token whose print is `seen` when its node says so (an
 * older one doesn't: `seen` is undefined then). Under the sign-in's lease: a token replaced since (another relay's
 * call, or the job) is newer, so nothing is renewed or signed out, and the machine gets it if it lacks it. Else the
 * token is renewed now and handed to the machine before the answer; with `refused` (the token just renewed was turned
 * away too) the service no longer takes this sign-in, so the server is signed out, which Settings and the chat say, and
 * its token leaves the machine.
 */
export async function relayTurnedAway(service: Service, team: string, scope: McpScope, name: string, seen: string | undefined, refused: boolean): Promise<Renewed> {
  const out = await leased(service, team, scope, name, 25_000, async (): Promise<Renewed> => {
    const now = await service.db.transaction(team, async (tx) => {
      const row = await getRow(tx, scope, name);
      return row?.access ? { print: printOf(await openOwn(tx, service, row.access)), pushed: row.record.pushed ?? false } : undefined;
    });
    if (!now) {
      await erase(service, team, scope, name).catch(() => {});
      return "signed_out";
    }
    if (seen !== undefined && seen !== now.print) {
      if (!now.pushed) await push(service, team, scope, name).catch(() => {});
      return "yes";
    }
    if (!refused) {
      const renewed = await renew(service, team, scope, name, (row) => (!row.access ? "signed_out" : undefined));
      if (renewed === "signed_out") await erase(service, team, scope, name).catch(() => {});
      return renewed;
    }
    const ended = await service.db.transaction(team, async (tx) => {
      const row = await locked(tx, scope, name);
      if (!row?.access) return false;
      const host = row.record.client ? oauth.hostOf(row.record.client.issuer) : name;
      await signOut(tx, service, row, `${host} turned away the sign-in fleetd had just renewed, so you need to sign in again.`);
      return true;
    });
    if (ended) await erase(service, team, scope, name).catch(() => {});
    return "signed_out";
  });
  return out === "busy" ? "later" : out;
}

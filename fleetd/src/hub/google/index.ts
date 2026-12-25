// The workspace's Google accounts on a self-hosted hub: each a team server with a `provider`, reached by the hub itself
// through the workspace's own key (composio.ts), so no machine and no agent ever holds a key or a token. A person signs
// in on Google's page and comes back to `/oauth/google`; agents call its fixed tools through `google_tool` (calls.ts).
import { randomBytes } from "node:crypto";
import type { GoogleState, MailAccount, McpOauth, McpServer, McpTestResult, ProjectRef, ToolAbout } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { toolPolicy } from "../integrations/policy.ts";
import { BEFORE, NOT_BACK, notBack, oneFor, openOwn, PENDING_MS, removed, say, sealOwn, show } from "../mcp_oauth/index.ts";
import { forBot, MCP_SERVERS_MAX, mcpServers } from "../mcp_servers/index.ts";
import { mayConnect } from "../mcp_servers/rules.ts";
import { isoMs } from "../store/time.ts";
import { type Composio, ComposioError, composio, composioUser, GOOGLE_APPS, type MailWatch } from "./composio.ts";
import type { Mail } from "./deliveries.ts";
import { changeGoogle, type GoogleKept, type GooglePending, type GoogleRecord, googleRecord, sealedKey } from "./store.ts";
import { CANT_ADD, cantAdd, GOOGLE_TOOLS, nextGoogleName, UPDATE_APP } from "./tools.ts";

/** One Google change at a time, whichever account's: what a sign-in turns out to be is settled against them all. */
const ONE = "google";
const TEAM = { kind: "global" } as const;
const ISSUER = "https://accounts.google.com";

export type Http = (url: string, init?: RequestInit) => Promise<Response>;

const clientWith = (hub: Hub, key: string): Composio => {
  const baseUrl = process.env.FLEETD_COMPOSIO_URL?.trim();
  return composio({ key, http: hub.area<Http>("google_http", () => (url, init) => fetch(url, init)), ...(baseUrl ? { baseUrl } : {}) });
};

/** The service with the workspace's key; undefined while there is none that works. */
function client(hub: Hub): Composio | undefined {
  const sealed = sealedKey(hub);
  if (sealed === undefined || googleRecord(hub).keyBad) return undefined;
  return clientWith(hub, openOwn(hub, sealed));
}

export const googleState = (hub: Hub): GoogleState => ({ available: true, needsKey: sealedKey(hub) === undefined || googleRecord(hub).keyBad === true, several: true });

/** The team's Google servers, one per account. */
const googleServers = (hub: Hub): McpServer[] => mcpServers(hub).list(TEAM).filter((s) => s.provider !== undefined);
export const googleServer = (hub: Hub, name: string): McpServer | undefined => googleServers(hub).find((s) => s.name === name);

/** Its sign-in is kept in this area's own table. */
const showGoogle = (hub: Hub, name: string, change: (o: McpOauth) => void) => show(hub, { scope: TEAM, name, record: {} }, change);

/** The rows with a sign-in under way, and it. */
const pendings = (hub: Hub) => Object.entries(googleRecord(hub).rows).flatMap(([name, { pending }]) => (pending ? [{ name, pending }] : []));
/** The accounts signed in, by row. */
const accounts = (hub: Hub) => Object.entries(googleRecord(hub).rows).flatMap(([name, { account }]) => (account ? [{ name, account }] : []));
/** The account the server `name` is signed in to. */
export const accountOf = (hub: Hub, name: string) => googleRecord(hub).rows[name]?.account;

/** A failure of the service's as a person's call answers it. The key turned away is marked, so the app asks for one. */
function toolError(hub: Hub, e: unknown): Error {
  if (!(e instanceof ComposioError)) return e as Error;
  if (e.kind === "bad_key") keyRefused(hub);
  return new ToolError(e.kind === "refused" || e.kind === "bad_key" ? "invalid" : "failed", e.message);
}

export function keyRefused(hub: Hub): void {
  if (googleRecord(hub).keyBad) return;
  changeGoogle(hub, (r) => void (r.keyBad = true));
  for (const s of googleServers(hub)) showGoogle(hub, s.name, () => {});
}

/** Saves the workspace's own key once it works: it is tried first, and a key that doesn't changes nothing. */
export async function setKey(hub: Hub, key: string, authConfigId?: string): Promise<void> {
  const c = clientWith(hub, key);
  let config = authConfigId;
  try {
    if (config === undefined) config = await c.authConfig();
    else await c.checkAuthConfig(config);
  } catch (e) {
    // The new key, not the saved one: nothing is marked.
    if (e instanceof ComposioError) throw new ToolError("invalid", e.kind === "gone" ? "Composio has no such auth config in this key's project." : e.message);
    throw e;
  }
  await oneFor(hub, ONE, async () => {
    changeGoogle(
      hub,
      (r) => {
        r.authConfigId = config;
        delete r.keyBad;
        // Another project's deliveries are signed with another secret.
        delete r.mail;
      },
      sealOwn(hub, key),
    );
    // One that may hear of new mail, where the last one couldn't, is asked at once.
    hub.db.conn.query("UPDATE mail_watches SET watch_after_ms = 0, look_after_ms = 0").run();
    // A key of another project reaches none of what the one before it connected.
    for (const { account } of accounts(hub)) {
      const there = await c.account(account.accountId).catch((e: unknown) => e);
      if (there instanceof ComposioError && there.kind === "gone") signOut(hub, account.accountId, "The workspace's Composio key was changed.");
    }
  });
}

/** What the app asked of a sign-in: one account's server again, or another account. Neither: it knows of one account. */
export type Asked = { server?: string; add?: boolean };
const unused = (x: McpServer) => x.oauth?.signedInAt === undefined;

/**
 * The server a sign-in of `caller`'s is for, by the name it is to have: the one asked for; for another account one
 * nobody has signed in to yet, else a new one. An app from before a workspace had several asks for neither, and shows
 * only `google`: its sign-in is on that one, where `finish` lets it take no account's place. It is refused when that
 * one isn't signed in to and another is: it would wait for good for what it never shows.
 */
function rowFor(hub: Hub, caller: Caller, { server: named, add }: Asked): string {
  const s = mcpServers(hub);
  const servers = googleServers(hub);
  const { rows } = googleRecord(hub);
  const older = named === undefined && !add;
  // Another person's sign-in under way is theirs.
  const free = (x: McpServer) => unused(x) && (rows[x.name]?.pending?.personId ?? caller.person?.personId) === caller.person?.personId;
  const server = servers.find((x) => (older ? x.name === "google" && (!unused(x) || (free(x) && servers.every(unused))) : named === undefined ? free(x) : x.name === named));
  // One nobody finished signing in to is no one's yet.
  mayConnect(caller, server === undefined || unused(server) ? undefined : server);
  if (server) return server.name;
  if (named !== undefined) throw new ToolError("not_found", `There is no Google account named ${named}.`, "Open Connections and choose one that is there.");
  const team = s.list(TEAM);
  const next = nextGoogleName([...team, ...s.perBot()].map((x) => x.name));
  if (older && (servers.length > 0 || next !== "google")) throw new ToolError("invalid", `This ${CANT_ADD}`, UPDATE_APP);
  if (team.length >= MCP_SERVERS_MAX) throw new ToolError("invalid", `There are already ${MCP_SERVERS_MAX} connections, the most fleetd takes.`, "Remove one first.");
  return next;
}

/** Opens a sign-in for `caller`, to what was `asked` for: the address of Google's page, and
 * the server it is for. `back` is where its browser returns, and `returnTo` where the return page sends it on: the
 * caller's app, on its own computer. */
export async function connect(hub: Hub, caller: Caller, back: URL, returnTo: string, asked: Asked = {}): Promise<{ url: string; server: string }> {
  rowFor(hub, caller, asked);
  const c = client(hub);
  const kept = googleRecord(hub);
  if (c === undefined || kept.authConfigId === undefined) throw new ToolError("invalid", "Connecting Google needs this workspace's Composio key first.", "An owner or admin adds it in Connections.");
  const personId = caller.person!.personId;
  const state = randomBytes(24).toString("hex");
  const userId = composioUser(kept.workspace, personId);
  const callback = new URL(`${back.toString().replace(/\/+$/, "")}/oauth/google`);
  callback.searchParams.set("state", state);
  let link: { url: string; accountId: string };
  try {
    link = await c.link({ authConfigId: kept.authConfigId, userId, callbackUrl: callback.toString() });
  } catch (e) {
    throw toolError(hub, e);
  }
  return oneFor(hub, ONE, async () => {
    let name: string;
    try {
      name = rowFor(hub, caller, asked);
    } catch (e) {
      // It was disconnected meanwhile.
      changeGoogle(hub, (r) => void (r.leaving = [...(r.leaving ?? []), { accountId: link.accountId }]));
      throw e;
    }
    changeGoogle(hub, (r) => {
      drop(r, name, "pending");
      r.rows[name] = {
        ...r.rows[name],
        pending: { state, accountId: link.accountId, userId, authConfigId: kept.authConfigId!, startedMs: hub.clock.now(), personId, keyId: caller.keyId, returnTo, ...(asked.server !== undefined || asked.add ? { asked: true as const } : {}) },
      };
    });
    if (!googleServer(hub, name)) {
      mcpServers(hub).put({
        scope: TEAM,
        name,
        enabled: true,
        roles: { lead: true, writers: true, reviewers: true },
        transport: { type: "http", url: "https://workspace.google.com/" },
        provider: "composio",
        oauth: { status: "signed_out", issuer: ISSUER },
        updatedAt: isoMs(hub.clock.now()),
      });
    }
    showGoogle(hub, name, (o) => {
      o.signingIn = true;
      delete o.problem;
    });
    return { url: link.url, server: name };
  });
}

/** Queues what the row `name` holds under `what` to end at the service, and lets it go. */
function drop(r: GoogleRecord, name: string, what: "pending" | "account"): void {
  const row = r.rows[name];
  const held = row?.[what];
  if (row === undefined || held === undefined) return;
  const googleId = "googleId" in held ? held.googleId : undefined;
  if (googleId !== undefined) row.was = googleId;
  r.leaving = [...(r.leaving ?? []), { accountId: held.accountId, ...(googleId === undefined ? {} : { googleId }) }];
  delete row[what];
}

export type Finished = { account: string } | { failed: string } | { notYours: true };
const AGAIN = "Google's sign-in was cancelled or didn't finish. Try again.";
const USED = "This sign-in link was already used, or replaced by a newer one. Start again from fleetd.";

/** A browser came back from Google's page with `state`: where it goes on to, the starting app's own address on its
 * computer. Nothing is read or kept here: whose browser it is isn't known until that app answers (`finish`). */
export function returned(hub: Hub, state: string): Promise<{ to: string } | { failed: string }> {
  return oneFor(hub, ONE, async () => {
    const at = signIn(hub, state);
    if (at === undefined) return { failed: USED };
    if (at.pending.returnTo === undefined) return { failed: BEFORE };
    if (at.pending.returnedMs === undefined) changeGoogle(hub, (r) => void (r.rows[at.name]!.pending!.returnedMs = hub.clock.now()));
    return { to: at.pending.returnTo };
  });
}

const signIn = (hub: Hub, state: string) => pendings(hub).find((p) => p.pending.state === state);
/** Whether `state` is a Google sign-in under way. */
export const signingIn = (hub: Hub, state: string): boolean => signIn(hub, state) !== undefined;

/**
 * The row that already is the Google account `who`, by Google's own id; one that signed out before the hub kept that id,
 * by its address. `name`, the row being signed in, comes first.
 */
function rowOf(hub: Hub, name: string, who: { id: string; email: string }): string | undefined {
  const { rows } = googleRecord(hub);
  const its = (s: McpServer) => {
    const id = rows[s.name]?.account?.googleId ?? rows[s.name]?.was;
    return id === undefined ? s.oauth?.account?.toLowerCase() === who.email.toLowerCase() : id === who.id;
  };
  const same = googleServers(hub).filter(its);
  return (same.find((s) => s.name === name) ?? same[0])?.name;
}

/** `caller`'s device says its browser came back with `state` and the rest of `back`, the service's query: finished for
 * the device that started the sign-in alone, and only when that browser's own trip ended well for this sign-in's
 * account. What the account then is, is read from the service, never from the address. One that is another row's
 * already signs that row in again, and no second one is made. */
export function finish(hub: Hub, state: string, caller: Caller, back: URLSearchParams): Promise<Finished> {
  return oneFor(hub, ONE, async () => {
    const at = signIn(hub, state);
    if (at === undefined) return { failed: USED };
    const { name, pending } = at;
    if (pending.keyId === undefined) return { failed: BEFORE };
    if (pending.keyId !== caller.keyId) return { notYours: true };
    const c = client(hub);
    try {
      if (hub.clock.now() - pending.startedMs > PENDING_MS) return failed(hub, at, "This sign-in took over 15 minutes. Try again.");
      if (c === undefined) return failed(hub, at, "The workspace's Composio key no longer works.");
      // A project that holds a sign-in until its browser's session is handed back, by the person who began it: the
      // session says how the trip ended. With none, the address must say this sign-in's own account succeeded.
      const sessionUri = back.get("session_uri");
      if (sessionUri && sessionUri.length <= 200) {
        if ((await c.completeAuth({ userId: pending.userId, sessionUri })).accountId !== pending.accountId) return failed(hub, at, AGAIN);
      } else if (back.get("status") !== "success" || back.get("connected_account_id") !== pending.accountId) return failed(hub, at, AGAIN);
      const now = await c.account(pending.accountId);
      if (!now.active || now.userId !== pending.userId) return failed(hub, at, AGAIN);
      if (now.missing.length === GOOGLE_APPS.length) return failed(hub, at, "Nothing was ticked on Google's page. Try again and tick what your bots may use.");
      const who = await c.who({ userId: pending.userId, accountId: pending.accountId });
      // Disconnected, or begun again, while Google was asked.
      if (signIn(hub, state) === undefined || !googleServer(hub, name)) return { failed: USED };
      const its = rowOf(hub, name, who);
      if (its === undefined && !pending.asked && !googleServers(hub).every(unused)) return failed(hub, at, cantAdd(who.email));
      const to = its ?? name;
      if (to !== name) {
        try {
          mayConnect(caller, googleServer(hub, to));
        } catch (e) {
          if (!(e instanceof ToolError)) throw e;
          return failed(hub, at, `${who.email} was connected by someone else: only they or an admin sign in to it again.`);
        }
      }
      changeGoogle(hub, (r) => {
        delete r.rows[name]!.pending;
        // One of its own still open would only repeat this.
        drop(r, to, "pending");
        drop(r, to, "account");
        r.rows[to] = { account: { accountId: pending.accountId, userId: pending.userId, googleId: who.id, authConfigId: pending.authConfigId } };
      });
      if (to !== name) leaveRow(hub, name, `${who.email} is already connected here.`);
      mcpServers(hub).put({ ...googleServer(hub, to)!, connectedBy: pending.personId });
      showGoogle(hub, to, (o) => {
        o.status = "connected";
        o.signingIn = false;
        o.signedInAt = isoMs(hub.clock.now());
        o.account = who.email;
        o.missing = now.missing;
        delete o.problem;
      });
      mcpServers(hub).untested(TEAM, to);
      void leave(hub);
      return { account: who.email };
    } catch (e) {
      if (e instanceof ComposioError && e.kind === "bad_key") keyRefused(hub);
      return failed(hub, at, e instanceof ComposioError && e.kind !== "gone" ? e.message : AGAIN);
    }
  });
}

/** The sign-in opened on `name` turned out to be another row's: one made for it goes, any other stays as it was. */
function leaveRow(hub: Hub, name: string, problem: string): void {
  if (googleServer(hub, name)?.oauth?.signedInAt !== undefined) return ended(hub, name, problem);
  changeGoogle(hub, (r) => void delete r.rows[name]);
  mcpServers(hub).remove(TEAM, name);
  mcpServers(hub).untested(TEAM, name);
  removed(hub, TEAM, name);
}

/** The sign-in under way on `name` is over, with nothing signed in: one that works stays as it was. */
const ended = (hub: Hub, name: string, problem: string): void =>
  showGoogle(hub, name, (o) => {
    o.signingIn = false;
    if (o.status !== "connected") o.problem = problem;
  });

/** A sign-in that came to nothing. One that was to replace a working one leaves that as it was. */
function failed(hub: Hub, { name, pending }: { name: string; pending: GooglePending }, problem: string): Finished {
  if (signIn(hub, pending.state) !== undefined) {
    changeGoogle(hub, (r) => drop(r, name, "pending"));
    ended(hub, name, problem);
    void leave(hub);
  }
  return { failed: problem };
}

/** Google or the service ended the sign-in `accountId`: no bot can use it until a person signs in again, and the lead
 * of each bot that has it hears so. */
export function signOut(hub: Hub, accountId: string, problem: string): void {
  const name = accounts(hub).find((x) => x.account.accountId === accountId)?.name;
  if (name === undefined) return;
  changeGoogle(hub, (r) => drop(r, name, "account"));
  signedOut(hub, name, problem);
}

function signedOut(hub: Hub, name: string, problem: string): void {
  const server = googleServer(hub, name);
  if (!server) return;
  showGoogle(hub, name, (o) => {
    o.status = "signed_out";
    o.problem = problem;
  });
  const called = server.oauth?.account ? `Google (${server.oauth.account})` : "Google";
  const gets = (r: ProjectRef) => server.enabled && forBot(server, r);
  say(hub, { scope: TEAM, name: called }, `${called} signed out`, `${problem} No bot can use it until you sign in again in Connections.`, problem, gets);
}

/** The team's server `name` was removed: no call finds it from now on. Its access ends at the service and at Google
 * next. */
export function disconnect(hub: Hub, name: string): void {
  if (googleRecord(hub).rows[name] === undefined) return;
  changeGoogle(hub, (r) => {
    drop(r, name, "pending");
    drop(r, name, "account");
    delete r.rows[name];
  });
  void leave(hub);
}

/**
 * Ends what is queued: its access at Google, unless a connection here now is the same Google account's (Google ends
 * an account's access whole), then the connection at the service. While a sign-in is open nothing is revoked: its person
 * may have allowed it at Google already, and it could be the same account's. One whose browser never came back may have
 * been allowed all the same: whose it is, is asked once no other is open. What fails stays queued for the loop.
 */
export async function leave(hub: Hub): Promise<void> {
  if ((googleRecord(hub).leaving ?? []).length === 0) return;
  await oneFor(hub, `${ONE} leaving`, async () => {
    for (const gone of googleRecord(hub).leaving ?? []) {
      const c = client(hub);
      if (c === undefined) return;
      try {
        let { googleId } = gone;
        if (googleId === undefined) {
          if (pendings(hub).length > 0) continue;
          if (accounts(hub).length > 0) googleId = await allowedBy(c, gone.accountId);
          // Begun again while the service was asked.
          if (pendings(hub).length > 0) continue;
        }
        const here = accounts(hub).map((x) => x.account.googleId);
        if (here.length === 0 || (googleId !== undefined && !here.includes(googleId))) {
          if (pendings(hub).length > 0) continue;
          await c.revoke(gone.accountId);
        }
        await c.remove(gone.accountId);
      } catch (e) {
        if (e instanceof ComposioError && e.kind === "bad_key") keyRefused(hub);
        console.warn("the Google connection's access hasn't ended yet:", (e as Error).message);
        continue;
      }
      changeGoogle(hub, (r) => {
        r.leaving = (r.leaving ?? []).filter((x) => x.accountId !== gone.accountId);
        if (r.leaving.length === 0) delete r.leaving;
      });
    }
  });
}

/** Google's id of the account that allowed a sign-in which never finished here; undefined when none did. */
async function allowedBy(c: Composio, accountId: string): Promise<string | undefined> {
  try {
    const { active, userId } = await c.account(accountId);
    return active ? (await c.who({ userId, accountId })).id : undefined;
  } catch (e) {
    if (e instanceof ComposioError && e.kind === "gone") return undefined;
    throw e;
  }
}

/** Asks the service for the account itself, on no machine. */
export async function testGoogle(hub: Hub, server: McpServer): Promise<McpTestResult> {
  const account = accountOf(hub, server.name);
  const signIn = (error: string): McpTestResult => ({ tools: [], error, signIn: true });
  if (server.oauth?.status !== "connected" || account === undefined) return signIn(server.oauth?.problem ?? "Google asks you to sign in.");
  const c = client(hub);
  if (c === undefined) return { tools: [], error: "The workspace's Composio key no longer works." };
  try {
    if ((await c.account(account.accountId)).active) {
      return { tools: GOOGLE_TOOLS.map((t) => ({ name: t.name, description: t.description, readOnly: t.annotations.readOnlyHint, policy: toolPolicy(server, t.name) })) };
    }
  } catch (e) {
    if (!(e instanceof ComposioError)) throw e;
    if (e.kind === "bad_key") keyRefused(hub);
    if (e.kind !== "gone") return { tools: [], error: e.message };
  }
  signOut(hub, account.accountId, ENDED);
  return signIn(ENDED);
}

export const ENDED = "Google's sign-in has ended.";

/** What one agent's call came to: text for it to read. */
export type Ran = { text: string; isError?: true };

const keepSession = (hub: Hub, name: string, account: GoogleKept, session: string): void => {
  if (session === account.session) return;
  changeGoogle(hub, (r) => {
    const its = r.rows[name]?.account;
    if (its?.accountId === account.accountId) its.session = session;
  });
};

/** What a call as the server `name`'s account names by an id alone, for its approval card. Throws what the service
 * does: the call itself, once approved, says what is wrong with the sign-in or the key. */
export async function aboutGoogle(hub: Hub, name: string, tool: string, args: unknown): Promise<ToolAbout | undefined> {
  const account = accountOf(hub, name);
  const c = client(hub);
  if (account === undefined || c === undefined) return undefined;
  const { googleId: _, ...at } = account;
  const { about, session } = await c.about({ ...at, tool, arguments: args });
  if (session !== undefined) keepSession(hub, name, account, session);
  return about;
}

/** Runs one of the fixed tools as the server `name`'s account, for a call the hub has let through (calls.ts). */
export async function runGoogle(hub: Hub, name: string, tool: string, args: unknown): Promise<Ran> {
  const account = accountOf(hub, name);
  const c = client(hub);
  const no = (text: string): Ran => ({ text, isError: true });
  if (account === undefined) return no(`${ENDED} ${ASK_SIGN_IN}`);
  if (c === undefined) return no("Google can't be used: the workspace's Composio key no longer works. Ask an owner or admin to replace it in Connections. Until then, carry on without Google and say so in your result.");
  try {
    const { googleId: _, ...at } = account;
    const { text, session } = await c.execute({ ...at, tool, arguments: args });
    keepSession(hub, name, account, session);
    return { text };
  } catch (e) {
    if (!(e instanceof ComposioError)) throw e;
    if (e.kind === "expired") {
      signOut(hub, account.accountId, ENDED);
      return no(`${e.message} ${ASK_SIGN_IN}`);
    }
    if (e.kind === "bad_key") keyRefused(hub);
    return no(e.kind === "scope" ? `${e.message} ${ASK_TICK}` : e.message);
  }
}

export const ASK_SIGN_IN = "Ask the person to sign in to Google again in Connections. Until then, carry on without it and say so in your result.";
export const ASK_TICK = "Ask the person to sign in to Google again in Connections and tick it on Google's page.";

/** The loop's step: sign-ins left open end, what is queued is ended, and a workspace that moved here without its
 * Google access (it isn't exported) says so. */
export async function tidyGoogle(hub: Hub): Promise<void> {
  for (const at of pendings(hub)) {
    if (hub.clock.now() - at.pending.startedMs > PENDING_MS) await oneFor(hub, ONE, async () => void failed(hub, at, AGAIN));
    else if (notBack(at.pending, hub.clock.now())) await oneFor(hub, ONE, async () => void failed(hub, at, NOT_BACK));
  }
  for (const s of googleServers(hub)) {
    if (s.oauth?.status === "connected" && accountOf(hub, s.name) === undefined) signedOut(hub, s.name, "The workspace moved, and Google's sign-in didn't move with it.");
  }
  await leave(hub);
}

// ---- new mail (automations/mail_watch.ts) ----------------------------------------------------------------------------

/** The server `name` as the bot `r` may hear new mail through it now, or in words why it can't. */
export function mailServer(hub: Hub, r: ProjectRef, name: string): { address: string; account: GoogleKept } | string {
  const server = googleServer(hub, name);
  const account = accountOf(hub, name);
  if (server === undefined) return "Google was disconnected.";
  const address = server.oauth?.account ?? name;
  if (server.oauth?.status !== "connected" || account === undefined) return `${address} signed out of Google. Sign in again in Connections, then switch this on.`;
  if (!server.enabled || !server.roles.lead || !forBot(server, r)) return `This bot can't use ${address} any more.`;
  if (server.oauth.missing?.includes("Gmail")) return `Gmail wasn't allowed when ${address} signed in. Sign in again in Connections and tick it.`;
  return { address, account };
}

/** The accounts the bot `r` can hear new mail of. */
export const mailAccounts = (hub: Hub, r: ProjectRef): MailAccount[] =>
  googleServers(hub).flatMap(({ name }) => {
    const at = mailServer(hub, r, name);
    return typeof at === "string" ? [] : [{ name, account: at.address }];
  });

/** Runs `ask` with the workspace's key as the server `name`'s account; a sign-in or a key that ended is marked as such. */
async function asAccount<T>(hub: Hub, name: string | undefined, ask: (c: Composio, account: GoogleKept) => Promise<T>): Promise<T> {
  const c = client(hub);
  const account = name === undefined ? undefined : accountOf(hub, name);
  if (c === undefined) throw new ComposioError("bad_key", "The workspace's Composio key no longer works. An owner or admin replaces it in Connections.");
  if (name !== undefined && account === undefined) throw new ComposioError("expired", ENDED);
  try {
    return await ask(c, account!);
  } catch (e) {
    if (e instanceof ComposioError && e.kind === "expired" && account !== undefined) signOut(hub, account.accountId, ENDED);
    if (e instanceof ComposioError && e.kind === "bad_key") keyRefused(hub);
    throw e;
  }
}

/** The mails of the server `name`'s account that match `query` since `sinceMs`, one page. */
export const mailSince = (hub: Hub, name: string, query: string, sinceMs: number, page?: string): Promise<{ mails: Mail[]; page?: string }> =>
  asAccount(hub, name, async (c, account) => {
    const { googleId: _, ...at } = account;
    const { session, ...found } = await c.mailSince(at, query, sinceMs, page);
    keepSession(hub, name, account, session);
    return found;
  });

/** Has new mail of the server `name`'s account that matches `query` told at `url`. */
export const watchMail = (hub: Hub, name: string, query: string, url: string): Promise<MailWatch> =>
  asAccount(hub, name, async (c, account) => {
    if (googleRecord(hub).mail?.url !== url) {
      const { secret } = await c.deliveries(url);
      const sealed = Buffer.from(sealOwn(hub, secret)).toString("base64");
      changeGoogle(hub, (r) => void (r.mail = { url, secret: sealed }));
    }
    return c.watchMail({ userId: account.userId, accountId: account.accountId, query, url });
  });

/** Ends a watch at the service. */
export const unwatchMail = (hub: Hub, triggerId: string): Promise<void> => asAccount(hub, undefined, (c) => c.unwatchMail(triggerId));

/** What the service signs its deliveries with; undefined before the first watch. */
export function mailSecret(hub: Hub): string | undefined {
  const sealed = googleRecord(hub).mail?.secret;
  return sealed === undefined ? undefined : openOwn(hub, new Uint8Array(Buffer.from(sealed, "base64")));
}

/** The next watch asks the service for its secret again: deliveries stopped coming. */
export const forgetMailSecret = (hub: Hub): void => void changeGoogle(hub, (r) => void delete r.mail);

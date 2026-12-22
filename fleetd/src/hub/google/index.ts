// The workspace's Google connection on a self-hosted hub: one team server with a `provider`, reached by the hub itself
// through the workspace's own key (composio.ts), so no machine and no agent ever holds a key or a token. A person signs
// in on Google's page and comes back to `/oauth/google`; agents call its fixed tools through `google_tool` (calls.ts).
import { randomBytes } from "node:crypto";
import type { GoogleState, McpOauth, McpServer, McpTestResult, ToolAbout } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { toolPolicy } from "../integrations/policy.ts";
import { BEFORE, NOT_BACK, notBack, oneFor, openOwn, PENDING_MS, say, sealOwn, show } from "../mcp_oauth/index.ts";
import { MCP_SERVERS_MAX, mcpServers } from "../mcp_servers/index.ts";
import { mayConnect } from "../mcp_servers/rules.ts";
import { isoMs } from "../store/time.ts";
import { type Composio, ComposioError, composio, composioUser, GOOGLE_APPS } from "./composio.ts";
import { changeGoogle, type GoogleKept, type GooglePending, googleRecord, sealedKey } from "./store.ts";
import { GOOGLE_TOOLS } from "./tools.ts";

export const GOOGLE = "google";
const TEAM = { kind: "global" } as const;
const ISSUER = "https://accounts.google.com";
/** The server as `show` and `say` take it: its sign-in is kept in this area's own table. */
const ROW = { scope: TEAM, name: GOOGLE, record: {} };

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

export const googleState = (hub: Hub): GoogleState => ({ available: true, needsKey: sealedKey(hub) === undefined || googleRecord(hub).keyBad === true });

/** The team's Google server, whoever holds its access. */
export const googleServer = (hub: Hub): McpServer | undefined => {
  const s = mcpServers(hub).get(TEAM, GOOGLE);
  return s?.provider === undefined ? undefined : s;
};

const showGoogle = (hub: Hub, change: (o: McpOauth) => void) => show(hub, ROW, change);

/** A failure of the service's as a person's call answers it. The key turned away is marked, so the app asks for one. */
function toolError(hub: Hub, e: unknown): Error {
  if (!(e instanceof ComposioError)) return e as Error;
  if (e.kind === "bad_key") keyRefused(hub);
  return new ToolError(e.kind === "refused" || e.kind === "bad_key" ? "invalid" : "failed", e.message);
}

export function keyRefused(hub: Hub): void {
  if (googleRecord(hub).keyBad) return;
  changeGoogle(hub, (r) => void (r.keyBad = true));
  if (googleServer(hub)) showGoogle(hub, () => {});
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
  await oneFor(hub, GOOGLE, async () => {
    const before = changeGoogle(
      hub,
      (r) => {
        r.authConfigId = config;
        delete r.keyBad;
      },
      sealOwn(hub, key),
    );
    if (before.account === undefined) return;
    // A key of another project reaches none of what the one before it connected.
    const there = await c.account(before.account.accountId).catch((e: unknown) => e);
    if (there instanceof ComposioError && there.kind === "gone") signOut(hub, before.account.accountId, "The workspace's Composio key was changed.");
  });
}

/** Opens a sign-in for `caller`: the address of Google's page. `back` is where its browser returns, and `returnTo`
 * where the return page sends it on: the caller's app, on its own computer. */
export async function connect(hub: Hub, caller: Caller, back: URL, returnTo: string): Promise<string> {
  const s = mcpServers(hub);
  const named = s.get(TEAM, GOOGLE);
  if (named && named.provider === undefined) {
    throw new ToolError("invalid", "A connection named google is already here.", "Remove it in Connections, then connect Google.");
  }
  // One nobody finished signing in to is no one's yet.
  mayConnect(caller, named?.oauth?.signedInAt === undefined ? undefined : named);
  if (!named && s.list(TEAM).length >= MCP_SERVERS_MAX) throw new ToolError("invalid", `There are already ${MCP_SERVERS_MAX} connections, the most fleetd takes.`, "Remove one first.");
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
  return oneFor(hub, GOOGLE, async () => {
    changeGoogle(hub, (r) => {
      drop(r, "pending");
      r.pending = { state, accountId: link.accountId, userId, authConfigId: kept.authConfigId!, startedMs: hub.clock.now(), personId, keyId: caller.keyId, returnTo };
    });
    if (!googleServer(hub)) {
      s.put({
        scope: TEAM,
        name: GOOGLE,
        enabled: true,
        roles: { lead: true, writers: true, reviewers: true },
        transport: { type: "http", url: "https://workspace.google.com/" },
        provider: "composio",
        oauth: { status: "signed_out", issuer: ISSUER },
        updatedAt: isoMs(hub.clock.now()),
      });
    }
    showGoogle(hub, (o) => {
      o.signingIn = true;
      delete o.problem;
    });
    return link.url;
  });
}

/** Queues what `r` holds under `what` to end at the service, and lets it go. */
function drop(r: ReturnType<typeof googleRecord>, what: "pending" | "account"): void {
  const held = r[what];
  if (held === undefined) return;
  r.leaving = [...(r.leaving ?? []), { accountId: held.accountId, ...("googleId" in held ? { googleId: held.googleId } : {}) }];
  delete r[what];
}

export type Finished = { account: string } | { failed: string } | { notYours: true };
const AGAIN = "Google's sign-in was cancelled or didn't finish. Try again.";
const USED = "This sign-in link was already used, or replaced by a newer one. Start again from fleetd.";

/** A browser came back from Google's page with `state`: where it goes on to, the starting app's own address on its
 * computer. Nothing is read or kept here: whose browser it is isn't known until that app answers (`finish`). */
export function returned(hub: Hub, state: string): Promise<{ to: string } | { failed: string }> {
  return oneFor(hub, GOOGLE, async () => {
    const pending = googleRecord(hub).pending;
    if (pending?.state !== state) return { failed: USED };
    if (pending.returnTo === undefined) return { failed: BEFORE };
    if (pending.returnedMs === undefined) changeGoogle(hub, (r) => void (r.pending!.returnedMs = hub.clock.now()));
    return { to: pending.returnTo };
  });
}

/** Whether `state` is the Google sign-in under way. */
export const signingIn = (hub: Hub, state: string): boolean => googleRecord(hub).pending?.state === state;

/** The device `by` says its browser came back with `state` and the rest of `back`, the service's query: finished for
 * the device that started the sign-in alone, and only when that browser's own trip ended well for this sign-in's
 * account. What the account then is, is read from the service, never from the address. */
export function finish(hub: Hub, state: string, by: string, back: URLSearchParams): Promise<Finished> {
  return oneFor(hub, GOOGLE, async () => {
    const pending = googleRecord(hub).pending;
    if (pending?.state !== state) return { failed: USED };
    if (pending.keyId === undefined) return { failed: BEFORE };
    if (pending.keyId !== by) return { notYours: true };
    const c = client(hub);
    try {
      if (hub.clock.now() - pending.startedMs > PENDING_MS) return failed(hub, pending, "This sign-in took over 15 minutes. Try again.");
      if (c === undefined) return failed(hub, pending, "The workspace's Composio key no longer works.");
      // A project that holds a sign-in until its browser's session is handed back, by the person who began it: the
      // session says how the trip ended. With none, the address must say this sign-in's own account succeeded.
      const sessionUri = back.get("session_uri");
      if (sessionUri && sessionUri.length <= 200) {
        if ((await c.completeAuth({ userId: pending.userId, sessionUri })).accountId !== pending.accountId) return failed(hub, pending, AGAIN);
      } else if (back.get("status") !== "success" || back.get("connected_account_id") !== pending.accountId) return failed(hub, pending, AGAIN);
      const now = await c.account(pending.accountId);
      if (!now.active || now.userId !== pending.userId) return failed(hub, pending, AGAIN);
      if (now.missing.length === GOOGLE_APPS.length) return failed(hub, pending, "Nothing was ticked on Google's page. Try again and tick what your bots may use.");
      const who = await c.who({ userId: pending.userId, accountId: pending.accountId });
      // Disconnected, or begun again, while Google was asked.
      if (googleRecord(hub).pending?.state !== state || !googleServer(hub)) return { failed: USED };
      changeGoogle(hub, (r) => {
        delete r.pending;
        drop(r, "account");
        r.account = { accountId: pending.accountId, userId: pending.userId, googleId: who.id, authConfigId: pending.authConfigId };
      });
      mcpServers(hub).put({ ...googleServer(hub)!, connectedBy: pending.personId });
      showGoogle(hub, (o) => {
        o.status = "connected";
        o.signingIn = false;
        o.signedInAt = isoMs(hub.clock.now());
        o.account = who.email;
        o.missing = now.missing;
        delete o.problem;
      });
      mcpServers(hub).untested(TEAM, GOOGLE);
      void leave(hub);
      return { account: who.email };
    } catch (e) {
      if (e instanceof ComposioError && e.kind === "bad_key") keyRefused(hub);
      return failed(hub, pending, e instanceof ComposioError && e.kind !== "gone" ? e.message : AGAIN);
    }
  });
}

/** A sign-in that came to nothing. One that was to replace a working one leaves that as it was. */
function failed(hub: Hub, pending: GooglePending, problem: string): Finished {
  if (googleRecord(hub).pending?.state === pending.state) {
    changeGoogle(hub, (r) => drop(r, "pending"));
    showGoogle(hub, (o) => {
      o.signingIn = false;
      if (o.status !== "connected") o.problem = problem;
    });
    void leave(hub);
  }
  return { failed: problem };
}

/** Google or the service ended the sign-in `accountId`: no bot can use it until a person signs in again, and each
 * lead hears so. */
export function signOut(hub: Hub, accountId: string, problem: string): void {
  if (googleRecord(hub).account?.accountId !== accountId) return;
  changeGoogle(hub, (r) => drop(r, "account"));
  signedOut(hub, problem);
}

function signedOut(hub: Hub, problem: string): void {
  if (!googleServer(hub)) return;
  showGoogle(hub, (o) => {
    o.status = "signed_out";
    o.problem = problem;
  });
  say(hub, { ...ROW, name: "Google" }, "Google signed out", `${problem} No bot can use it until you sign in again in Connections.`, problem);
}

/** The team's server was removed: no call finds it from now on. Its access ends at the service and at Google next. */
export function disconnect(hub: Hub): void {
  if (sealedKey(hub) === undefined && googleRecord(hub).account === undefined) return;
  changeGoogle(hub, (r) => {
    drop(r, "pending");
    drop(r, "account");
  });
  void leave(hub);
}

/**
 * Ends what is queued: its access at Google, unless the connection here now is the same Google account's (Google ends
 * an account's access whole), then the connection at the service. A sign-in whose browser never came back may have been
 * allowed at Google all the same: whose it is, is asked once no other sign-in is open, which could be the same
 * account's. What fails stays queued for the loop.
 */
export async function leave(hub: Hub): Promise<void> {
  if ((googleRecord(hub).leaving ?? []).length === 0) return;
  await oneFor(hub, `${GOOGLE} leaving`, async () => {
    for (const gone of googleRecord(hub).leaving ?? []) {
      const c = client(hub);
      if (c === undefined) return;
      try {
        let { googleId } = gone;
        if (googleId === undefined) {
          if (googleRecord(hub).pending !== undefined) continue;
          if (googleRecord(hub).account !== undefined) googleId = await allowedBy(c, gone.accountId);
          // Begun again while the service was asked.
          if (googleRecord(hub).pending !== undefined) continue;
        }
        const { account } = googleRecord(hub);
        if (account === undefined || (googleId !== undefined && account.googleId !== googleId)) await c.revoke(gone.accountId);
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
  const account = googleRecord(hub).account;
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

const keepSession = (hub: Hub, account: GoogleKept, session: string): void => {
  if (session === account.session) return;
  changeGoogle(hub, (r) => {
    if (r.account?.accountId === account.accountId) r.account.session = session;
  });
};

/** What a call names by an id alone, for its approval card. Throws what the service does: the call itself, once
 * approved, says what is wrong with the sign-in or the key. */
export async function aboutGoogle(hub: Hub, tool: string, args: unknown): Promise<ToolAbout | undefined> {
  const account = googleRecord(hub).account;
  const c = client(hub);
  if (account === undefined || c === undefined) return undefined;
  const { googleId: _, ...at } = account;
  const { about, session } = await c.about({ ...at, tool, arguments: args });
  if (session !== undefined) keepSession(hub, account, session);
  return about;
}

/** Runs one of the fixed tools for a call the hub has let through (calls.ts). */
export async function runGoogle(hub: Hub, tool: string, args: unknown): Promise<Ran> {
  const account = googleRecord(hub).account;
  const c = client(hub);
  const no = (text: string): Ran => ({ text, isError: true });
  if (account === undefined) return no(`${ENDED} ${ASK_SIGN_IN}`);
  if (c === undefined) return no("Google can't be used: the workspace's Composio key no longer works. Ask an owner or admin to replace it in Connections. Until then, carry on without Google and say so in your result.");
  try {
    const { googleId: _, ...at } = account;
    const { text, session } = await c.execute({ ...at, tool, arguments: args });
    keepSession(hub, account, session);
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

/** The loop's step: a sign-in left open ends, what is queued is ended, and a workspace that moved here without its
 * Google access (it isn't exported) says so. */
export async function tidyGoogle(hub: Hub): Promise<void> {
  const { pending } = googleRecord(hub);
  if (pending !== undefined && hub.clock.now() - pending.startedMs > PENDING_MS) await oneFor(hub, GOOGLE, async () => void failed(hub, pending, AGAIN));
  else if (pending !== undefined && notBack(pending, hub.clock.now())) await oneFor(hub, GOOGLE, async () => void failed(hub, pending, NOT_BACK));
  if (googleServer(hub)?.oauth?.status === "connected" && googleRecord(hub).account === undefined) signedOut(hub, "The workspace moved, and Google's sign-in didn't move with it.");
  await leave(hub);
}

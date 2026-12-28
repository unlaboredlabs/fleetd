// Connecting Google: Connect asks Composio for a sign-in link for this person in this workspace and gives the app the
// service's own start page (./browser.ts), which leads only that person's browser on to Google and takes it back. A
// sign-in's state works once, for 15 minutes, while the device that started it is still signed in; the account it names
// was kept here at the start, never read from what the browser brings. Until it is finished no tool call can use it
// (`live`), and one that never is has its access revoked and is deleted.
import { randomBytes } from "node:crypto";
import type { McpServer } from "fleetd/contracts";
import { ComposioError, composioUser, GOOGLE_APPS } from "fleetd/hub/google/composio";
import { cantAdd } from "fleetd/hub/google/tools";
import { mayConnect } from "fleetd/hub/mcp_servers/rules";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere } from "../auth.ts";
import { addJob, type Call, perInstance, type Service, type Tx } from "../area.ts";
import { getKey } from "../keys/index.ts";
import { workspaceName } from "../workspace.ts";
import { ports } from "../mcp_servers/ports.ts";
import { count, get, MCP_SERVERS_MAX } from "../mcp_servers/store.ts";
import { ownGoogle } from "../plugs/own.ts";
import { composio, countRoom, eraseGoogleAccount, googleAlreadyAt, googleChosen, googleOpen, wakeErasures } from "../plugs/sign_in.ts";
import { webAddress } from "../web/origin.ts";
import { called, connected, ended, googles, isGoogle, joined, NAME, nameForNew, SCOPE, starting, theOne, withoutAccount } from "./server.ts";
import { ADDING, begin, claim, giveUp, type Pending, peek, settle, SIGN_IN_MS } from "./store.ts";

/** Ends a sign-in nobody finished, a minute after it could be. */
export const JOB = "google.sign_in_over";

/** What Connect opens, and where Composio sends the browser back (./browser.ts). */
export const START_PATH = "/oauth/google/start";
export const RETURN_PATH = "/oauth/google";
export const CONNECT_AGAIN = "Connect Google again from fleetd.";

/** A team on a key of its own reads what Composio says of it: it alone can put that right. */
const plain = (error: unknown): string =>
  error instanceof ComposioError && ownGoogle() ? error.message : error instanceof ComposioError && error.kind === "rate" ? "Too many people are connecting Google right now: try again in a minute." : "Connecting Google isn't working right now, on fleetd's side: try again later.";

/** `server`: the connection it was for; the workspace's one in a job from before it had several. */
export async function signInOver(tx: Tx, service: Service, { accountId, server = NAME }: { accountId: string; server?: string }, why = "The sign-in wasn't finished within 15 minutes. Connect Google again."): Promise<void> {
  await giveUp(tx, accountId);
  await ended(tx, service, server, why);
  wakeErasures(service);
}

/** Whether `by` may change the connection `server`. */
function mayChange(by: Parameters<typeof mayConnect>[0], server: McpServer): void {
  try {
    mayConnect(by, server);
  } catch (error) {
    if (error instanceof ToolError && by.person) throw new ToolError("forbidden", `${called(server)} was connected by someone else: only they or an admin change or disconnect it.`, "Ask them or an admin.");
    throw error;
  }
}

/** `server`: the connection to sign in again. `add`: another account. Neither: the first one, or an app that doesn't say which. */
type Asks = { server?: string; add?: boolean };

/** The connection a sign-in of `caller`'s goes on, and whether it may only sign in an account that is or was here. */
async function target(tx: Tx, caller: Call["caller"], { server: named, add }: Asks): Promise<Pick<Pending, "server" | "sameOnly">> {
  // Only a person connects, whichever it is.
  mayConnect(caller, undefined);
  const all = await googles(tx);
  const there = all.some((s) => s.oauth?.signedInAt !== undefined);
  const adds = named === undefined && add === true;
  // It may be meant for any of them: on `google` it would end a sign-in under way there, or be refused as someone else's.
  // With none signed in to yet it is the first one's, whatever row an unfinished sign-in left.
  if (named === undefined && !adds && there && all.some((s) => s.name !== NAME)) throw new ToolError("invalid", "This sign-in doesn't say which Google account it is for.", "Update the app, or reload the page in a browser, then press Reconnect on that account in Connections.");
  if (adds && !ADDING.on && there) throw new ToolError("failed", "Another Google account can't be added right now. The ones already connected keep working.");
  const { personId } = caller.person as { personId: string };
  const server = named ?? (await (adds && ADDING.on ? nameForNew : theOne)(tx, personId));
  const found = await get(tx, SCOPE, server);
  if (named !== undefined && (!found || !isGoogle(found))) throw new ToolError("not_found", `There is no Google account named ${named}.`, "Open Connections and choose one that is there.");
  // One nobody ever signed in is no one's yet.
  if (found?.oauth?.signedInAt !== undefined) mayChange(caller, found);
  if (!found) {
    if ((await count(tx, SCOPE)) >= MCP_SERVERS_MAX) throw new ToolError("invalid", `There are already ${MCP_SERVERS_MAX} MCP servers for every bot, the most fleetd takes.`, "Remove one first.");
    await countRoom(tx, "mcp_servers");
  }
  // An app that shows one account would add one its person never sees. Where none can be added, it replaces the only one, as it always has.
  return { server, sameOnly: named === undefined && !adds && ADDING.on };
}

const authConfigs = perInstance((): { id?: string } => ({}));

/** A sign-in for `userId`: the page to open, the account it makes at Composio, and the auth config it goes through, which the account's calls name too. */
async function signInLink(service: Service, ask: { userId: string; callbackUrl: string }): Promise<{ url: string; accountId: string; authConfigId: string }> {
  // A team's own key is another project's once it is replaced: which one goes with it is kept beside it, and asked each time.
  const kept = ownGoogle() ? {} : authConfigs(service);
  const authConfigId = service.config.composio?.authConfig ?? kept.id ?? (await composio(service).authConfig());
  kept.id = authConfigId;
  try {
    return { ...(await composio(service).link({ authConfigId, ...ask })), authConfigId };
  } catch (error) {
    // It may be gone there: the next sign-in looks again.
    kept.id = undefined;
    throw error;
  }
}

/** How a sign-in's browser goes out and comes back where that isn't by this service's own pages (./browser.ts): straight to Composio's, and back to `callback`. */
export type Way = { callback(state: string): string; /** First in the transaction that keeps the sign-in; throws when it can't be finished any more. */ begun(tx: Tx, accountId: string): Promise<void> };

export async function googleConnect({ team, caller, service }: Omit<Call, "tx">, asks: Asks = {}, way?: Way): Promise<{ url: string; server: string }> {
  // Refused here before anything is asked of Composio; which connection it is, is settled below.
  await service.db.transaction(team, (tx) => target(tx, caller, asks));
  const { personId } = caller.person as { personId: string };
  if (!(await googleOpen(service, team))) throw ownGoogle()?.needsKey() ?? new ToolError("failed", "Connecting Google isn't open for this workspace yet.");
  const state = randomBytes(32).toString("base64url");
  let made: Awaited<ReturnType<typeof signInLink>>;
  try {
    made = await signInLink(service, { userId: composioUser(team, personId), callbackUrl: way?.callback(state) ?? webAddress(service.config, RETURN_PATH) });
  } catch (error) {
    console.error(`google: no sign-in link: ${error instanceof ComposioError ? error.kind : "failed"}`);
    throw new ToolError(ownGoogle() && error instanceof ComposioError && (error.kind === "refused" || error.kind === "bad_key") ? "invalid" : "failed", plain(error));
  }
  try {
    const server = await service.db.transaction(team, async (tx) => {
      // One at a time in a workspace: two people adding an account at once get a connection each.
      await tx`select pg_advisory_xact_lock(hashtextextended(${`google_connect ${team}`}, 0))`;
      await way?.begun(tx, made.accountId);
      const { server, sameOnly } = await target(tx, caller, asks);
      await begin(tx, { server, sameOnly, accountId: made.accountId, authConfigId: made.authConfigId, link: made.url, personId, keyId: caller.keyId, startedMs: service.clock.now() }, state);
      await starting(tx, service, server, personId);
      await addJob(tx, JOB, { accountId: made.accountId, server }, SIGN_IN_MS / 1000 + 60);
      return server;
    });
    return { url: way ? made.url : webAddress(service.config, START_PATH, { team, state }), server };
  } catch (error) {
    // No row names it, so nothing else would delete it.
    await eraseGoogleAccount(service, made.accountId).catch(() => {});
    throw error;
  }
}

/** How a sign-in went, for the browser it ended in. */
export type Said = { email: string; workspace: string } | { why: string };
export type At = { team: string; state: string };

/** Ends a sign-in, the app shown `why` on the connection it was for; a newer one goes on. */
async function over(service: Service, team: string, { accountId, server }: Pending, why: string): Promise<{ why: string }> {
  await service.db.transaction(team, async (tx) => {
    await giveUp(tx, accountId);
    await ended(tx, service, server, why);
  });
  wakeErasures(service);
  return { why };
}

/** The sign-in `state` names, or why it can't go on. */
async function read(service: Service, { team, state }: At): Promise<Pending | { why: string }> {
  const { pending, live } = await service.db.transaction(team, async (tx) => {
    const pending = await peek(tx, state);
    return { pending, live: pending !== undefined && (await ports(service).keys.live(tx, pending.keyId)) };
  });
  if (!pending) return { why: USED };
  if (service.clock.now() - pending.startedMs > SIGN_IN_MS) return over(service, team, pending, `This sign-in took over 15 minutes. ${CONNECT_AGAIN}`);
  if (!live) return over(service, team, pending, `The device that started this sign-in was signed out of the workspace. ${CONNECT_AGAIN}`);
  return pending;
}

const USED = `This sign-in was already used, or replaced by a newer one. ${CONNECT_AGAIN}`;
const notThis = { why: `This isn't the sign-in this browser started last. ${CONNECT_AGAIN}` };

/** Ends the sign-in this browser was on, as it goes on to another: its one way back can name only one. */
export async function left(service: Service, at: At): Promise<void> {
  const pending = await service.db.transaction(at.team, (tx) => peek(tx, at.state));
  if (pending) await over(service, at.team, pending, `Connecting Google was started again in the same browser before this one was finished. ${CONNECT_AGAIN}`);
}

/** Whether the person of a sign-in may change the connection `server`: it is theirs, or the device that began it is an admin's. */
async function theirs(tx: Tx, { personId, keyId }: Pending, server: McpServer): Promise<boolean> {
  if (server.connectedBy === personId) return true;
  const key = await getKey(tx, keyId);
  return key !== undefined && allowsEverywhere(key, "admin");
}

const finishing = (error: unknown): string => {
  if (error instanceof ComposioError && error.kind === "gone") return `Google's page was open too long. ${CONNECT_AGAIN}`;
  return plain(error);
};

/**
 * Makes the sign-in its connection's account, or, when another connection here has the same Google account, that
 * one's. `sessionUri` is what Composio gave the browser that finished it, and only now does it let the account be used.
 * `accountId` instead is the account the browser says it finished, from a project that asks nothing of the service: only
 * for a caller that knows already whose browser it was.
 * `stranger`: the email of someone else signed in to fleetd in that browser.
 * Theirs is completed too, as only then can it be revoked, and then ended. A way back that completes nothing, or another
 * sign-in than `at`'s, leaves that one as it was: an older tab's.
 */
export async function finish(service: Service, at: At, by: { sessionUri: string } | { accountId: string }, stranger?: string): Promise<Said> {
  const { team } = at;
  const pending = await read(service, at);
  if ("why" in pending) return pending;
  const { accountId, personId } = pending;
  const userId = composioUser(team, personId);
  try {
    if (("sessionUri" in by ? await composio(service).completeAuth({ userId, sessionUri: by.sessionUri }) : by).accountId !== accountId) return notThis;
  } catch (error) {
    console.error(`google: a way back completed no sign-in: ${error instanceof ComposioError ? error.kind : "failed"}`);
    return error instanceof ComposioError && error.kind === "refused" ? notThis : { why: finishing(error) };
  }
  if (!(await service.db.transaction(team, (tx) => claim(tx, at.state)))) return { why: USED };
  let account: Awaited<ReturnType<ReturnType<typeof composio>["account"]>>;
  let email: string;
  try {
    account = await composio(service).account(accountId);
    const who = await composio(service).who({ accountId, userId });
    email = who.email;
    // Before it is judged: one turned away is revoked only where no other connection has the same Google account.
    await service.db.transaction(team, (tx) => googleChosen(tx, accountId, who.id));
  } catch (error) {
    console.error(`google: a sign-in wasn't finished: ${error instanceof ComposioError ? error.kind : "failed"}`);
    return over(service, team, pending, finishing(error));
  }
  if (stranger !== undefined) {
    await over(service, team, pending, `Google's page was finished in a browser where someone else is signed in to fleetd. ${CONNECT_AGAIN}`);
    return { why: `You're signed in to fleetd as ${stranger}, and someone else pressed Connect. Only they can finish it, so fleetd is ending the access you just allowed. If they sent you a link, don't use it.` };
  }
  if (!account.active || account.userId !== userId) return over(service, team, pending, `Google didn't finish this sign-in. ${CONNECT_AGAIN}`);
  if (account.missing.length === GOOGLE_APPS.length) return over(service, team, pending, "Nothing was ticked on Google's page. Connect Google again from fleetd and tick what your bots may use.");
  const done = await service.db.transaction(team, async (tx) => {
    const same = (await googleAlreadyAt(tx, accountId)) ?? (await withoutAccount(tx, email));
    const server = same ?? pending.server;
    const before = await get(tx, SCOPE, server, true);
    // Disconnected meanwhile, its row went.
    if (!before || !isGoogle(before)) return undefined;
    if (same === undefined && pending.sameOnly && before.oauth?.signedInAt !== undefined) return { why: cantAdd(email) };
    // Asked again here: it may be another connection than the one they began on, or someone else's since. One nobody ever signed in is no one's yet.
    if (before.oauth?.signedInAt !== undefined && !(await theirs(tx, pending, before))) return { why: `${before.oauth.account ?? email} was connected by someone else: only they or an admin sign in to it again.` };
    if (!(await settle(tx, accountId, server))) return undefined;
    await connected(tx, service, before, { personId, email, missing: account.missing });
    if (server !== pending.server) await joined(tx, service, pending.server, email);
    return { email, workspace: await workspaceName(tx) };
  });
  if (done && "why" in done && done.why !== undefined) return over(service, team, pending, done.why);
  if (!done) return over(service, team, pending, `This sign-in was replaced or ended meanwhile. ${CONNECT_AGAIN}`);
  // The account whose place it took.
  wakeErasures(service);
  return done;
}

/** Ends a sign-in whose browser came back without having allowed anything; `accountId` is whose way back it was. */
export async function cancelled(service: Service, at: At, accountId: string | null): Promise<Said> {
  const pending = await read(service, at);
  return "why" in pending ? pending : pending.accountId !== accountId ? notThis : over(service, at.team, pending, `Google wasn't connected: the sign-in was cancelled or not finished. ${CONNECT_AGAIN}`);
}

/** Ends a sign-in Composio finished without asking the service: only one the service completed is kept. */
export async function notAtUs(service: Service, at: At, accountId: string | null): Promise<Said> {
  const pending = await read(service, at);
  return "why" in pending ? pending : pending.accountId !== accountId ? notThis : over(service, at.team, pending, plain(undefined));
}

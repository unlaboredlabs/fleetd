// The workspace's Google connections as the apps and the bots know them: the team's servers of src/mcp_servers with
// the provider they run on, one for each Google account. The first is `google`, a further one `google-2` and so on. A
// server is there from its first Connect, so an app follows the sign-in on it.
import type { McpServer } from "fleetd/contracts";
import { CANT_ADD, nextGoogleName, UPDATE_APP } from "fleetd/hub/google/tools";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { settleEveryBot } from "../leads/connects.ts";
import { removed, say, show } from "../mcp_servers/sign_in.ts";
import { forBot, get, list, put, remove, signedIn } from "../mcp_servers/store.ts";
import { ADDING, live, underWay } from "./store.ts";

export const NAME = "google";
export const PROVIDER = "composio";
export const SCOPE = { kind: "global" } as const;
/** What an app shows as its address; nothing calls it: the service makes this server's calls (./call.ts). */
const TRANSPORT = { type: "http", url: "https://workspace.google.com/" } as const;
/** A connection as the sign-in lines of src/mcp_servers take it. */
export const rowOf = (name: string) => ({ scope: SCOPE, name, record: {} });
/** A connection in words: which Google account it is, once it has one. */
export const called = (s: McpServer | undefined): string => (s?.oauth?.account ? `Google (${s.oauth.account})` : "Google");

export const isGoogle = (s: McpServer): boolean => s.scope.kind === "global" && s.provider === PROVIDER;

/** Every Google connection of the workspace, by name. */
export const googles = async (tx: Tx): Promise<McpServer[]> => (await list(tx, SCOPE)).filter(isGoogle);

/** Those someone signed in to, signed out since or not. */
export const signedInOnes = async (tx: Tx): Promise<McpServer[]> => (await googles(tx)).filter((s) => s.oauth?.signedInAt !== undefined);

/** The connection a sign-in is for whose app names none and asks for no other account, where there is no other one:
 * `google`. Refused where that is on someone else's first sign-in. */
export async function theOne(tx: Tx, personId: string): Promise<string> {
  const by = (await signedInOnes(tx)).length > 0 || !ADDING.on ? undefined : await underWay(tx, NAME);
  if (by !== undefined && by !== personId) throw new ToolError("invalid", `This ${CANT_ADD}`, UPDATE_APP);
  const found = await get(tx, SCOPE, NAME);
  if (found && !isGoogle(found)) throw new ToolError("failed", `Another server in Connections is already named ${NAME}.`, "Remove it or give it another name, then connect Google.");
  return NAME;
}

/**
 * The name of the connection a sign-in to another account goes on: one nobody ever signed in to and nobody else is
 * signing in to now, which is no one's yet; else the first name free. Never one a bot's own server has, which would hide it.
 */
export async function nameForNew(tx: Tx, personId: string): Promise<string> {
  const rows = await forEveryBot(tx, "a bot's own server would hide the workspace's of its name", () =>
    tx<{ name: string; own: boolean }[]>`select name, bool_or(project_id <> '') as own from mcp_servers where starts_with(lower(name), ${NAME}) group by name`.execute());
  const hidden = new Set(rows.filter((r) => r.own).map((r) => r.name));
  for (const s of await googles(tx)) {
    if (s.oauth?.signedInAt !== undefined || hidden.has(s.name)) continue;
    const by = await underWay(tx, s.name);
    if (by === undefined || by === personId) return s.name;
  }
  return nextGoogleName(rows.map((r) => r.name));
}

/** Shows `personId`'s sign-in under way on the connection `name`. One that works goes on working meanwhile. */
export async function starting(tx: Tx, service: Service, name: string, personId: string): Promise<void> {
  const before = await get(tx, SCOPE, name, true);
  if (before?.oauth?.signedInAt === undefined) {
    await put(tx, {
      ...(before ?? { scope: SCOPE, name, enabled: true, roles: { lead: true, writers: true, reviewers: true } }),
      transport: TRANSPORT,
      provider: PROVIDER,
      connectedBy: personId,
      oauth: { status: "signed_out", issuer: "https://accounts.google.com", signingIn: true },
      updatedAt: isoMs(service.clock.now()),
    });
  }
  await show(tx, service, rowOf(name), (o) => {
    o.signingIn = true;
    if (o.status !== "connected") o.problem = undefined;
  });
}

/** Shows that the sign-in on the connection `name` connected nothing, and why, unless a newer one is under way there. The
 * account it was to replace stays as it was. */
export async function ended(tx: Tx, service: Service, name: string, why: string): Promise<void> {
  if ((await underWay(tx, name)) !== undefined) return;
  const row = await get(tx, SCOPE, name, true);
  if (!row || !isGoogle(row) || row.oauth?.signingIn !== true) return;
  await show(tx, service, rowOf(name), (o) => {
    o.signingIn = false;
    if (!signedIn(row)) o.problem = why;
  });
}

/** Shows that the sign-in on the connection `name` went to another one, which has the same Google account. One nobody ever
 * signed in to was made for it, and goes. */
export async function joined(tx: Tx, service: Service, name: string, email: string): Promise<void> {
  const row = await get(tx, SCOPE, name, true);
  if (!row || !isGoogle(row)) return;
  if (row.oauth?.signedInAt !== undefined || (await underWay(tx, name)) !== undefined) return ended(tx, service, name, `${email} is already connected here.`);
  await remove(tx, SCOPE, name);
  await removed(tx, service, SCOPE, name);
}

/** The connection whose address is `email` and which has no account behind it: an import brings the server alone. */
export async function withoutAccount(tx: Tx, email: string): Promise<string | undefined> {
  const same = (s: McpServer) => s.oauth?.account?.toLowerCase() === email.toLowerCase();
  for (const s of await googles(tx)) if (same(s) && !(await live(tx, s.name))) return s.name;
  return undefined;
}

/** Shows the connection `before` signed in, as `personId`'s: a reconnect keeps which bots and agents get it. `missing`: the apps left unticked.
 * The bots whose chat asked for it carry on. */
export async function connected(tx: Tx, service: Service, before: McpServer, by: { personId: string; email: string; missing?: string[] }): Promise<void> {
  const at = isoMs(service.clock.now());
  const again = before.oauth?.signedInAt !== undefined;
  const signingIn = (await underWay(tx, before.name)) !== undefined;
  await put(tx, { ...before, connectedBy: by.personId, updatedAt: at });
  await show(tx, service, rowOf(before.name), (o) => {
    o.status = "connected";
    o.signingIn = signingIn;
    o.signedInAt = at;
    o.problem = undefined;
    o.account = by.email;
    o.missing = by.missing?.length ? by.missing : undefined;
  });
  await say(tx, service, rowOf(before.name), `Google is connected as ${by.email}.`, { label: again ? "Google connected again" : "Google connected", to: (r) => forBot(before, r) });
  await settleEveryBot(tx, service);
}

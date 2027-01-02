// Which account at Composio each of the workspace's Google connections runs on (`google_accounts`, by the name of its
// server), the sign-ins under way, at most one for each connection, and the single-use grants for a send, a share or a
// removal (`google_grants`). Every read and write is in the team's own transaction, so row security holds it to that
// workspace. A row that goes, however it goes, has its account revoked and deleted at Composio in the background.
import { createHash } from "node:crypto";
import type { Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { promptsOnComputers } from "../plugs/sign_in.ts";

/** How long a person has to finish on Google's screen. */
export const SIGN_IN_MS = 15 * 60_000;
/** How long an allowed send waits for its call. */
export const GRANT_MS = 10 * 60_000;

/**
 * Whether another account can be added beside the one there. Off while a release that keeps a single account for each
 * connection may run beside this one: its next sign-in would end the others.
 */
export const ADDING = { on: true };

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** `server`: the connection it signs in. `sameOnly`: it may only sign in an account that is or was there, never another. `authConfigId`: the auth config at Composio the sign-in goes through. `link`: Google's page for it, by way of Composio. */
export type Pending = { server: string; sameOnly: boolean; accountId: string; authConfigId: string; link: string; personId: string; keyId: string; startedMs: number };

/** A sign-in under way: `state` is what its callback must bring back. Any other its connection had under way ends. */
export async function begin(tx: Tx, p: Pending, state: string): Promise<void> {
  await tx`delete from google_accounts where server = ${p.server} and not live`;
  await tx`insert into google_accounts (server, same_only, account_id, auth_config_id, link, person_id, state_hash, key_id, started_ms) values (${p.server}, ${p.sameOnly}, ${p.accountId}, ${p.authConfigId}, ${p.link}, ${p.personId}, ${hash(state)}, ${p.keyId}, ${p.startedMs})`;
}

type Row = { server: string; same_only: boolean; account_id: string; auth_config_id: string; link: string; person_id: string; key_id: string; started_ms: string };
const pending = (row: Row | undefined): Pending | undefined =>
  row && { server: row.server, sameOnly: row.same_only, accountId: row.account_id, authConfigId: row.auth_config_id, link: row.link, personId: row.person_id, keyId: row.key_id, startedMs: Number(row.started_ms) };

/** The sign-in `state` belongs to in this workspace, which it still names after. */
export async function peek(tx: Tx, state: string): Promise<Pending | undefined> {
  const [row] = await tx<Row[]>`select server, same_only, account_id, auth_config_id, link, person_id, key_id, started_ms from google_accounts where state_hash = ${hash(state)} and not live`;
  return pending(row);
}

/** The sign-in `state` belongs to in this workspace, its state spent: a second way back finds none. */
export async function claim(tx: Tx, state: string): Promise<Pending | undefined> {
  const [row] = await tx<Row[]>`
    update google_accounts set state_hash = null where state_hash = ${hash(state)} and not live
    returning server, same_only, account_id, auth_config_id, link, person_id, key_id, started_ms`;
  return pending(row);
}

/** Makes a claimed sign-in the account of the connection `server`, in place of that one's before; false when it ended meanwhile. */
export async function settle(tx: Tx, accountId: string, server: string): Promise<boolean> {
  const [mine] = await tx`select 1 from google_accounts where account_id = ${accountId} and not live for update`;
  if (!mine) return false;
  await tx`delete from google_accounts where server = ${server} and live`;
  const prompts = promptPrefix(server);
  // A prompt already waiting, one on fleetd's computers that waits or was asked behind it (`promptsOnComputers`), or a
  // card not used up yet, asked for a call on this connection's account before this one.
  await forEveryBot(tx, "the account is the workspace's, and any bot may have asked for the one before", async () => {
    await tx`update google_accounts set server = ${server}, live = true, key_id = null, link = null, asked_before = array(
        select thread_id || '/' || (tracked #>> '{pending,requestId}') from threads
        where starts_with(tracked #>> '{pending,toolName}', ${prompts}) and tracked #>> '{pending,requestId}' is not null
        union ${promptsOnComputers(tx, prompts)}
        union select (data #>> '{permission,threadId}') || '/' || (data #>> '{permission,requestId}') from requests
        where kind = 'approval' and state in ('open', 'approved') and starts_with(data #>> '{permission,toolName}', ${prompts}))
      where account_id = ${accountId}`;
  });
  return true;
}

/** The account the connection `server` runs on, whose it is, and the session at Composio its last call used. */
export type Live = { accountId: string; authConfigId: string; personId: string; session?: string };
export async function live(tx: Tx, server: string): Promise<Live | undefined> {
  const [row] = await tx<{ account_id: string; auth_config_id: string; person_id: string; session: string | null }[]>`select account_id, auth_config_id, person_id, session from google_accounts where server = ${server} and live`;
  return row && { accountId: row.account_id, authConfigId: row.auth_config_id, personId: row.person_id, ...(row.session === null ? {} : { session: row.session }) };
}

/** Keeps the session an account's call used, which spares its next one making another. */
export async function keepSession(tx: Tx, accountId: string, session: string): Promise<void> {
  await tx`update google_accounts set session = ${session} where account_id = ${accountId}`;
}

/** Who is on Google's screen now for the connection `server`. */
export async function underWay(tx: Tx, server: string): Promise<string | undefined> {
  const [row] = await tx<{ person_id: string }[]>`select person_id from google_accounts where server = ${server} and not live`;
  return row?.person_id;
}

/** Ends the sign-in, whether or not its person finished it. Nothing of the connection itself. */
export async function giveUp(tx: Tx, accountId: string): Promise<void> {
  await tx`delete from google_accounts where account_id = ${accountId} and not live`;
}

/** Ends the connection `server` and its sign-in under way. */
export async function disconnect(tx: Tx, server: string): Promise<void> {
  await tx`delete from google_accounts where server = ${server}`;
}

/** What ends when a person leaves: the connections whose account was theirs. */
export async function forgetAccounts(tx: Tx, personId: string): Promise<string[]> {
  const rows = await tx<{ server: string; live: boolean }[]>`delete from google_accounts where person_id = ${personId} returning server, live`;
  return rows.filter((r) => r.live).map((r) => r.server);
}

/** How an agent's prompt names a tool of the connection `server`, before the tool's own name. */
export const promptPrefix = (server: string) => `mcp__${server}__`;

/**
 * The account a prompt of the session asked to use, of the connection `server` its tool names: that one's now,
 * undefined for one that has been replaced or disconnected since. A call the checker blocked and a person allowed anyway comes again as a new prompt, allowed on
 * that card (fleetd's `approvedAnyway`): it asked when the card did.
 */
export async function askedOf(tx: Tx, server: string, sessionId: string, prompt: { requestId: string; toolName: string; input: Record<string, unknown> }): Promise<string | undefined> {
  const [row] = await tx<{ account_id: string }[]>`select account_id from google_accounts
    where server = ${server} and live and not (${`${sessionId}/${prompt.requestId}`} = any(asked_before)) and not exists (
      select 1 from requests where kind = 'approval' and state = 'approved' and data #>> '{permission,checker,verdict}' = 'block'
        and data #>> '{permission,threadId}' = ${sessionId} and data #>> '{permission,toolName}' = ${prompt.toolName} and data #> '{permission,input}' = ${prompt.input}::jsonb
        and ${sessionId} || '/' || (data #>> '{permission,requestId}') = any(asked_before))`;
  return row?.account_id;
}

/** One allowed call on one account: `key` names the tool and its arguments (fleetd's `grantKey`). */
export async function grant(tx: Tx, at: { machineId: string; sessionId: string }, accountId: string, key: string, now: number): Promise<void> {
  await tx`delete from google_grants where expires_ms <= ${now}`;
  await tx`insert into google_grants (machine_id, session_id, call_hash, expires_ms) values (${at.machineId}, ${at.sessionId}, ${hash(`${accountId} ${key}`)}, ${now + GRANT_MS})
    on conflict (team_id, machine_id, session_id, call_hash) do update set expires_ms = excluded.expires_ms`;
}

/** Uses the session's grant for exactly this call on this account; false when it has none. */
export async function useGrant(tx: Tx, at: { machineId: string; sessionId: string }, accountId: string, key: string, now: number): Promise<boolean> {
  const rows = await tx`delete from google_grants where machine_id = ${at.machineId} and session_id = ${at.sessionId} and call_hash = ${hash(`${accountId} ${key}`)} and expires_ms > ${now} returning 1`;
  return rows.length > 0;
}

// An MCP server's last Test that failed (`mcp_failed_tests`), which a self-hosted hub doesn't keep: without it a server
// whose Test failed would show as connected in Connections, and its lead be told "<name> is connected: I can use it
// now" (for example, a bot's server at localhost that the service cannot reach).
//
// - `mcp_server_test` keeps what it found (`kept`): a failure by its words, where and when it ran, against the server
//   as it was then (its `updatedAt`); a pass removes it. A sign-in an OAuth server wants is its sign-in's state, which
//   the server shows already (`oauth`), so it isn't kept as a failure.
// - It stands until the server is saved again (untested, as a new server is), tested again and passes, or removed. A
//   Test that ends after a save in between keeps nothing: it tested the server as it was (its `updatedAt` then).
// - `mcp_servers_get` gives each server its standing failure as `testFailed` (`withTests`), so the apps show it as not
//   working, with why and Test again, never in the Connected strip.
// - A lead's line for its new servers names one whose Test failed as not working, with why (../leads/fresh.ts).
import type { McpScope, McpServer, McpTestResult, ProjectRef } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { scopeKey, serversFor } from "./store.ts";

/** A server's last Test, when it failed: why, the machine it ran on, and when. */
export type TestFailed = { error: string; machineId: string; at: string };
/** A server as `mcp_servers_get` gives it: with its last Test's failure while it stands. */
export type ServerTested = McpServer & { testFailed?: TestFailed };

/** The most of a failure's words kept: a command's stderr tail can be long. */
export const ERROR_MAX = 500;

type Row = { machine_id: string; project_id: string; name: string; updated_at: string; tested_on: string; failed_at: string; error: string };

const keyOf = (m: string, p: string, name: string) => `${m}\u0000${p}\u0000${name}`;

/** Whether a Test's result is a failure kept for the server: an error, other than an OAuth server asking for its sign-in. */
export const failed = (server: McpServer, result: McpTestResult) => result.error !== undefined && !(result.signIn === true && server.oauth !== undefined);

/** Keeps what a Test of `server` (as it was read for the Test) found on `machineId` at `at`. */
export async function kept(tx: Tx, server: McpServer, machineId: string, result: McpTestResult, at: string): Promise<void> {
  const [m, p] = scopeKey(server.scope);
  if (!failed(server, result)) {
    await tx`delete from mcp_failed_tests where machine_id = ${m} and project_id = ${p} and name = ${server.name} and updated_at = ${server.updatedAt}`;
    return;
  }
  // Saved again while the Test ran: the row as it is now is untested, and a failure of the server before stays out.
  const [now] = await tx<{ updated_at: string }[]>`select data ->> 'updatedAt' as updated_at from mcp_servers where machine_id = ${m} and project_id = ${p} and name = ${server.name}`;
  if (now?.updated_at !== server.updatedAt) return;
  const error = (result.error ?? "").slice(0, ERROR_MAX);
  await tx`insert into mcp_failed_tests (machine_id, project_id, name, updated_at, tested_on, failed_at, error)
    values (${m}, ${p}, ${server.name}, ${server.updatedAt}, ${machineId}, ${at}, ${error})
    on conflict (team_id, machine_id, project_id, name) do update
      set updated_at = excluded.updated_at, tested_on = excluded.tested_on, failed_at = excluded.failed_at, error = excluded.error`;
}

/** The server is saved again, or gone: so is its Test. */
export async function forget(tx: Tx, scope: McpScope, name: string): Promise<void> {
  const [m, p] = scopeKey(scope);
  await tx`delete from mcp_failed_tests where machine_id = ${m} and project_id = ${p} and name = ${name}`;
}

/**
 * Each server with its last Test's failure, while it stands (the server unchanged since).
 * Only what the asker sees: a failed test is said beside a server the asker was already given.
 */
export async function withTests(tx: Tx, servers: McpServer[]): Promise<ServerTested[]> {
  if (servers.length === 0) return [];
  const rows = await tx<Row[]>`select machine_id, project_id, name, updated_at, tested_on, failed_at, error from mcp_failed_tests`;
  const by = new Map(rows.map((r) => [keyOf(r.machine_id, r.project_id, r.name), r]));
  return servers.map((s) => {
    const [m, p] = scopeKey(s.scope);
    const row = by.get(keyOf(m, p, s.name));
    return row && row.updated_at === s.updatedAt ? { ...s, testFailed: { error: row.error, machineId: row.tested_on, at: row.failed_at } } : s;
  });
}

/**
 * The servers bot `r` gets whose last Test failed on its own machine, by name: why. A team server's Test runs on one
 * machine (the one asked, the asking bot's, or the first ready one), and a server that machine can't reach may work on
 * the bot's: so a failure elsewhere never makes its lead call the server unusable.
 */
export async function failedFor(tx: Tx, r: ProjectRef): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const s of await withTests(tx, await serversFor(tx, r))) if (s.testFailed?.machineId === r.machineId) out.set(s.name, s.testFailed.error);
  return out;
}

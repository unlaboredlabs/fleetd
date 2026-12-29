// Which bots' MCP servers an agent on fleetd's computers (the hosted machine) gets now: those of each bot with work
// there (../machines/guests.ts), as its launch reads them (`serversFor`, `forBot`). Their keys from the vault and
// their sign-ins are sealed to the hosted machine only while so (./vault_sync.ts, ./sign_in.ts, ./hosted.ts).
import type { McpScope, McpServer } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { guests } from "../machines/guests.ts";
import { every, forBot, scopeKey, serversIn } from "./store.ts";

/** A bot's server, by its scope and name. */
export const hostedKey = (scope: McpScope, name: string) => `${scopeKey(scope).join("\u0000")}\u0000${name}`;

/** The servers an agent on the hosted machine of a bot of another computer gets now, its bot's and the team's, by
 * `hostedKey`. `all`: every server, when the caller has read them. */
export async function hostedServers(tx: Tx, all?: readonly McpServer[]): Promise<Set<string>> {
  const servers = all ?? (await every(tx));
  const out = new Set<string>();
  for (const [machineId, bots] of await guests(tx)) {
    for (const projectId of bots) {
      const r = { machineId, projectId };
      for (const s of serversIn(servers, r)) if (s.enabled && forBot(s, r)) out.add(hostedKey(s.scope, s.name));
    }
  }
  return out;
}

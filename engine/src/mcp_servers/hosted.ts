// A bot's MCP servers' keys on fleetd's computers (the hosted machine), for its agents that run there while its own
// computer is at its agent limit: its servers' vault values and sign-in tokens are sealed to the
// hosted machine while an agent of the bot there gets the server (./on_hosted.ts), and taken back off it once none
// does, as its variables are (src/vault/deliver.ts). A key typed in the app is sealed by the app, to the bot's
// computer: that computer seals it again for the hosted machine, with the variables only it holds
// (src/vault/carried.ts), first. Run by a pass over the hosted machine (the launch of a bot's agent there, its next
// message, its end) and by each server's own jobs; run twice, it does nothing more.
import type { McpServer } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Service } from "../area.ts";
import { hostedKey, hostedServers } from "./on_hosted.ts";
import { renewDue } from "./sign_in.ts";
import { every, valuesOf } from "./store.ts";
import { syncVault } from "./vault_sync.ts";
import { carry } from "../vault/carried.ts";
import { bySystem, viewing } from "../viewer.ts";

/**
 * Brings the hosted machine's keys of the team's bots' servers to what their agents there get now. The servers are
 * brought up at the same time, each on its own: a launch waits for the slowest, not for their sum. A team server's
 * renewal that fails is thrown once every server is done, the first in the list's order, as when they went one by one.
 * It looks at every bot's agents there, whoever's launch it is for: a limited bot's would lose its keys else.
 */
export const toHosted = (service: Service, team: string): Promise<void> =>
  viewing(bySystem("fleetd's computers keep the keys of every bot with an agent there"), () => allToHosted(service, team));

async function allToHosted(service: Service, team: string): Promise<void> {
  await carry(service, team);
  const [servers, there] = await service.db.transaction(team, async (tx) => {
    const all = await every(tx);
    return [all, await hostedServers(tx, all)] as const;
  });
  const done = await Promise.allSettled(servers.map((s) => oneToHosted(service, team, s, there.has(hostedKey(s.scope, s.name)))));
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
}

/** One server's keys on the hosted machine; `wanted`: an agent of its bot there gets it now. */
async function oneToHosted(service: Service, team: string, s: McpServer, wanted: boolean): Promise<void> {
  // The team's: its vault values are on every machine already, and its token goes to the hosted machine with its
  // first agent there that gets it (./sign_in.ts `machinesOf`), staying as on any machine of the team's.
  if (s.scope.kind === "global") {
    if (wanted && s.oauth !== undefined) await renewDue(service, team, s.scope, s.name);
    return;
  }
  // A bot that lives on the hosted machine: its servers' keys are its own machine's, kept by the server's own jobs.
  if (s.scope.machineId === RUNNER_ID) return;
  const values = valuesOf(s).filter(([, v]) => v.kind === "vault" || (s.oauth !== undefined && v.kind === "secret"));
  const held = values.some(([, v]) => (v.sealedOn ?? []).some((x) => x.machineId === RUNNER_ID));
  if (!(wanted || held)) return;
  try {
    if (values.some(([, v]) => v.kind === "vault")) await syncVault(service, team, s, wanted);
    if (s.oauth !== undefined) await renewDue(service, team, s.scope, s.name);
  } catch (e) {
    console.warn(`mcp_servers: ${team}: keys of ${s.name} on ${RUNNER_ID} not brought up to date: ${(e as Error).message}`);
  }
}

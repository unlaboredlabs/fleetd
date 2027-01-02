// The chat's Connect cards (an `ask` block's `connect`: GitHub, Google, Notion, Paper, Context.dev, treg), as the hub's `settleConnects`:
// once a bot has what its card asks for, the card says so in its button's place, waits for no answer, and its lead is
// woken to carry on. Asked after whatever may give a bot a service (a sign-in that finished, a server saved, turned on
// or given to a bot; for GitHub, a read of the team's installations that reaches something new, src/github/app.ts
// `readTeam`), in its transaction, and as such a card lands, for one whose service is there already.
import { CONNECTS, type Connect, type ConnectAsk, connectedTo } from "fleetd/contracts/connect";
import type { ChatMessage, McpServer, ProjectRef } from "fleetd/contracts";
import { connectedWake, githubConnectedWake } from "fleetd/hub/chat/lead_text";
import { forBot } from "fleetd/hub/mcp_servers/model";
import { repoKeyOf } from "fleetd/shared/git_host";
import type { Service, Tx } from "../area.ts";
import { closeConnects, state, tellState } from "../chat/messages.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { type InstallRow, installRows, reachedBy } from "../github/app.ts";
import { forEveryBot } from "../hidden.ts";
import { bots, every, serversFor, serversIn } from "../mcp_servers/store.ts";
import { repos } from "../projects/store.ts";
import { wakeLead } from "./lead_wakes.ts";

/** The servers of `all`, `r`'s own set, its lead reaches `service` by (the hub's `mcpServers.connected`). */
const reaching = (all: readonly McpServer[], r: ProjectRef, service: Connect): McpServer[] =>
  all.filter((s) => s.roles.lead && forBot(s, r) && connectedTo(s) === service);

/** The names of the servers `r`'s lead reaches each service by. */
export async function connectedNames(tx: Tx, r: ProjectRef): Promise<(service: Connect) => string[]> {
  const all = await serversFor(tx, r);
  return (service) => reaching(all, r, service).map((s) => s.name);
}

async function settle(tx: Tx, service: Service, r: ProjectRef, servers: readonly McpServer[], installs: InstallRow[]): Promise<void> {
  const has = ({ connect, repo }: ConnectAsk) => (connect === "github" ? reachedBy(installs, repo) : reaching(servers, r, connect).length > 0);
  if (!(Object.keys(CONNECTS) as Connect[]).some((connect) => has({ connect }))) return;
  const got = await closeConnects(tx, service.clock, r, has);
  if (got.length === 0) return;
  for (const { connect, repo } of got) {
    // A repo the bot has already was added meanwhile, which the lead heard of then.
    if (repo !== undefined && (await holds(tx, r, repo))) continue;
    await wakeLead(tx, service.clock, r, { kind: "line", line: "event", text: connect === "github" ? githubConnectedWake(repo) : connectedWake(CONNECTS[connect].label) });
  }
  await tellState(tx, service.clock, await state(tx, service.clock, r, await chatPorts(service).leads.working(tx, r)));
}

const holds = async (tx: Tx, r: ProjectRef, repo: string): Promise<boolean> =>
  (await repos.of(tx, r)).some((had) => had.repoKey?.toLowerCase() === repoKeyOf(repo).toLowerCase());

/** A lead's message landed: a Connect card in it for a service the bot has settles at once. */
export async function connectsLanded(tx: Tx, service: Service, r: ProjectRef, { parts }: ChatMessage): Promise<void> {
  if (parts?.some((p) => p.block?.kind === "ask" && p.block.connect !== undefined)) await settle(tx, service, r, await serversFor(tx, r), await installRows(tx));
}

/** A server changed or was signed in to, or GitHub reaches something new: every bot's open Connect cards for what it has now. */
export async function settleEveryBot(tx: Tx, service: Service): Promise<void> {
  await forEveryBot(tx, "a service connected is every bot's that waits for it", async () => {
    const [all, installs] = [await every(tx), await installRows(tx)];
    for (const r of await bots(tx)) await settle(tx, service, r, serversIn(all, r), installs);
  });
}

// A person removed from the workspace takes the Google connections they made with them: they are their own Google accounts.
import type { Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { removed } from "../mcp_servers/sign_in.ts";
import { bots, forBot, remove } from "../mcp_servers/store.ts";
import { called, googles, SCOPE } from "./server.ts";
import { forgetAccounts } from "./store.ts";

export async function forgetPerson(tx: Tx, personId: string, now: number): Promise<void> {
  const theirs = new Set(await forgetAccounts(tx, personId));
  const clock = { now: () => now };
  for (const server of await googles(tx)) {
    if (!theirs.has(server.name) && server.connectedBy !== personId) continue;
    await remove(tx, SCOPE, server.name);
    await removed(tx, { clock }, SCOPE, server.name);
    // A first sign-in they never finished was no bot's.
    if (!theirs.has(server.name) && server.oauth?.signedInAt === undefined) continue;
    const text = `${called(server)} is disconnected: the person who connected it left the workspace. No bot can use it until someone connects it again in Connections.`;
    for (const bot of await bots(tx)) if (forBot(server, bot)) await recordActivity(tx, clock, bot, { kind: "connection", label: "Google disconnected", detail: text, text, tone: "warning" });
  }
}

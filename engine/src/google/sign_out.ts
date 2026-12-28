// What a workspace hears when a Google connection of its stops without anyone turning it off. Its sign-in ended:
// Connections shows it signed out, the lead of every bot it is given to hears of it once, and agents go without it
// until a person connects it again.
import { connectionBrokenWake } from "../chat/activity.ts";
import type { Service, Tx } from "../area.ts";
import { say, show } from "../mcp_servers/sign_in.ts";
import { forBot, get } from "../mcp_servers/store.ts";
import { called, NAME, rowOf, SCOPE } from "./server.ts";
import { underWay } from "./store.ts";

export async function signedOut(tx: Tx, service: Service, name: string, why: string): Promise<void> {
  const problem = `${why.charAt(0).toUpperCase()}${why.slice(1)}. Connect it again.`;
  const server = await get(tx, SCOPE, name);
  if (!server) return;
  const google = called(server);
  const signingIn = (await underWay(tx, name)) !== undefined;
  await show(tx, service, rowOf(name), (o) => {
    o.status = "signed_out";
    o.signingIn = signingIn;
    o.problem = problem;
  });
  await say(tx, service, rowOf(name), `${google} is signed out: ${why}. No bot can use it until someone connects it again in Connections.`, {
    label: "Google signed out",
    to: (r) => forBot(server, r),
    tone: "warning",
    wake: connectionBrokenWake(google, `is signed out: ${why}`, "reconnect in Connections"),
  });
}

/** The workspace's last call of the month is being made: its people read it once, in each bot's chat; an agent that calls after it is told then. */
export async function paused(tx: Tx, service: Service): Promise<void> {
  await say(tx, service, rowOf(NAME), "Google is paused until the 1st (UTC): this workspace used all its Google calls for this month. Bots can't read or send with Google until then.", {
    label: "Google paused until next month",
    tone: "warning",
  });
}

// `mcp_oauth_renew` (the hub's hub/mcp_oauth/calls.ts): the node's call for an agent's `fleetd mcp-relay` that a
// signed-in server turned away (HTTP 401). The server is the one of that name the session's bot gets, found as its
// sessions' config finds it (`serversFor`), so the relay never names where the sign-in is kept. `fingerprint` is the
// print of the token the relay was turned away with: one replaced since is only handed over. Else, without `refused`,
// the token is renewed now and handed to the machine before the answer; with it (the token just renewed was turned away
// too) the server is signed out. A call without `fingerprint` (an older node) is taken as a refusal of the current
// token, which is safe because such a node checks for a replaced token itself before asking. The leads area answers the
// machine link's `lead_call` by op and hands this its call, decoded.
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import type { Service } from "../area.ts";
import { type Renewed, relayTurnedAway } from "./sign_in.ts";
import { get, serversFor } from "./store.ts";

async function renewCall(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (caller.threadId === undefined) {
    throw new ToolError("forbidden", "mcp_oauth_renew is an agent's relay's call, and this call comes from no session.", "Sign in again from Settings instead.");
  }
  const name = String(call.server);
  const server = await service.db.transaction(team, async (tx) => (await serversFor(tx, caller.projectRef)).find((s) => s.name === name));
  if (!server?.oauth) return { renewed: "signed_out" satisfies Renewed, problem: `${name} doesn't sign in for this bot.` };
  let renewed: Renewed;
  try {
    const seen = typeof call.fingerprint === "string" && /^[0-9a-f]{8}$/.test(call.fingerprint) ? call.fingerprint : undefined;
    renewed = await relayTurnedAway(service, team, server.scope, name, seen, call.refused === true);
  } catch (e) {
    throw new ToolError("failed", (e as Error).message, "try again shortly");
  }
  const problem = (await service.db.transaction(team, (tx) => get(tx, server.scope, name)))?.oauth?.problem;
  return { renewed, ...(problem !== undefined ? { problem } : {}) };
}

export const LEAD_CALLS = { mcp_oauth_renew: renewCall } as const;

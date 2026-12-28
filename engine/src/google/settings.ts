// What Connections does with a Google row of the workspace's besides connecting it (./connect.ts) and disconnecting it
// (src/mcp_servers/tools.ts): turning it off, choosing its bots, and Test. It has no address, key or header to edit.
import type { McpServer, McpServerSetInput, McpTestResult } from "fleetd/contracts";
import { ComposioError } from "fleetd/hub/google/composio";
import { GOOGLE_TOOLS } from "fleetd/hub/google/tools";
import { toolPolicy } from "fleetd/hub/integrations/policy";
import { checkInput, mayConnect, sameTransport } from "fleetd/hub/mcp_servers/rules";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import type { Call, Service, Tx } from "../area.ts";
import { settleEveryBot } from "../leads/connects.ts";
import { get, oneSwitch, put, signedIn } from "../mcp_servers/store.ts";
import { ownGoogle } from "../plugs/own.ts";
import { composio, googleOpen } from "../plugs/sign_in.ts";
import { isGoogle, NAME, SCOPE } from "./server.ts";
import { signedOut } from "./sign_out.ts";
import { ADDING, live } from "./store.ts";

/** What `mcp_servers_get` says of Google here: whether it is there, whether the team has to bring a key first (never
 * where the service has one), and whether an app offers to add another account: always said, as one left out is a hub
 * from before several. Those there are listed and signed in again by name either way. */
export async function state(tx: Tx, service: Service, team: string) {
  const open = await googleOpen(service, team, tx);
  return ownGoogle() ? { available: true, needsKey: !open, several: ADDING.on } : { available: open, needsKey: false, several: ADDING.on };
}

/** A save of a Google row, by whoever may change it; undefined when `input` isn't its. */
export async function save({ team, caller, service }: Omit<Call, "tx">, input: McpServerSetInput): Promise<McpServer | undefined> {
  if (input.scope.kind !== "global" || !input.name.startsWith(NAME)) return undefined;
  return await service.db.transaction(team, async (tx) => {
    const before = await get(tx, SCOPE, input.name, true);
    if (!before || !isGoogle(before)) return undefined;
    mayConnect(caller, before);
    checkInput(input);
    if (!sameTransport(before.transport, input.transport) || (input.env ?? []).length > 0 || (input.headers ?? []).length > 0 || input.integration) {
      throw new ToolError("invalid", "Google's connection has no address or key to change.", "Disconnect it first to add another server of its name.");
    }
    const { projects: _before, ...kept } = before;
    await put(tx, { ...kept, ...oneSwitch(input.roles, input.enabled), ...(input.projects === undefined ? {} : { projects: input.projects }), updatedAt: isoMs(service.clock.now()) });
    await settleEveryBot(tx, service);
    return await get(tx, SCOPE, input.name);
  });
}

/** Test: asks Composio whether the account still works, on no machine and as no call of the month. On a team's own key it lists the tools too, as a hub's does. */
export async function test(service: Service, team: string, server: McpServer): Promise<McpTestResult> {
  const account = await service.db.transaction(team, (tx) => live(tx, server.name));
  if (!signedIn(server) || !account) return { tools: [], error: server.oauth?.problem ?? "Google asks you to sign in: connect it again.", signIn: true };
  const own = ownGoogle();
  if (!(await googleOpen(service, team))) return { tools: [], error: own?.off.test ?? "Google is off for this workspace right now." };
  try {
    if ((await composio(service).account(account.accountId)).active) {
      return { tools: own ? GOOGLE_TOOLS.map((t) => ({ name: t.name, description: t.description, readOnly: t.annotations.readOnlyHint, policy: toolPolicy(server, t.name) })) : [] };
    }
  } catch (error) {
    if (!(error instanceof ComposioError && error.kind === "gone")) {
      console.error(`google: a test got no answer: ${error instanceof ComposioError ? error.kind : "failed"}`);
      return { tools: [], error: own && error instanceof ComposioError ? error.message : "Google can't be checked right now, on fleetd's side: try again later." };
    }
  }
  await service.db.transaction(team, async (tx) => {
    // Another account connected meanwhile stays as it is.
    if ((await live(tx, server.name))?.accountId === account.accountId) await signedOut(tx, service, server.name, "Google ended the sign-in");
  });
  return { tools: [], error: "Google ended the sign-in. Connect it again.", signIn: true };
}

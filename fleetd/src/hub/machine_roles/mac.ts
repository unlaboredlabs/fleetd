// The agents' Mac (D298) as the hub sees it: a machine whose node lists `agents_mac` (a tool, never a runner) and that
// the workspace made its agents' Mac, the admin's "Agents may use this Mac" switch, and where agents' `mac` calls
// go: `macFor`. Every project's agents may use it; projects never.
//
// The node's `agents_mac` says the machine can be the agents' Mac; the workspace says whether it is (link/server.ts
// `welcome`): by a join code made for that while no other machine is it, or by an owner's or admin's word
// (machine_roles_set with `macTool: true`). A machine that is stays it.
//
// A Mac that runs agents (its node lists `own_mac`) lends its own agents its tool too, and only them: an agent there
// uses that Mac, whatever else joined; an agent on any other machine uses the agents' Mac, as before. So a workspace
// whose only machine is a Mac gets simulators and Xcode builds with no second Mac, and no machine's agents reach
// another's own Mac.
import type { MacTool } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_AGENTS_MAC, CAP_MAC_TOOL, CAP_OWN_MAC } from "../../shared/screens_wire.ts";
import type { Hub } from "../api/hub.ts";
import { link } from "../link/index.ts";
import { store } from "../store/hub_store.ts";
import { toolOn } from "./places.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { macLoginSummary } from "../outage/rules.ts";
import { clipChars as clip } from "../../shared/text.ts";

/** Whether `m` is the agents' Mac, as the workspace keeps it. */
export const isAgentsMac = (hub: Hub, m: string) => store(hub).machineGet(m)?.agentsMac === true;

/** Whether a machine other than `m` is the workspace's agents' Mac. */
export const anotherMac = (hub: Hub, m: string) => store(hub).machinesList().some((x) => x.machineId !== m && x.agentsMac === true);

/** The machines whose linked node offers to be the agents' Mac (lists `agents_mac`) and that aren't it, by id. */
export const offeringMac = (hub: Hub): string[] =>
  store(hub)
    .machinesList()
    .filter((m) => m.agentsMac !== true && link(hub).can(m.machineId, CAP_AGENTS_MAC))
    .map((m) => m.machineId);

/** What a person or a bot is told of a machine whose node offers to be the agents' Mac while the workspace hasn't made it that. */
export const offersMac = (m: string) => `${m} offers to be the agents' Mac and isn't yet: an owner or admin makes it that with machine_roles_set {"machineId": "${m}", "macTool": true}.`;

/** The refusal where the workspace has no agents' Mac to go to, with the Mac that offers to be it, if one does. */
export function noMac(hub: Hub): ToolError {
  const [offers] = offeringMac(hub);
  return new ToolError(
    "machine_offline",
    "No agents' Mac is online: none joined this workspace, it's turned off, or it's waiting for its account to log in again after a restart.",
    offers === undefined ? `do without the Mac and say so in your result; an admin connects one in ${settingsPath()} › Machines` : `do without the Mac and say so in your result. ${offersMac(offers)}`,
  );
}

/** The machine agents' `mac` calls go to: the online agents' Mac whose node lists `mac_tool`, while the switch is on. */
export function macMachine(hub: Hub): string | undefined {
  if (!toolOn(hub.db.conn)) return undefined;
  return store(hub)
    .machinesList()
    .sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0))
    .filter((m) => m.agentsMac === true && m.status !== "offline")
    .map((m) => m.machineId)
    .find((m) => link(hub).can(m, CAP_MAC_TOOL));
}

/** Whether `m` is a Mac that runs agents and lends them its tool: online, not the agents' Mac, its node lists `own_mac`. */
export function isOwnMac(hub: Hub, m: string): boolean {
  const machine = store(hub).machineGet(m);
  return machine !== undefined && machine.agentsMac !== true && machine.status !== "offline" && link(hub).can(m, CAP_OWN_MAC);
}

/** Where the `mac` calls of an agent on machine `origin` go: that machine itself when it is a Mac that lends its
 * tool (`here`), else the agents' Mac; undefined when neither is there. */
export function macFor(hub: Hub, origin: string): { machineId: string; here: boolean } | undefined {
  if (isOwnMac(hub, origin)) return { machineId: origin, here: true };
  const mac = macMachine(hub);
  return mac === undefined ? undefined : { machineId: mac, here: false };
}

/** The agents' Mac's tool for Settings › Hub › Machines; undefined on any other machine. */
export function tool(hub: Hub, m: string): MacTool | undefined {
  const machine = store(hub).machineGet(m);
  if (machine?.agentsMac !== true) return undefined;
  const on = toolOn(hub.db.conn);
  const ready = machine.status !== "offline" && link(hub).can(m, CAP_MAC_TOOL);
  const name = machine.name;
  let note: string | undefined;
  if (machine.status === "offline") {
    note = macLoginSummary(name);
  } else if (!ready) {
    note = `fleetd on ${name} doesn't offer the Mac tool: it runs on macOS only. Its checks in ${settingsPath()} › Machines › ${name} say what to fix.`;
  } else if (!on) {
    note = "Off: agents' mac commands answer that the Mac is turned off.";
  }
  return { on, ready, ...(note === undefined ? {} : { note: clip(note, 300) }) };
}

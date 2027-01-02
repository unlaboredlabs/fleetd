// A team's machines (the hub's hub/machine_setup, machine_roles, mac_tool and the agents' Mac's part of hub/pair):
// adding a machine with a join line and logging its claude in from the app (./join.ts), where Google is connected
// (./antigravity.ts), its roles (./roles.ts), a Mac's real iPhone (./iphone.ts), its
// removal (./remove.ts), the agents' Mac's setup codes, POST /pair/mac and agents' mac calls (./mac.ts), ended tasks'
// folders on the Macs that lend their tool (./mac_ended.ts), each machine's node kept on the build this service was
// made with (./node_update.ts), the hourly prune of session places (./places.ts). What fleetd's computers add is
// registered apart, through the plugs. A machine's link, its enrollment and its key are src/link.
//
// The hub's other ways to add a machine (machine_add over SSH from the hub's own computer, machine_hosts) have no
// place here: the service is on no team's network, so a machine always joins with the line.
import { type Area, type NodeHandler, outside } from "../area.ts";
import { antigravityStatus } from "./antigravity.ts";
import { machineAntigravityLogin, machineClaudeLogin, machineJoin } from "./join.ts";
import { LEAD_CALLS as macCalls, macCodeCreate, macCodeStatus, macPair } from "./mac.ts";
import { MAC_ENDED, macEndedJob } from "./mac_ended.ts";
import { NODE_UPDATE, nodeUpdateJob, nodeUpdates } from "./node_update.ts";
import { keepPruned, PRUNE, prune } from "./places.ts";
import { machineRemoveTool } from "./remove.ts";
import { phoneSet } from "./iphone.ts";
import { machineRoles, machineRolesSet } from "./roles.ts";
import { machineRun } from "./run.ts";
import { each, everyBot, keyless, labelled, REMOVED } from "../seeing.ts";

export const LEAD_CALLS = { ...macCalls, machine_run: machineRun };
export { keepPruned } from "./places.ts";
export { autoSessions, liveOn, machineEntries, type MachineRolesEntry, remoteOn, type Roles, rolesOf, tellSims, toolOn } from "./roles.ts";

/** A request's answer is its request's alone: the link hands it to the call that waits (src/link/links.ts). */
const answered: NodeHandler = () => {};

/** How many screens a computer has room for goes by every bot's on it. */
const BUSY = everyBot("how busy a computer is counts every bot on it, and names none");

export const area: Area = {
  name: "machines",
  tools: labelled(REMOVED, ["machine_remove"], labelled(BUSY, ["antigravity_status", "machine_roles", "machine_roles_set"], {
    machine_join: machineJoin,
    machine_claude_login: machineClaudeLogin,
    machine_antigravity_login: machineAntigravityLogin,
    antigravity_status: outside((call, input) => antigravityStatus.outside(call, input)),
    machine_roles: (call) => machineRoles(call),
    machine_roles_set: (call, input) => machineRolesSet(call, input),
    phone_set: phoneSet,
    machine_remove: outside((call, input) => machineRemoveTool(call, input)),
    mac_code_create: async (call) => {
      const made = await macCodeCreate(call);
      await keepPruned(call.tx);
      return made;
    },
    mac_code_status: (call, input) => macCodeStatus(call, input),
  })),
  routes: keyless(everyBot("the code is the pass, and a computer is every bot's on it"), [
    {
      method: "POST",
      path: "/pair/mac",
      // No key: the code is the credential, looked up in the team of the address.
      auth: "team",
      handle: (asked, service) => macPair(service, asked.request, asked.team, asked.remote),
    },
  ]),
  node: each(everyBot("a computer's answer is handed to the call that waits for it"), { node_action_result: answered, mac_result: answered, machine_result: answered }),
  sends: ["node_action", "mac_call", "machine_run"],
  jobs: each(everyBot("a computer is every bot's on it"), { [PRUNE]: prune, [MAC_ENDED]: macEndedJob, [NODE_UPDATE]: nodeUpdateJob }),
  loops: ["machine_roles", "sandbox", "update"],
  // The stage of a deploy's node updates counts from the instance's start.
  start: (service) => void nodeUpdates(service),
};

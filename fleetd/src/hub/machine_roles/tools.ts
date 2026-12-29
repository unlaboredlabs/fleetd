// `machine_roles` and `machine_roles_set`: Settings › Hub › Machines and `fleetd machine set <id> --roles`. A machine
// has no switch per kind of screen: it hosts every kind it can run, as its node reports. `screen_open` and
// `screen_end` are screens.ts's.
import type { MachineRole, MachineRolesEntry } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { leads } from "../leads/index.ts";
import { readable, requireRole } from "../api/grants.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { allowsEverywhere } from "../auth/allows.ts";
import { link } from "../link/index.ts";
import { CAP_AGENTS_MAC } from "../../shared/screens_wire.ts";
import { bestWorker } from "../projects/discover.ts";
import { slots } from "../slots/index.ts";
import { store } from "../store/hub_store.ts";
import { retentionOn } from "../browser/store.ts";
import { anotherMac, isAgentsMac, offeringMac, offersMac, tool } from "./mac.ts";
import { entry, rolesOn, runnerOn, runners, setRoles, setToolOn } from "./places.ts";
import { register as registerScreens } from "./screens.ts";
import { phoneOf, register as registerPhone } from "./iphone.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { SIMS_MAX } from "../../node/mac_tool/protocol.ts";
import { tellSims } from "../mac_tool/index.ts";

export function register(tools: Registry): void {
  tools.add("machine_roles", machineRoles);
  tools.add("machine_roles_set", machineRolesSet);
  registerScreens(tools);
  registerPhone(tools);
}

/** What the app's machine settings read besides roles: the agents' Mac's tool, and whether the caller works there. */
function forCaller(hub: Hub, caller: Caller, e: MachineRolesEntry): MachineRolesEntry {
  const m = e.machineId;
  const mac = tool(hub, m);
  // A Mac that lends simulators may lend its real iPhone too.
  return { ...e, ...(mac ? { mac } : {}), ...(e.sims ? { phone: phoneOf(hub, caller, m) } : {}), operates: allows(caller, "operate", m) };
}

function machineRoles(hub: Hub, caller: Caller) {
  const machines = runners(hub)
    .filter((r) => readable(caller, r.runner.machineId))
    .map((r) => forCaller(hub, caller, entry(r)));
  const best = bestWorker(hub, (m) => readable(caller, m));
  const offers = offeringMac(hub).find((m) => readable(caller, m));
  return {
    machines,
    ...(best ? { best } : {}),
    retention: retentionOn(hub.db.conn),
    ...(machines.length === 0
      ? { next: "No computer has joined yet: add one with fleetd machine add, or run agents in hosted sandboxes by connecting a provider (sandbox_connect)." }
      : offers !== undefined
        ? { next: offersMac(offers) }
        : {}),
  };
}

/**
 * Whether an owner's or admin's word makes `m` the agents' Mac (`machine_roles_set` with `macTool: true`): its node
 * offers to be it, and no other machine of the workspace is. False when its node offers no such thing.
 */
function mayUseAsMac(hub: Hub, caller: Caller, m: string): boolean {
  if (!link(hub).can(m, CAP_AGENTS_MAC)) return false;
  if (!allowsEverywhere(caller, "admin")) {
    throw new ToolError("forbidden", `Making ${m} the agents' Mac is for the workspace's owners and admins.`, "Ask an owner or admin of the workspace, or use an Admin key for all machines.");
  }
  if (anotherMac(hub, m)) {
    throw new ToolError("invalid", `This workspace has an agents' Mac already, so ${m} doesn't become one.`, `Remove the old one first (${settingsPath()} › Machines › the Mac › Remove), then call this again.`);
  }
  return true;
}

function machineRolesSet(
  hub: Hub,
  caller: Caller,
  input: {
    machineId: string;
    roles?: MachineRole[];
    maxSessions?: number;
    autoSessions?: boolean;
    macTool?: boolean;
    maxSims?: number;
    autoSims?: boolean;
    phone?: boolean;
  },
) {
  const m = input.machineId;
  requireRole(caller, "admin", m);
  if (!store(hub).machineGet(m)) throw new ToolError("not_found", `No machine ${m}.`, "machine_roles lists the machines.");
  // A machine whose node offers to be the agents' Mac becomes it here, by an owner's or admin's word.
  const made = input.macTool === true && !isAgentsMac(hub, m) && mayUseAsMac(hub, caller, m);
  const agentsMac = made || isAgentsMac(hub, m);
  if (input.macTool !== undefined && !agentsMac) {
    throw new ToolError(
      "invalid",
      `${m} isn't the agents' Mac, so it has no Mac tool to turn on or off.`,
      `${settingsPath()} › Machines › Add machine › A Mac for agents joins one.`,
    );
  }
  // One whose node offers to be it is a tool as well, whether the workspace made it the agents' Mac or not.
  if (input.roles?.includes("agents") && (agentsMac || link(hub).can(m, CAP_AGENTS_MAC))) {
    throw new ToolError(
      "invalid",
      agentsMac ? `${m} is the agents' Mac: a tool for agents on other machines, so it never runs agents or leads itself.` : `${m} is set up as a Mac for agents' commands, so it never runs agents or leads itself.`,
      "Run agents on another machine; they use this Mac with `mac run` and `mac sim`.",
    );
  }
  if (input.maxSessions !== undefined && (!Number.isInteger(input.maxSessions) || input.maxSessions < 1 || input.maxSessions > 64)) {
    throw new ToolError("invalid", "maxSessions: 1 to 64.");
  }
  if (input.maxSims !== undefined && (!Number.isInteger(input.maxSims) || input.maxSims < 1 || input.maxSims > SIMS_MAX)) {
    throw new ToolError("invalid", `maxSims: 1 to ${SIMS_MAX}.`);
  }
  if (input.phone !== undefined && runnerOn(hub, m)?.runner.lendsSims !== true) {
    throw new ToolError("invalid", `${m} isn't a Mac that lends to agents, so it has no iPhone to lend.`, "plug the iPhone into the agents' Mac, or a Mac that runs agents");
  }
  if (made) {
    const stored = store(hub).machineGet(m);
    if (stored) store(hub).machineUpsert({ ...stored, agentsMac: true });
  }
  const [before, after] = hub.db.transaction((c) => {
    if (input.macTool !== undefined) setToolOn(c, input.macTool);
    const was = rolesOn(c, m);
    const next = { ...was };
    if (input.roles) {
      next.agents = input.roles.includes("agents");
      next.sessions = input.roles.includes("sessions");
    }
    if (input.maxSessions !== undefined) next.maxSessions = input.maxSessions;
    if (input.autoSessions === true) next.maxSessions = undefined;
    if (input.maxSims !== undefined) next.maxSims = input.maxSims;
    if (input.autoSims === true) delete next.maxSims;
    if (input.phone === true) next.phone = true;
    if (input.phone === false) delete next.phone;
    setRoles(c, m, next);
    return [was, next] as const;
  });
  // Reapplying the same roles also retries a queue wake that failed after the role committed.
  if (input.roles) slots(hub).setRunsAgents(m, after.agents);
  // The Mac hears a new number of simulators at once now, not at its next `mac` call.
  if (input.maxSims !== undefined || input.autoSims === true || input.phone !== undefined) tellSims(hub, m);
  const row = runnerOn(hub, m);
  if (!row) throw new ToolError("not_found", `No machine ${m}.`);
  let next: string | undefined;
  if (made) {
    next = `${m} is the agents' Mac now: agents' mac commands run there.`;
  } else if (before.agents && !after.agents) {
    void leads(hub).onMachineUnavailable(m).catch((error) => console.warn(`machine_roles: lead move off ${m} failed:`, error));
    next = `${m} takes no new agents: running agents finish their work, and leads running there carry on on another machine.`;
  } else if (!before.agents && after.agents) {
    void leads(hub).checkFailover().catch((error) => console.warn(`machine_roles: lead placement onto ${m} failed:`, error));
    next = `${m} runs agents again: queued agents and waiting leads start as room opens.`;
  } else if (input.phone !== undefined && before.phone !== after.phone) {
    next = after.phone
      ? `Agents may borrow the iPhone plugged into ${row.runner.name} now, one at a time (mac phone start). The setup checklist on its page says what is left to do.`
      : `Agents can't borrow ${row.runner.name}'s iPhone any more: a lend under way ended.`;
  } else if (input.macTool !== undefined) {
    next = input.macTool
      ? `Agents may use ${m} again: their mac commands run there.`
      : `Agents' mac commands now answer that ${m} is turned off.`;
  }
  return { machine: forCaller(hub, caller, entry(row)), ...(next === undefined ? {} : { next }) };
}

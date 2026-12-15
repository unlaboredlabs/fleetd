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
import { bestWorker } from "../projects/discover.ts";
import { store } from "../store/hub_store.ts";
import { retentionOn } from "../browser/store.ts";
import { isAgentsMac, tool } from "./mac.ts";
import { macUnlock } from "./mac_unlock.ts";
import { entry, rolesOn, runners, setRoles, setToolOn } from "./places.ts";
import { register as registerScreens } from "./screens.ts";
import { phoneOf, register as registerPhone } from "./iphone.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { SIMS_MAX } from "../../node/mac_tool/protocol.ts";
import { tellSims } from "../mac_tool/index.ts";

export function register(tools: Registry): void {
  tools.add("machine_roles", machineRoles);
  tools.add("machine_roles_set", machineRolesSet);
  tools.add("mac_unlock", macUnlock);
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
  const best = bestWorker(hub);
  return {
    machines,
    ...(best ? { best } : {}),
    retention: retentionOn(hub.db.conn),
    ...(machines.length === 0 ? { next: "No computer has joined yet: add one with fleetd machine add, or run agents in hosted sandboxes by connecting a provider (sandbox_connect)." } : {}),
  };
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
  const agentsMac = isAgentsMac(hub, m);
  if (input.macTool !== undefined && !agentsMac) {
    throw new ToolError(
      "invalid",
      `${m} isn't the agents' Mac, so it has no Mac tool to turn on or off.`,
      `${settingsPath()} › Machines › Add machine › A Mac for agents joins one.`,
    );
  }
  if (agentsMac && input.roles?.includes("agents")) {
    throw new ToolError(
      "invalid",
      `${m} is the agents' Mac: a tool for agents on other machines, so it never runs agents or leads itself.`,
      "Run agents on another machine; they use this Mac with `mac run` and `mac sim`.",
    );
  }
  if (input.maxSessions !== undefined && (!Number.isInteger(input.maxSessions) || input.maxSessions < 1 || input.maxSessions > 64)) {
    throw new ToolError("invalid", "maxSessions: 1 to 64.");
  }
  if (input.maxSims !== undefined && (!Number.isInteger(input.maxSims) || input.maxSims < 1 || input.maxSims > SIMS_MAX)) {
    throw new ToolError("invalid", `maxSims: 1 to ${SIMS_MAX}.`);
  }
  if (input.phone !== undefined && runners(hub).find((r) => r.runner.machineId === m)?.runner.lendsSims !== true) {
    throw new ToolError("invalid", `${m} isn't a Mac that lends to agents, so it has no iPhone to lend.`, "plug the iPhone into the agents' Mac, or a Mac that runs agents");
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
  // The Mac hears a new number of simulators at once now, not at its next `mac` call.
  if (input.maxSims !== undefined || input.autoSims === true || input.phone !== undefined) tellSims(hub, m);
  // TODO(bun): hub/slots `set_runs_agents` once the slots area has it; it reads machine_roles itself meanwhile.
  const row = runners(hub).find((r) => r.runner.machineId === m);
  if (!row) throw new ToolError("not_found", `No machine ${m}.`);
  let next: string | undefined;
  if (before.agents && !after.agents) {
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

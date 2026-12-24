// MCP tools for a person's own computer ("Let bots use this computer").
// Only a signed-in person's own app may turn their computer on, list it, stop work on it, or turn it off.
import type { PersonalComputerChangedData } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { getOn } from "../people/store.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import {
  countEnabled,
  createPersonalComputer,
  getPersonalComputer,
  listEnabledForPerson,
  revokePersonalComputer,
  toWireComputer,
} from "./store.ts";

/** Hooks plugged in by the live personal-computer link area (online/active state, disconnect, stop, node notify). */
export type PersonalComputerRuntimeHooks = {
  liveState: (computerId: string) => { online: boolean; active?: import("../../shared/contracts.ts").PersonalComputerActive };
  disconnectRevoked: (computerId: string, reason: string) => void;
  stopWork: (computerId: string, runId?: string) => Promise<boolean>;
  notifyPresenceChanged: (enabled: boolean) => void;
};

export const runtimeHooks = (hub: Hub): PersonalComputerRuntimeHooks =>
  hub.area<PersonalComputerRuntimeHooks>("personal_computers_hooks", () => ({
    liveState: () => ({ online: false }),
    disconnectRevoked: () => {},
    stopWork: async () => false,
    notifyPresenceChanged: () => {},
  }));

export function setRuntimeHooks(hub: Hub, hooks: PersonalComputerRuntimeHooks): void {
  Object.assign(runtimeHooks(hub), hooks);
}

function requireActiveHuman(hub: Hub, caller: Caller): string {
  if (!isHuman(caller) || !caller.person) {
    throw new ToolError("forbidden", "Only a signed-in person can manage their personal computers.");
  }
  const person = getOn(hub.db.conn, caller.person.personId);
  if (!person || person.removedAt !== undefined) {
    throw new ToolError("forbidden", "Your account is no longer active in this workspace.");
  }
  return person.personId;
}

export function emitPersonalComputerChanged(
  hub: Hub,
  data: PersonalComputerChangedData,
  summary: string,
): void {
  try {
    events(hub).append({
      at: isoMs(hub.clock.now()),
      type: "personal_computer.changed",
      summary,
      data,
    });
  } catch (error) {
    console.warn("personal_computers: failed to append event:", error);
  }
}

export function register(tools: Registry): void {
  tools.add("personal_computer_list", (hub, caller) => {
    const personId = requireActiveHuman(hub, caller);
    const hooks = runtimeHooks(hub);
    const rows = listEnabledForPerson(hub.db.conn, personId);
    return {
      computers: rows.map((row) => toWireComputer(row, hooks.liveState(row.computerId))),
    };
  });

  tools.add("personal_computer_enable", (hub, caller, input) => {
    const personId = requireActiveHuman(hub, caller);
    const before = countEnabled(hub.db.conn);
    const stored = createPersonalComputer(hub.db.conn, {
      personId,
      name: input.name,
      platform: input.platform,
      pubKey: input.pubKey,
      nowMs: hub.clock.now(),
    });
    const hooks = runtimeHooks(hub);
    if (before === 0) hooks.notifyPresenceChanged(true);
    emitPersonalComputerChanged(
      hub,
      { personId, computerId: stored.computerId, change: "enabled" },
      `Enabled personal computer ${stored.name}`,
    );
    return { computer: toWireComputer(stored, hooks.liveState(stored.computerId)) };
  });

  tools.add("personal_computer_disable", (hub, caller, input) => {
    const personId = requireActiveHuman(hub, caller);
    const existing = getPersonalComputer(hub.db.conn, input.computerId);
    if (!existing) return { ok: true };
    if (existing.personId !== personId) {
      throw new ToolError("forbidden", "You can only turn off your own personal computer.");
    }
    const revoked = revokePersonalComputer(hub.db.conn, input.computerId, hub.clock.now());
    const hooks = runtimeHooks(hub);
    hooks.disconnectRevoked(input.computerId, "personal computer switch turned off");
    if (revoked) {
      if (countEnabled(hub.db.conn) === 0) hooks.notifyPresenceChanged(false);
      emitPersonalComputerChanged(
        hub,
        { personId, computerId: existing.computerId, change: "disabled" },
        `Disabled personal computer ${existing.name}`,
      );
    }
    return { ok: true };
  });

  tools.add("personal_computer_stop", async (hub, caller, input) => {
    const personId = requireActiveHuman(hub, caller);
    const existing = getPersonalComputer(hub.db.conn, input.computerId);
    if (!existing || existing.revokedAt !== undefined) {
      throw new ToolError("not_found", "No active personal computer with that id.");
    }
    if (existing.personId !== personId) {
      throw new ToolError("forbidden", "You can only stop work on your own personal computer.");
    }
    const stopped = await runtimeHooks(hub).stopWork(input.computerId, input.runId);
    return { ok: true, stopped };
  });
}

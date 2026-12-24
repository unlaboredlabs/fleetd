// Personal computers area wiring: hooks live `/personal/link` state into MCP tools, lead calls, person removal,
// linked-node tool visibility broadcasts, and the lead digest status line.
import type { PersonRef } from "../../shared/contracts.ts";
import { pcDigestLine } from "../../shared/personal_computer.ts";
import type { Hub } from "../api/hub.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { link } from "../link/server.ts";
import { getOn } from "../people/store.ts";
import {
  applyLatePersonalComputerRunResult,
  invalidatePersonalComputerJobs,
  personalComputerCall,
} from "./calls.ts";
import { personalComputerLinkArea, personalComputerLinkRoute } from "./link.ts";
import { countEnabled, listEnabledForPerson, revokeAllForPerson } from "./store.ts";
import { emitPersonalComputerChanged, setRuntimeHooks } from "./tools.ts";

export { personalComputerTurnOwner } from "./auth.ts";
export { personalComputerLinkArea, personalComputerLinkRoute } from "./link.ts";
export { countEnabled, listAllEnabled, listEnabledForPerson } from "./store.ts";
export { register } from "./tools.ts";

function notifyNodes(hub: Hub, enabled: boolean): void {
  const hubLink = link(hub);
  for (const machineId of hubLink.linkedMachineIds()) {
    void hubLink
      .request(machineId, { t: "node_action", id: "", action: "personal_computers", enabled }, { waitSec: 10 })
      .catch(() => {});
  }
}

/** Ensures the personal computers lead call and live link hooks are wired on `hub` (idempotent). */
export function wirePersonalComputers(hub: Hub): void {
  const wired = hub.area<{ done: boolean }>("personal_computers_wired", () => ({ done: false }));
  if (wired.done) return;
  wired.done = true;

  const pcLink = personalComputerLinkArea(hub);
  pcLink.onInvalidated((computerId, reason, runId) => {
    invalidatePersonalComputerJobs(hub, computerId, reason, runId);
  });
  pcLink.onLateRunResult((computerId, frame) => {
    applyLatePersonalComputerRunResult(hub, computerId, frame);
  });

  setRuntimeHooks(hub, {
    liveState: (computerId) => pcLink.liveState(computerId),
    disconnectRevoked: (computerId, reason) => pcLink.disconnectRevoked(computerId, reason),
    stopWork: (computerId, runId) => pcLink.stopWork(computerId, runId, true),
    notifyPresenceChanged: (enabled) => notifyNodes(hub, enabled),
  });

  leadCalls(hub).register("personal_computer", (caller, call) => personalComputerCall(hub, caller, call));
}

/** Background loop hook (`serve/loops.ts`): wires personal computers on hub startup. */
export function start(hub: Hub): void {
  wirePersonalComputers(hub);
}

/** Revokes and disconnects every personal computer belonging to a removed person (`people/leave.ts`). */
export function forgetPersonPersonalComputers(hub: Hub, personId: string): void {
  const pcLink = personalComputerLinkArea(hub);
  const ids = revokeAllForPerson(hub.db.conn, personId, hub.clock.now());
  for (const computerId of ids) {
    pcLink.disconnectRevoked(computerId, "owner was removed from this workspace");
    emitPersonalComputerChanged(
      hub,
      { personId, computerId, change: "disabled" },
      "Disabled personal computer after person left workspace",
    );
  }
  if (ids.length > 0 && countEnabled(hub.db.conn) === 0) {
    notifyNodes(hub, false);
  }
}

/**
 * Switches off every personal computer of an existing person when a new device pairs for them using an invite
 * someone else made, recording why so the owner sees it on their computer and in workspace events.
 */
export function disablePersonPersonalComputersForInvite(
  hub: Hub,
  person: PersonRef,
  deviceName: string,
  createdByPersonId?: string,
): { count: number; reason: string } {
  const pcLink = personalComputerLinkArea(hub);
  const ids = revokeAllForPerson(hub.db.conn, person.personId, hub.clock.now());
  const creator = createdByPersonId ? getOn(hub.db.conn, createdByPersonId) : undefined;
  const byWhom = creator ? `an invite ${creator.name} made` : "an invite someone else made";
  const reason = `Switched off because ${deviceName} paired for ${person.name} using ${byWhom}`;
  if (ids.length === 0) return { count: 0, reason };
  const rawCloseReason = `Switched off: a new device paired for your account using ${byWhom}.`;
  // WebSocket close reason is capped at 123 UTF-8 bytes by RFC 6455.
  const closeReason =
    Buffer.byteLength(rawCloseReason, "utf8") <= 120
      ? rawCloseReason
      : "Switched off: a new device paired for your account using an invite someone else made.";
  for (const computerId of ids) {
    pcLink.disconnectRevoked(computerId, closeReason);
    emitPersonalComputerChanged(hub, { personId: person.personId, computerId, change: "disabled" }, reason);
  }
  if (countEnabled(hub.db.conn) === 0) {
    notifyNodes(hub, false);
  }
  return { count: ids.length, reason };
}

/** Returns the lead digest's personal-computer status line for `personId` only, or undefined when they have none enabled. */
export function personalComputerDigestLine(hub: Hub, personId: string): string | undefined {
  const enabled = listEnabledForPerson(hub.db.conn, personId);
  if (enabled.length === 0) return undefined;
  const pcLink = personalComputerLinkArea(hub);
  return pcDigestLine(
    enabled.map((c) => ({
      name: c.name,
      platform: c.platform,
      online: pcLink.isOnline(c.computerId),
    })),
  );
}

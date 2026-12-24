// Deterministic, sticky placement for bot leads (decision leads.no-home-machine).
//
// Same rule as agents: the workspace's own machines that take agents first (in deterministic lexicographical order by
// machineId), then fleetd's computers on cloud teams that have them. Once placed, a lead stays where it runs until
// that machine is unreachable for LEAD_MOVE_AFTER_MS (2 minutes), removed, or stops taking agents — then carries on at
// the next eligible place and never moves back. Pure: both the hub and fleetd cloud import it.
import type { MachineId } from "../../shared/contracts.ts";
import { AI_SETTINGS } from "../../shared/settings_path.ts";

/** How long a lead's current machine must be unreachable before the lead moves to another eligible place. */
export const LEAD_MOVE_AFTER_MS = 2 * 60_000;

/** One machine as lead placement sees it. */
export type LeadMachine = {
  machineId: MachineId;
  /** Connected and not offline. */
  online: boolean;
  /** Takes agents (`roles.agents` and not the dedicated agents' Mac). */
  agents: boolean;
  /** Usable runner / not paused or degraded. Defaults true when omitted. */
  ready?: boolean;
  /** Not ready because no model login reaches its runner (`degradedCause` "claude_login"): connecting one fixes it. */
  needsModel?: boolean;
  /** True for fleetd's computers (`RUNNER_ID`), always ranked after the team's own machines. */
  hosted?: boolean;
};

/** A bot's blocked reason while no model is connected for any machine that could run its lead. */
export const CONNECT_MODEL = "Connect a model to start";

/** A bot's blocked reason while an endpoint is added but none of its models is on, and nothing else could run the bot. */
export const NO_MODEL_ON = "No model is switched on";
/** The same with where to switch one on: the row's reason, and what a held message's sender is told. */
export const noModelOnSaid = (): string => `${NO_MODEL_ON}. Switch one on in ${AI_SETTINGS}.`;

/** What placement decides for one bot's lead. */
export type LeadPlacement =
  | { kind: "stay"; machineId: MachineId }
  | { kind: "place"; machineId: MachineId }
  | { kind: "move"; from: MachineId; to: MachineId; reason: "offline" | "removed" | "no_agents" }
  | { kind: "wait"; reason: "no_machine" | "offline_grace"; current?: MachineId; remainingMs?: number };

/** Deterministic order: own machines first, then fleetd's computers; within each group, ascending by machineId. */
export function compareLeadMachines(a: LeadMachine, b: LeadMachine): number {
  const ah = a.hosted === true ? 1 : 0;
  const bh = b.hosted === true ? 1 : 0;
  if (ah !== bh) return ah - bh;
  return a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0;
}

/** Online machines eligible to run a lead, in deterministic placement order. */
export function eligibleLeadMachines(machines: readonly LeadMachine[]): LeadMachine[] {
  return machines
    .filter((m) => m.online && m.agents && m.ready !== false)
    .sort(compareLeadMachines);
}

/**
 * Why no machine can run a lead, when none can: "model" while a machine is online and takes agents but no model is
 * connected for it (connecting one is all it needs), else "offline". Undefined while one can.
 */
export function leadBlocker(machines: readonly LeadMachine[]): "model" | "offline" | undefined {
  if (eligibleLeadMachines(machines).length > 0) return undefined;
  return machines.some((m) => m.online && m.agents && m.needsModel === true) ? "model" : "offline";
}

/**
 * Decides where a bot's lead should run given the workspace's machines and where it currently runs (`current`).
 * Sticky: never moves off a reachable eligible machine, and never moves back when an earlier machine returns.
 */
export function placeLead(
  machines: readonly LeadMachine[],
  current: MachineId | undefined,
  opts: { offlineSinceMs?: number; nowMs?: number; moveAfterMs?: number } = {},
): LeadPlacement {
  const eligible = eligibleLeadMachines(machines);
  if (current === undefined) {
    const first = eligible[0];
    return first ? { kind: "place", machineId: first.machineId } : { kind: "wait", reason: "no_machine" };
  }
  const cur = machines.find((m) => m.machineId === current);
  if (cur && cur.agents) {
    if (cur.online) return { kind: "stay", machineId: current };
    const moveAfterMs = opts.moveAfterMs ?? LEAD_MOVE_AFTER_MS;
    const now = opts.nowMs ?? 0;
    const since = opts.offlineSinceMs ?? now;
    const elapsed = Math.max(0, now - since);
    if (elapsed < moveAfterMs) {
      return { kind: "wait", reason: "offline_grace", current, remainingMs: moveAfterMs - elapsed };
    }
    const next = eligible.find((m) => m.machineId !== current);
    return next
      ? { kind: "move", from: current, to: next.machineId, reason: "offline" }
      : { kind: "wait", reason: "no_machine", current };
  }
  const next = eligible.find((m) => m.machineId !== current);
  return next
    ? { kind: "move", from: current, to: next.machineId, reason: cur ? "no_agents" : "removed" }
    : { kind: "wait", reason: "no_machine" };
}

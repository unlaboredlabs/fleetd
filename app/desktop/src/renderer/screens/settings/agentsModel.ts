// Max agents: how many of a project's agents may run at once, how many a machine runs, and the fleet-wide cap above
// every project, which an admin sets on Workspace › Machines (unset, every machine's cap added up). The hub enforces all three (a spawn past the cap queues and starts when a slot frees); this is how the app reads and words
// them. Pure, so it is tested without a screen.
import type { ComputerPick, ProjectRef, SandboxState, SlotState, SlotStatePerMachine } from "../../../shared/contracts";
import { hostedProvider, RUNNER_ID, specOf } from "../../../shared/providers";
import { adminGroup } from "../../../shared/settingsPages";

export interface ProjectAgents {
  /** Agents of the project running now (its lead's own turns aside). Above `max` right after a lower. */
  readonly running: number;
  /** Agents waiting for a slot, paused ones included. */
  readonly queued: number;
  /** The project's max: its own, or the default (`cap`) it follows. */
  readonly max: number;
  /** The default: its machine's cap, or the fleet cap when that is lower. */
  readonly cap: number;
  /** What holds a higher max back until an admin raises it: its machine's cap with the hosted limits it goes on to,
   * or the one provider's limit its bot picked (Hold). */
  readonly machineCap: number;
  /** Its machine's own slots alone. */
  readonly machineOwn: number;
  /** The slider's top: the fleet cap, which a machine may be raised to. */
  readonly top: number;
  /** What it runs at most now: its max, within its machine's cap and the fleet cap. */
  readonly limit: number;
  /** Slots free now on its machine, within the fleet cap: every project's agents there count, not just its own. */
  readonly free: number;
  /** Whether a person set the project's own max, which no fleet or machine change moves; false: it follows `cap`. */
  readonly own: boolean;
}

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/**
 * The top of the project and machine sliders: the fleet cap when set, else room to raise past what the machines fit. A
 * hub from before machine caps sends no `perMachine`, and its cap is the fleet's.
 */
export const sliderTop = (slots: SlotState): number => (slots.perMachine === undefined ? slots.cap : (slots.fleetCap ?? fleetTop(slots.cap)));

/** A hosted provider's limit, by the name a person knows it by. */
export interface ProviderLimit {
  readonly name: string;
  readonly limit: number;
}

/**
 * Where a bot's agents go besides its machine's own slots, as the hub's slot board places them: the one provider its
 * Runs on picked (`pinned`: that provider's limit alone holds them, never its machine's cap), or, on Automatic, the
 * connected providers it goes on to once the machine is full (`spill`).
 */
export interface Hold {
  readonly pinned?: ProviderLimit;
  readonly spill: ReadonlyArray<ProviderLimit>;
  /** fleetd's computers on a cloud team: the team's plan holds its agents (fleetd-cloud README "Billing"). */
  readonly provided?: true;
}

/**
 * On a fleetd cloud team whose hub has no sandbox_get (fleetd's computers are on for it): what its plan runs at once,
 * as the slot board's hosted limits say it (none while its credits or cap hold its computers).
 */
export const providedHold = (slots: SlotState): Hold => ({
  provided: true,
  spill: [{ name: "fleetd's computers", limit: (slots.hosted ?? []).reduce((n, h) => n + h.limit, 0) }],
});

const NO_HOLD: Hold = { spill: [] };

export function holdOf(pick: Pick<ComputerPick, "kind"> | undefined, sandboxes: Pick<SandboxState, "providers" | "linux"> | undefined): Hold {
  const connected = (sandboxes?.providers ?? []).filter((p) => p.connected);
  const of = (p: { provider: string; limit: number }): ProviderLimit => ({ name: specOf(p.provider).name, limit: p.limit });
  if (pick !== undefined) {
    const p = connected.find((x) => x.provider === pick.kind);
    return { pinned: p ? of(p) : { name: specOf(pick.kind).name, limit: 0 }, spill: [] };
  }
  const linux = sandboxes?.linux ?? "ours_first";
  if (linux === "ours_only") return NO_HOLD;
  return { spill: connected.filter((p) => linux === "ours_first" || p.provider === linux).map(of) };
}

export function projectAgents(slots: SlotState, project: ProjectRef, hold: Hold = NO_HOLD): ProjectAgents {
  const row = slots.perProject.find((p) => sameRef(p.projectRef, project));
  // `slots.cap` is every machine's cap added up, so a project is held to its own machine's, and the hosted limits it
  // goes on to: the hub's runner has no slots of its own.
  const machine = slots.perMachine?.find((m) => m.machineId === project.machineId);
  const machineOwn = project.machineId === RUNNER_ID ? 0 : (machine?.cap ?? slots.cap);
  const hosted = hold.spill.reduce((n, p) => n + p.limit, 0);
  const machineCap = hold.pinned ? hold.pinned.limit : machineOwn + hosted;
  const cap = Math.min(machineCap, slots.cap);
  const top = Math.max(1, sliderTop(slots));
  // A hub from before `own` lists only projects set or busy, and says nothing of which: a max at the top reads as the
  // default.
  const own = row?.own ?? (row !== undefined && row.maxAgents < cap);
  // On the default (or no row: nothing running or waiting), it follows `cap` whatever the row says.
  const max = own && row !== undefined ? Math.min(row.maxAgents, top) : cap;
  // A hub from before machine caps runs its projects as one machine: what is used is what runs there.
  // On a provider it picked, its own agents are what the board shows of its use there.
  const using = hold.pinned ? (row?.running ?? 0) : (machine?.running ?? slots.used);
  const free = Math.max(0, Math.min(machineCap - using, slots.cap - slots.used));
  return { running: row?.running ?? 0, queued: row?.queued ?? 0, max, cap, machineCap, machineOwn, top, limit: Math.min(max, cap), free, own };
}

/** Where the max comes from, beside the slider: its own setting, or the default it follows and what sets it. */
export function sourceLine(slots: SlotState, a: ProjectAgents, machineId?: string, hold: Hold = NO_HOLD): string {
  if (a.own) return `Set for this bot. The default is ${a.cap}.`;
  const fleet = slots.fleetCap !== undefined && slots.fleetCap <= a.cap;
  if (fleet) return "Uses the default: the workspace's limit for all bots together.";
  if (hold.provided) return "Uses the default: the workspace's plan.";
  const provider = providerHolding(machineId, hold);
  return provider !== undefined ? `Uses the default: the limit of ${provider}.` : "Uses the default: its machine's limit.";
}

/** The provider whose limit alone holds the bot: the one its Runs on picked, or on the hub's runner the hosted one. */
const providerHolding = (machineId: string | undefined, hold: Hold): string | undefined =>
  hold.pinned?.name ?? (machineId === RUNNER_ID ? (hold.spill[0]?.name ?? hostedProvider().name) : undefined);

/**
 * Said under a project's slider moved past what holds it, null within it: its machine's cap (`machineId` names the
 * machine) and the hosted limits it goes on to, or the one provider's limit that alone holds it.
 */
export function machineHolds(a: ProjectAgents, value: number, machineId: string, hold: Hold = NO_HOLD): string | null {
  if (value <= a.machineCap) return null;
  const n = a.machineCap;
  if (hold.provided) {
    return n === 0
      ? "No agent runs until the workspace has credits or a plan: an admin adds them in Billing."
      : `This workspace's plan runs ${n} agents at once, so this bot runs ${n} until an admin picks a bigger plan in Billing.`;
  }
  const provider = providerHolding(machineId, hold);
  if (provider !== undefined) return `${provider} run at most ${n} agents at once, so this bot runs ${n} until an admin raises their limit.`;
  if (hold.spill.length > 0) {
    const then = hold.spill.map((p) => `${p.name} ${p.limit}`).join(", ");
    return `${machineId} runs at most ${a.machineOwn} agents at once, then ${then}, so this bot runs ${n} until an admin raises one of them.`;
  }
  return `${machineId} runs at most ${n} agents at once, so this bot runs ${n} until an admin raises ${machineId}.`;
}

/** The admin's way from machineHolds to what holds it: the provider's limit on its row, or the machine's max. */
export const holdsLink = (a: ProjectAgents, machineId: string, hold: Hold = NO_HOLD, cloud = false): { text: string; provider: boolean; billing?: true } => {
  if (hold.provided) return { text: "Plans in Billing", provider: true, billing: true };
  const provider = providerHolding(machineId, hold);
  return provider !== undefined
    ? { text: `the limit of ${provider} (${a.machineCap}) in ${adminGroup(cloud)} › Machines`, provider: true }
    : { text: `${machineId}'s max in ${adminGroup(cloud)} › Machines`, provider: false };
};

/** One machine as Settings shows it. */
export interface MachineAgents {
  readonly machineId: string;
  /** What it runs at once: a person's setting, else auto. */
  readonly cap: number;
  /** A person set it; false: auto. */
  readonly set: boolean;
  /** What it is measured to fit, which "Use auto" goes back to. */
  readonly auto: number;
  readonly running: number;
  /** Where the number comes from, in plain words. */
  readonly source: string;
}

const sentence = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

/** Where a machine's number comes from: "Auto: memory 60 GB, about 2 GB an agent.", or a person's setting. */
export function machineSource(m: SlotStatePerMachine): string {
  const { why } = m;
  if (m.maxAgents === undefined) return sentence(`Auto: ${why}`);
  return sentence(`Set by you. Auto would be ${m.auto}: ${why}`);
}

/** Every machine the hub has measured or a person has set, in the hub's order. */
export const machineAgents = (slots: SlotState): MachineAgents[] =>
  (slots.perMachine ?? []).map((m) => ({
    machineId: m.machineId,
    cap: m.cap,
    set: m.maxAgents !== undefined,
    auto: m.auto,
    running: m.running,
    source: machineSource(m),
  }));

/** How many running agents a new max leaves over it: they finish their work, and no new one starts until under. */
export const extrasOver = (running: number, next: number): number => Math.max(0, running - next);

/** What letting go at `next` will do, in one line, while the slider moves. */
export function changeLine(a: ProjectAgents, next: number): string {
  if (next === a.max) {
    const running = a.running === 1 ? "1 agent running now" : `${a.running} agents running now`;
    return a.queued > 0 ? `${running}, ${a.queued} queued.` : `${running}.`;
  }
  const over = extrasOver(a.running, next);
  if (over > 0) {
    const until = next === 1 ? "until none is running" : `until fewer than ${next} run`;
    return `${a.running} running now, ${over} over the new max: they finish their current work, and new agents wait ${until}.`;
  }
  if (a.queued > 0 && next > a.max) {
    // Its machine (or the fleet, when lower) still holds it: only what fits in the slots free there starts, and other
    // projects' agents on the machine hold those too.
    const start = Math.min(a.queued, Math.max(0, Math.min(next - a.running, a.free)));
    const holder = a.cap < a.machineCap ? "the whole fleet" : "its machine";
    if (start === 0) return `Up to ${next} at once, but ${holder} runs ${a.cap} at most: the ${a.queued} queued wait for it.`;
    const rest = start < a.queued && a.free < next - a.running ? `; the rest wait for ${holder}` : "";
    return `Up to ${next} at once. ${start} of the ${a.queued} queued can start now${rest}.`;
  }
  if (next > a.max) return `Up to ${next} at once. Queued agents start as soon as there is room.`;
  return `Up to ${next} at once. New agents wait while ${next} run.`;
}

/** What the lead hears about its own cap at 1: it works one agent at a time. */
export const serialNote = (next: number): string | null => (next === 1 ? "One agent at a time: the lead works through its tasks in order." : null);

/** The pause button's words, for `over` agents above the new max. */
export const pauseLine = (over: number): string =>
  over === 1
    ? "Pause the extra one now"
    : `Pause the ${over} extras now`;

/** A slider value kept within 1 … cap. */
export const clampMax = (value: number, cap: number): number => Math.min(Math.max(1, Math.round(value)), Math.max(1, cap));

/** A change once applied, state first: "Max agents: 3, was 6." */
export const appliedLine = (what: string, from: number, to: number): string => `${what}: ${to}, was ${from}.`;

/** What the agents above a lowered max do; paused ones first, when the pause was asked for. */
export function extrasLine(over: number, paused: number): string | null {
  if (paused > 0) return paused === 1 ? "1 agent saved its work and waits for room." : `${paused} agents saved their work and wait for room.`;
  if (over <= 0) return null;
  return over === 1 ? "1 agent over it finishes its current work first." : `${over} agents over it finish their current work first.`;
}

/** The sliders' top without a fleet cap: room to raise past what the machines fit, never below the sum already. */
export const fleetTop = (cap: number): number => Math.max(64, cap);

/** The most `cap_set` takes for the fleet cap (its contract's maximum). */
export const FLEET_CAP_MAX = 1000;

/** The fleet cap's field on Workspace › Machines: the one set, else the sliders' top it would raise. */
export const fleetCapValue = (slots: SlotState): number => slots.fleetCap ?? sliderTop(slots);

/** A fleet cap as typed: a whole number from 1 to FLEET_CAP_MAX, else null. */
export function fleetCapInput(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/u.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= FLEET_CAP_MAX ? n : null;
}

/**
 * Under the fleet cap's field: unset, how high a bot's Max agents goes all the same; set below what the machines fit
 * together, that it holds every bot under it. Null when it holds nothing back.
 */
export const fleetCapLine = (slots: SlotState): string | null => {
  const sum = (slots.perMachine ?? []).reduce((n, m) => n + m.cap, 0);
  if (slots.fleetCap === undefined) return `Not set: a bot's Max agents goes up to ${sliderTop(slots)}, and each machine runs as many as it has room for.`;
  if (sum > 0 && slots.fleetCap >= sum) return null;
  const fit = sum > 0 ? `, below the ${sum} the machines have room for` : "";
  return `All bots together run at most ${slots.fleetCap} agents${fit}.`;
};

/**
 * Said under a bot's slider at its top, before the place it names (topPlace, a link for an admin): the workspace's
 * fleet cap is that top, and who raises it where. Null below the top, at the most a fleet cap may be, or while its
 * machine holds it lower (machineHolds says that instead).
 */
export function topLine(a: ProjectAgents, value: number, admin: boolean): string | null {
  if (value < a.top || a.top >= FLEET_CAP_MAX || value > a.machineCap) return null;
  return admin ? `To go past ${a.top}, raise the workspace's limit for all bots in` : `To go past ${a.top}, an admin raises the workspace's limit for all bots in`;
}

/** Where topLine sends a person: the fleet cap's page. */
export const topPlace = (cloud = false): string => `${adminGroup(cloud)} › Machines`;

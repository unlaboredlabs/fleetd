// A status row's keys, the events that change one, its clock text and its state word, without the hub (rows.ts reads
// the facts).
import type { BlockedFix, HubEventType, MachineStatus, ProjectRef, ProjectRowState } from "../../shared/contracts.ts";
import { CONNECT_MODEL, noModelOnSaid } from "../leads/placement.ts";
import { isoMs } from "../store/time.ts";

export const DAY_MS = 24 * 3_600_000;

export const pkey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

export function projectRef(key: string): ProjectRef {
  const slash = key.indexOf("/");
  return slash < 0 ? { machineId: key, projectId: "" } : { machineId: key.slice(0, slash), projectId: key.slice(slash + 1) };
}

/** Event types that can change a row: `fleetd status --watch` reads the rows again after one. */
export const CHANGES_A_ROW: HubEventType[] = [
  "machine.online", "machine.offline", "machine.degraded", "machine.guard", "project.added", "project.removed",
  "chat.message", "chat.waiting", "lead.started", "workstream.created", "workstream.running", "workstream.state",
  "workstream.done", "task.queued", "task.started", "task.completed", "task.failed", "task.cancelled", "thread.waiting",
  "thread.usage_limited", "thread.started", "thread.completed", "thread.failed", "thread.interrupted", "request.opened",
  "request.updated", "review.verdict", "change.queued", "change.ready", "change.needs_rebase", "change.ci_failed",
  "change.refused", "change.state", "pr.merged", "pr.merged_outside", "usage.breaker", "usage.resumed", "ci.main",
  "source.stale", "source.fresh",
] as HubEventType[];

export function parts(ms: number, tz: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: p.year, mon: p.month, d: p.day, wd: p.weekday, hm: `${p.hour}:${p.minute}` };
}

/** "14:02" today, "Thu 14:00" within a week, else "Oct 21 14:00", in the hub's zone. */
export function clock(ms: number, now: number, tz: string): string {
  if (Number.isNaN(new Date(ms).getTime())) return isoMs(ms);
  const t = parts(ms, tz);
  const n = parts(now, tz);
  if (t.y === n.y && t.mon === n.mon && t.d === n.d) return t.hm;
  if (Math.abs(ms - now) < 6 * DAY_MS) return `${t.wd} ${t.hm}`;
  return `${t.mon} ${t.d} ${t.hm}`;
}

/** What decides a row's state word. */
export type Facts = { needsYou: boolean; blocked?: string; agents: number; inFlight: number; leadWorking: boolean };

/** Waiting on you first (only you can move it), then blocked, then working; idle when nothing runs or waits. */
export function stateOf(f: Facts): ProjectRowState {
  if (f.needsYou) return "waiting_on_you";
  if (f.blocked !== undefined) return "blocked";
  if (f.agents > 0 || f.inFlight > 0 || f.leadWorking) return "working";
  return "idle";
}

/** What a bot's machine says of it, for its row's blocked reason: rows.ts here, and fleetd cloud's status rows. */
export type MachineFacts = {
  /** The machine's name as people read it. */
  name: string;
  status?: MachineStatus | undefined;
  degradedReason?: string | undefined;
  /** The usage pause on its login, in its own words. */
  usagePaused?: string | undefined;
  /** A window claude rejected on its login, not reset yet: when it resets as the row says it ("14:02"), null unknown. */
  usageHit?: string | null | undefined;
  /** Its link's own pause. */
  paused?: string | undefined;
  /**
   * The bot's lead runs on fleetd's computers while the machine is away (`ProjectStatusRow.leadMoved`, fleetd cloud's
   * lead failover): nothing the machine does blocks the bot then.
   */
  leadMoved?: boolean | undefined;
  /** No eligible machine in the workspace is online to run leads right now (self-hosted waiting state). */
  noMachine?: boolean | undefined;
  /**
   * What stops its lead is that no model is connected (placement.ts leadBlocker "model", or its machine degraded with
   * `degradedCause` "claude_login"): the machine itself is online, and connecting a model is all it takes.
   */
  needsModel?: boolean | undefined;
  /** An endpoint is added and no model of it is on, so nothing can run the lead (projects/picks.ts `noModelOn`). */
  noModelOn?: boolean | undefined;
};

/**
 * Why its machine blocks the bot: no eligible machine online, offline, degraded (and its usage paused), its usage
 * paused, a usage window claude rejected, its link's pause. Nothing while the bot's lead moved off the machine.
 */
export function machineBlock(f: MachineFacts): string | undefined {
  if (f.leadMoved === true) return undefined;
  if (f.needsModel === true && (f.noMachine === true || f.status === "degraded")) return CONNECT_MODEL;
  if (f.noMachine === true) return "No machine is online";
  const why = f.degradedReason?.trim();
  const cant = why ? `${f.name} can't run agents: ${why.replace(/\.+$/, "")} (see Machines)` : `${f.name} can't run agents (see Machines)`;
  if (f.status === "offline") return `${f.name} is offline`;
  if (f.noModelOn === true) return noModelOnSaid();
  if (f.status === "degraded") return f.usagePaused !== undefined ? `${cant}, and its usage is paused` : cant;
  if (f.usagePaused !== undefined) return f.usagePaused;
  if (f.usageHit !== undefined) return f.usageHit === null ? `usage limit reached on ${f.name}` : `usage limit reached on ${f.name} until ${f.usageHit}`;
  return f.paused;
}

/**
 * The one action that fixes `machineBlock`'s reason, for the button beside it: Connect for a model, AI & models to
 * switch one on, Open machine for one
 * offline or degraded, Resume for a usage pause. Undefined while nothing blocks, or nothing the person does fixes it
 * (a usage window claude rejected resets by itself).
 */
export function machineFix(f: MachineFacts): BlockedFix | undefined {
  const reason = machineBlock(f);
  if (reason === undefined) return undefined;
  if (reason === CONNECT_MODEL) return "connect_model";
  if (reason === noModelOnSaid()) return "switch_on_model";
  if (f.noMachine === true || f.status === "offline" || f.status === "degraded") return "open_machine";
  if (f.usagePaused !== undefined) return "resume";
  return undefined;
}

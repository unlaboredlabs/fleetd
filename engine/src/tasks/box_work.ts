// A hosted box's work that didn't come back, told to its task's lead: the `box_work` machine event a team's runner
// sends (fleetd's node/place/hosted.ts, said by node/sessions `boxWork`), and the one a hosted box holder sends, both
// through the executor's `boxWork` sink (./executor/index.ts, set by ./area.ts) in the transaction that writes the
// event.
//
// - `not_back`: a turn's work didn't come back; it stays in the box and is tried again after the next turn.
// - `kept`: the box ended with its work still in it, so it is kept and tried again until `untilMs`.
// - `given_up`: the box was deleted without it: what came back last is all there is.
// - `back`, the service's own (a node's event has no such state): a kept box's work came out after all, so "not back" is
//   never the last word on work that wasn't lost.
// - `stuck`, the service's own too: an agent's start keeps failing, said once while its tries go on, so the lead can
//   tell the person what is wrong and what fixes it, long before it gives up.
// - `folder`: a reader could not restore the newest saved copy. The reader also hears it before its first turn.
// - `room`, the service's own too: an agent that began on fleetd's computers waits for a new one while its bot's own has
//   room for a fresh agent (src/plugs/tasks.ts `goHome`).
// A given-up, stuck, folder or room line wakes the lead, since only it can act on it; the others ride along with its next wake.
// A lead's own box (a bot's lead working in its folder) is told to that lead, always as a quiet line.
//
// Each event is told once: a `task_box_work` row names it by its session, state and the time the machine said it, so
// the same event heard again (a replay, a relink, another instance) adds nothing. One naming a session that is no task
// or lead of this team on this machine is refused: nothing written, no line.
import type { Task } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { MachineEvent } from "fleetd/shared/sessions";
import type { Tx } from "../area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";

export type BoxWork = Extract<MachineEvent, { type: "box_work" }>;
/** What a line tells: a node's event, or the service's own `back`, `stuck`, `folder` and `room`. */
export type Told = Omit<BoxWork, "type" | "state"> & { type?: "box_work"; state: BoxWork["state"] | "back" | "stuck" | "folder" | "room" };

/** The states that wake the lead; the rest ride along with its next wake. */
const WAKES = new Set<string>(["given_up", "stuck", "folder", "room"]);
const STATES = new Set<string>(["not_back", "kept", "given_up"]);
/** The longest the machine's own words go in the line. */
const TEXT_MAX = 600;

const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TEXT_MAX ? `${line.slice(0, TEXT_MAX - 1)}…` : line;
};

/** The lead's line for `e`, about task `taskId`: the machine's words after the task's id, and for a given-up one what
 * the lead can do. */
export function boxWorkLine(taskId: string, e: Told): string {
  return `- ${taskId}: ${body(e)}${e.state === "given_up" ? " Tell its agent what to redo, or start the task again." : ""}`;
}

/** A lead's line for its own box. */
export const leadBoxLine = (e: Told) => `- your own computer: ${body(e)}${e.state === "given_up" ? " Redo what the bot's folder is missing." : ""}`;

function body(e: Told): string {
  const text = oneLine(e.text);
  const until = e.untilMs !== undefined && Number.isFinite(e.untilMs) && !/\buntil\b/.test(text) ? ` It is kept and tried again until ${hhmm(e.untilMs)}.` : "";
  return `${text}${until}`;
}

/** The task whose session `threadId` on `machineId` is, now or before a restart of it (`task_threads`): the session's
 * machine, not its bot's, which differ for a box on fleetd's computers working for a bot on a person's machine. */
async function taskOf(tx: Tx, machineId: string, threadId: string): Promise<Task | undefined> {
  const [now] = await tx<{ data: Task }[]>`
    select data from tasks where thread_id = ${threadId} and coalesce(data->'threadRef'->>'machineId', machine_id) = ${machineId} order by n desc limit 1`;
  if (now) return now.data;
  const [before] = await tx<{ data: Task }[]>`
    select t.data from task_threads p join tasks t on t.team_id = p.team_id and t.n = p.n
    where p.machine_id = ${machineId} and p.thread_id = ${threadId} order by t.n desc limit 1`;
  return before?.data;
}

/** A `box_work` event of `machineId`'s, said at `at`, told to its lead once. False when it was refused. */
export async function boxWorkTold(tx: Tx, clock: Clock, machineId: string, at: string, e: BoxWork): Promise<boolean> {
  if (typeof e.sessionId !== "string" || !STATES.has(e.state) || typeof e.text !== "string" || typeof at !== "string") {
    console.warn(`tasks: a box_work event of ${machineId} was refused: it isn't one the node sends`);
    return false;
  }
  return told(tx, clock, machineId, at, e);
}

/**
 * `e` of session `e.sessionId` on `machineId`, named by `at`, told once: to its task's lead, or to the lead it is.
 * `bot`: the session was that bot's lead, since replaced by a new lead session, which hears it instead. False when the
 * session is neither.
 */
export async function told(tx: Tx, clock: Clock, machineId: string, at: string, e: Told, o: { bot?: string } = {}): Promise<boolean> {
  const task = await taskOf(tx, machineId, e.sessionId);
  // A lead's box runs on its bot's machine, or on fleetd's computers while that machine is down (`thread_machine`).
  let [lead] = task
    ? []
    : await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from leads
        where coalesce(thread_machine, machine_id) = ${machineId} and thread_id = ${e.sessionId} order by project_id limit 1`;
  if (!task && !lead && o.bot !== undefined) [lead] = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from leads where machine_id = ${machineId} and project_id = ${o.bot}`;
  if (!task && !lead) {
    console.warn(`tasks: a box_work event of ${machineId} was refused: session ${e.sessionId.slice(0, 64)} is no task or lead of the team there`);
    return false;
  }
  const fresh = await tx`
    insert into task_box_work (machine_id, thread_id, state, said_at) values (${machineId}, ${e.sessionId}, ${e.state}, ${at})
    on conflict do nothing returning 1`;
  if (fresh.length === 0) return true;
  if (!task) {
    await wakeLead(tx, clock, { machineId: lead!.machine_id, projectId: lead!.project_id }, { kind: "line", line: "recovery", text: leadBoxLine(e) });
    return true;
  }
  // `recovery` rides along with the next wake; `recovery_paused` (fleetd stopped trying, or a start keeps failing) wakes the lead.
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: WAKES.has(e.state) ? "recovery_paused" : "recovery", text: boxWorkLine(task.taskId, e) });
  return true;
}

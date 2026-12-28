// `cap_set`: the fleet cap, a machine's max agents and a project's, as a person sets them (the hub's hub/slots/cap.ts
// and the tool in hub/tasks/tools.ts). The slot board enforces them at every start (./slots.ts); this is the change
// itself, with the hub's refusals, its `agents.cap` events and its words (fleetd's shared/cap_lines, imported).
//
// What the hub held, and what does here:
// - Its board in memory, changed under the board's own lock: here the change is one `change` of the team's board
//   rows (./slots.ts), which holds the team's board until the call's transaction ends. Two calls at once, on two
//   instances, go one after the other, the second on what the first committed: one cap, and each call's event
//   written while it holds the board, so the chat's lines come in the order the caps changed.
// - The release listener that starts the claims a raise granted, at once: here the raise asks for the team's queue
//   to be tried (`retryDue`, a job), in its transaction, so the starts come only after the write commits, from
//   whichever instance takes the job.
// - The chat's quiet line: each `agents.cap` event is the chat area's to land (src/chat/follow.ts), once per event.
// - The lead's wake on a raise: `wakeLead` in the same transaction.
// - Pausing the extras (the tasks area's `pauseExtras`, under its lock, with each brief sent before the task is
//   queued): here in the same transaction. The project's live task rows are locked first, in order, then the board,
//   as every other path takes them; each extra's brief goes on the write queue (./queue), which delivers it once
//   after the commit, and the task is queued with the resume held for its thread (`hold`). A machine that isn't
//   linked, or whose runner can't take the brief, keeps its agent running, as one the hub's node can't reach does.
//   Its slot stays held until the paused run ends (./follow.ts frees it), and the queue then continues the thread.
import type { AgentsCapData, CapSetInput, CapSetOutput, ProjectRef, TaskId } from "fleetd/contracts";
import { refused } from "fleetd/hub/api/grants";
import { allowsEverywhere, unknownMachine, unknownProject } from "fleetd/hub/api/refusals";
import type { Board } from "fleetd/hub/slots/board";
import { isoMs } from "fleetd/hub/store/time";
import { requestId } from "fleetd/hub/tasks/launch";
import { capRaisedText, fleetLine, machineLine, pausedReason, projectLine } from "fleetd/shared/cap_lines";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { append, type Call, projectExists, requireRole, type Tx } from "../area.ts";
import { requireBotAdmin } from "../projects/admin_only.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { prompts } from "../leads/prompts.ts";
import { machine, machineLink } from "../link/rows.ts";
import { providedOn } from "../plugs.ts";
import { asking } from "./calls/question.ts";
import { send, WriteError } from "./queue/index.ts";
import { change, slotState } from "./slots.ts";
import { hold, locked, queue, retryDue } from "./tasks.ts";
import { hostedCapRefusal } from "../plugs/words.ts";
import { settingsPath } from "../settings_path.ts";

export type CapChange = {
  cap?: number;
  machine?: { machineId: string; /** undefined: auto again. */ maxAgents: number | undefined };
  project?: {
    projectRef: ProjectRef;
    /** undefined: back to the default. */
    maxAgents: number | undefined;
    /** Lowering, or at the same max: pause the agents above it now instead of letting them finish. */
    pauseExtras?: boolean;
  };
};

/** A project's agents as the hub's `slots(hub).agents` has them. */
type Agents = { running: number; queued: number; maxAgents: number; own: boolean };

function agentsOf(board: Board, r: ProjectRef): Agents {
  const [running, queued] = board.agents(r);
  return { running, queued, maxAgents: board.maxAgentsOf(r), own: board.maxSource(r).kind === "project" };
}

/** What the board said around the change, read while it held the team's board. */
type Seen = {
  capBefore: number | undefined;
  totalBefore: number;
  machine?: { from: number; set: boolean; to: number };
  project?: { before: Agents; after: Agents; free: number; extras: string[] };
  used: number;
  queued: number;
  /** Claims the change granted: their tasks start once it commits. */
  granted: boolean;
};

/** The change applied to the team's board, checked against the fleet cap first, as the hub's `setCaps` does. */
async function applyChange(tx: Tx, clock: Clock, c: CapChange): Promise<Seen> {
  return await change(tx, clock, (board): [Seen, boolean] => {
    // Unset until someone sets it: the machines' own caps are the only limit across projects.
    const capBefore = board.cap();
    const totalBefore = board.total();
    const fleet = c.cap ?? capBefore;
    const pick = (cap: number) => `Pick 1 to ${cap}, or raise the workspace's limit first.`;
    const projectMax = c.project?.maxAgents;
    if (projectMax !== undefined && fleet !== undefined && projectMax > fleet) {
      throw new ToolError("invalid", `Max agents ${projectMax} is more than the ${fleet} agents the whole workspace runs at once.`, pick(fleet));
    }
    const machineMax = c.machine?.maxAgents;
    if (c.machine && machineMax !== undefined && fleet !== undefined && machineMax > fleet) {
      throw new ToolError("invalid", `Max agents ${machineMax} on ${c.machine.machineId} is more than the ${fleet} agents the whole workspace runs at once.`, pick(fleet));
    }
    const machineBefore = c.machine && { from: board.machineCap(c.machine.machineId), setting: board.machineSetting(c.machine.machineId) };
    const before = c.project && agentsOf(board, c.project.projectRef);
    const queuedBefore = board.state().queued;
    if (c.machine) board.setMachine(c.machine.machineId, c.machine.maxAgents);
    board.setCap(c.cap, c.project ? { projectRef: c.project.projectRef, maxAgents: c.project.maxAgents } : undefined);
    // The board grants every queued claim that now fits; their starts are the queue's, after the commit.
    board.evaluate();
    const state = board.state();
    const seen: Seen = { capBefore, totalBefore, used: state.used, queued: state.queued, granted: state.queued < queuedBefore };
    if (c.machine && machineBefore && machineBefore.setting !== c.machine.maxAgents) {
      seen.machine = { from: machineBefore.from, set: machineBefore.setting !== undefined, to: board.machineCap(c.machine.machineId) };
    }
    if (c.project && before) {
      const r = c.project.projectRef;
      const after = agentsOf(board, r);
      // At the same max too: the app applies a lower max first and offers the pause after it.
      const extras = c.project.pauseExtras && after.maxAgents <= before.maxAgents ? board.extras(r) : [];
      seen.project = { before, after, free: board.room(r), extras };
    }
    return [seen, false];
  });
}

/** One `agents.cap` event: its summary is the chat's quiet line, its data the hub's, keys in its order. */
async function capEvent(
  tx: Tx,
  clock: Clock,
  at: { r?: ProjectRef; machine?: string },
  counts: { from: number; to: number; running: number; queued: number },
  paused: TaskId[],
  line: string,
): Promise<void> {
  const count = (n: number) => Math.max(n, 0);
  const data: Record<string, unknown> = {};
  if (at.r) data.projectRef = at.r;
  Object.assign(data, { from: count(counts.from), to: count(counts.to), running: count(counts.running), queued: count(counts.queued) });
  if (paused.length > 0) data.paused = paused;
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "agents.cap",
    ...(at.r ? { machineId: at.r.machineId, projectId: at.r.projectId } : at.machine !== undefined ? { machineId: at.machine } : {}),
    summary: line,
    data: data as AgentsCapData,
  });
}

/**
 * Tells each running writer or reader of `extras` (whose rows the caller locked) to push its work and end its turn,
 * and queues it with the resume held for its thread; the ones it paused. One whose question waits on its lead keeps
 * running, as on the hub.
 */
async function pauseExtras(tx: Tx, clock: Clock, extras: string[], maxAgents: number): Promise<TaskId[]> {
  const paused: TaskId[] = [];
  for (const holder of extras) {
    const n = Number(holder.slice(1));
    const task = await locked(tx, n);
    const thread = task?.state === "running" ? task.threadRef : undefined;
    if (!task || !thread || (await asking(tx, task.taskId))) continue;
    if (!(await machineLink(tx, thread.machineId))?.linked) continue;
    const set = await prompts(tx).forThread(thread.machineId, thread.threadId);
    try {
      await send({ tx, clock }, thread, set.render("task.pause", { maxAgents }), requestId(task, ["pause", String(task.attempt)]));
    } catch (error) {
      if (error instanceof WriteError) continue;
      throw error;
    }
    await hold(tx, task.taskId, set.render("task.resume", {}));
    await queue(tx, clock, { ...task, attempt: task.attempt + 1 }, "paused", pausedReason(maxAgents));
    paused.push(task.taskId);
  }
  return paused;
}

/** `cap_set`'s change, applied, announced and the lead woken on a raise; the lines it said, in order. */
export async function setCaps(tx: Tx, clock: Clock, c: CapChange): Promise<{ lines: string[]; paused: TaskId[] }> {
  // Rows before the board: a pause queues the project's running tasks, so they are taken first, in order.
  if (c.project?.pauseExtras) {
    const r = c.project.projectRef;
    await tx`select n from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} and state in ('queued', 'running') order by n for update`;
  }
  const seen = await applyChange(tx, clock, c);
  let paused: TaskId[] = [];
  const lines: string[] = [];
  if (c.cap !== undefined && c.cap !== seen.capBefore) {
    const line = fleetLine(seen.capBefore, c.cap, seen.totalBefore);
    await capEvent(tx, clock, {}, { from: seen.capBefore ?? seen.totalBefore, to: c.cap, running: seen.used, queued: seen.queued }, [], line);
    lines.push(line);
  }
  if (c.machine && seen.machine) {
    const { from, set, to } = seen.machine;
    const id = c.machine.machineId;
    const line = machineLine(id, from, to, set, c.machine.maxAgents !== undefined);
    await capEvent(tx, clock, { machine: id }, { from, to, running: seen.used, queued: seen.queued }, [], line);
    lines.push(line);
  }
  if (c.project && seen.project) {
    const r = c.project.projectRef;
    const { before, after, free, extras } = seen.project;
    const from = before.maxAgents;
    const to = after.maxAgents;
    // Back to the default from a max of its own: a change even at the same number.
    const back = c.project.maxAgents === undefined && before.own;
    if (extras.length > 0) paused = await pauseExtras(tx, clock, extras, to);
    const started = Math.max(after.running - before.running, 0);
    // A paused agent holds its slot until its run ends: it is counted among the running until then, as on the hub.
    const line = projectLine({ from, to, started, free, paused: paused.length, running: after.running, back });
    if (to !== from || back || paused.length > 0) {
      await capEvent(tx, clock, { r }, { from, to, running: after.running, queued: after.queued }, paused, line);
      lines.push(line);
    }
    if (to > from) await wakeLead(tx, clock, r, { kind: "line", line: "cap_raised", text: capRaisedText(to, free) });
  }
  if (seen.granted) await retryDue(tx);
  return { lines, paused };
}

/** The `cap_set` tool, with its contract's `checked!` rules, which the decoder leaves out; the hub's refusals in its order. */
export async function capSet(call: Call, input: CapSetInput): Promise<CapSetOutput> {
  const { tx, caller, clock } = call;
  if (input.cap === undefined && input.machine === undefined && input.project === undefined) {
    throw new ToolError("invalid", "expected cap, machine, project or more");
  }
  if (input.machine && (input.machine.maxAgents !== undefined) === (input.machine.auto === true)) {
    throw new ToolError("invalid", "expected machine.maxAgents or machine.auto: true");
  }
  if (input.project && (input.project.maxAgents !== undefined) === (input.project.followDefault === true)) {
    throw new ToolError("invalid", "expected project.maxAgents or project.followDefault: true");
  }
  if ((input.cap !== undefined || input.machine !== undefined) && !allowsEverywhere(caller, "admin")) throw refused(caller, "admin");
  // The hosted runner has no max of its own: its concurrency limit comes from the runner provider.
  if (input.machine?.machineId === RUNNER_ID) {
    if (await providedOn(tx)) {
      const refusal = hostedCapRefusal();
      throw new ToolError("invalid", refusal.message, refusal.fix);
    }
    throw new ToolError("invalid", "Hosted sandboxes have no max of their own: their limit is how many agents run there at once.", `Change the hosted sandboxes' limit in ${settingsPath()} › Machines.`);
  }
  if (input.machine && !(await machine(tx, input.machine.machineId))) throw unknownMachine(input.machine.machineId);
  if (input.project) {
    requireRole(caller, "operate", input.project.projectRef.machineId);
    if (!(await projectExists(tx, input.project.projectRef))) throw unknownProject(input.project.projectRef);
    // A bot's max is an admin's, refused after the hub's own refusals.
    await requireBotAdmin(call, input.project.projectRef, "max_agents");
  }
  const { lines, paused } = await setCaps(tx, clock, {
    ...(input.cap !== undefined ? { cap: input.cap } : {}),
    ...(input.machine ? { machine: { machineId: input.machine.machineId, maxAgents: input.machine.maxAgents } } : {}),
    ...(input.project ? { project: { projectRef: input.project.projectRef, maxAgents: input.project.maxAgents, pauseExtras: input.project.pauseExtras ?? false } } : {}),
  });
  return { slots: await slotState(tx, clock), ...(paused.length > 0 ? { paused } : {}), next: lines.length === 0 ? "Nothing changed." : lines.join(" ") };
}

// The machine breaker (the hub's hub/tasks/breaker.ts and its wiring in hub/tasks/index.ts: `countDeath`, `held_`,
// `holdIfPaused`, `recoveryPaused`, `closeBreaker`, `closeQuietBreakers`, `restoreBreakers` and `breakers.release`):
// when different agents on one machine keep dying (claude exited or stalled), fleetd stops resuming them there until
// the machine has been quiet for a while or an agent there completes. Its dead agents wait, queued; the leads of
// them and of the dead are told once.
//
// What that is on the hub, and what it is here:
// - `Breakers`, a map in the hub's memory, rebuilt at its start from the last `machine.recovery_paused` of each
//   machine. Here it is rows: `task_breakers`, a machine's breaker (open since when, its last death, who opened it),
//   `task_breaker_deaths`, the deaths a closed one has counted (each task's latest), and `task_breaker_holds`, the
//   dead agents an open one holds. Each change loads them into the package's own `Breakers`, which decides, and
//   writes back what it says: the thresholds and the rule are the package's.
// - The hub's one lock around a death. Here a death locks its machine's row (after the follower's turn, the tasks'
//   rows and the board, the order `died` takes them in), so two instances count one after the other. A start and a
//   release take no lock: a start reads, a release deletes its task's hold, and only an open breaker has rows those
//   touch. A completion locks the row only while it is open.
// - `holdIfPaused`, the hub's write of a held task's reason when the breaker opens. Here the opening writes holds
//   only, never another task's row (that would take a task's row after the board); the start reads them
//   (`heldBack`) and leaves the task queued with the hub's reason.
// - The sweep's close of a breaker whose quiet spell is over, and the timer that runs the queue then. Here the
//   opening adds the job `BREAKER`, due when the spell would end: it closes the breaker and has the queue tried, or,
//   when a death made the spell longer, adds itself again for then. Each opening's job ends with that opening.
//
// What a start reads (`heldBack`) and a release are ./breaker_holds.ts, which the start imports.
//
// Bounded: a closed breaker keeps a task's latest death only, and each death counted sweeps the machine's deaths
// past the window; an opening drops them (the rule counts none while open), and a close drops its holds. The sweep
// never touches the open breaker's row or its holds, which are what a held start reads.
//
// What differs from the hub: a task that died twice in the window counts once, as there, but among those that opened
// it it is placed at its latest death, where the hub places it at its first. The doctor's line of an open breaker
// waits for the doctor. A lead hears of its own bot's agents by id and of the rest as others, since it can act on
// its own only; the event, which is the machine's, says what happened there and nothing of which agents or how many.
import type { Task, TaskId } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { QUIET_MS, WINDOW_MS } from "fleetd/hub/tasks/breaker";
import type * as recovery from "fleetd/hub/tasks/recovery";
import { oneLine } from "fleetd/hub/tasks/render";
import { clockTime, list } from "fleetd/hub/tasks/sweep";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, type JobHandler, numberOf, type Tx } from "../area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { load, machineOf, type Row } from "./breaker_holds.ts";

export { heldBack, release } from "./breaker_holds.ts";

/** The job that closes a machine's breaker once its quiet spell is over. */
export const BREAKER = "tasks.breaker";

const bytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Task ids as their numbers, for `any (string_to_array(…)::bigint[])`. */
const numbers = (taskIds: readonly TaskId[]) => taskIds.flatMap((id) => numberOf("T", id) ?? []).join(",");

/** Holds the queued recovering tasks among `taskIds` (every one on the machine when absent) back on the machine's breaker. */
async function hold(tx: Tx, machine: string, taskIds?: TaskId[]): Promise<void> {
  await tx`
    insert into task_breaker_holds (task_id, machine_id, project_id)
    select 'T' || n, ${machine}, project_id from tasks
    where coalesce(data #>> '{threadRef,machineId}', machine_id) = ${machine} and state = 'queued' and data #>> '{recovery,nextAt}' is not null
      and (${taskIds === undefined} or n = any (string_to_array(${numbers(taskIds ?? [])}, ',')::bigint[]))
    on conflict (team_id, task_id) do update set machine_id = excluded.machine_id, project_id = excluded.project_id`;
}

async function breakerEvent(tx: Tx, clock: Clock, machine: string, summary: string, data: { paused: boolean; until?: string }): Promise<void> {
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "machine.recovery_paused",
    machineId: machine,
    summary: oneLine(summary, 200),
    data,
    ...(data.paused ? { attention: "loud" as const } : {}),
  });
}

/**
 * A run of `task` died (`kind`, as `recovery.death` says): counts it toward its machine's breaker when claude exited
 * or stalled. The third different task to die there within the window opens it: the machine's dead agents wait, and
 * their leads and those of the dead are told. While it is open, a death keeps it open longer, and the task waits if
 * it is queued to recover. In the follower's transaction, after the task is written.
 *
 * Its machine is the one it ran on, not its bot's (so agents dying on fleetd's computers never pause recoveries on
 * their bot's own machine). On fleetd's computers each agent has a computer of its own, so its death says
 * nothing of another's: none is counted there.
 */
export async function countDeath(tx: Tx, clock: Clock, task: Task, kind: recovery.Kind): Promise<void> {
  if (kind !== "Exited" && kind !== "Stalled") return;
  const machine = machineOf(task);
  if (machine === RUNNER_ID) return;
  const now = clock.now();
  await tx`insert into task_breakers (machine_id) values (${machine}) on conflict do nothing`;
  const [row] = await tx<Row[]>`select open_since_ms, last_death_ms, opened_by from task_breakers where machine_id = ${machine} for update`;
  const wasOpen = row?.open_since_ms != null;
  const deaths = wasOpen
    ? []
    : await tx<{ task_id: string; at_ms: string }[]>`
        select task_id, at_ms from task_breaker_deaths where machine_id = ${machine} and at_ms > ${now - WINDOW_MS} order by at_ms, task_id`;
  const b = load(machine, row, deaths);
  b.death(machine, task.taskId, now);
  const paused = b.paused(machine);
  if (!paused) {
    await tx`insert into task_breaker_deaths (machine_id, task_id, project_id, at_ms) values (${machine}, ${task.taskId}, ${task.projectRef.projectId}, ${now})
      on conflict (team_id, machine_id, task_id) do update set at_ms = greatest(task_breaker_deaths.at_ms, excluded.at_ms), project_id = excluded.project_id`;
    await tx`delete from task_breaker_deaths where machine_id = ${machine} and at_ms <= ${now - WINDOW_MS}`;
    return;
  }
  const lastDeath = paused.untilMs - QUIET_MS;
  if (wasOpen) {
    await tx`update task_breakers set last_death_ms = ${lastDeath} where machine_id = ${machine}`;
    await hold(tx, machine, [task.taskId]);
    return;
  }
  // It opened: the rule counts no death while it is open.
  await tx`update task_breakers set open_since_ms = ${now}, last_death_ms = ${lastDeath}, opened_by = ${JSON.stringify(paused.openedBy)}::text::jsonb where machine_id = ${machine}`;
  await tx`delete from task_breaker_deaths where machine_id = ${machine}`;
  await hold(tx, machine);
  await opened(tx, clock, machine, paused.openedBy, paused.untilMs);
  await addJob(tx, BREAKER, { machineId: machine, openSince: now }, Math.max(0, (paused.untilMs - now) / 1000));
}

/** A lead's line as a breaker opens (the hub's `pausedLines`): `died` and `waiting` are its own bot's agents, and `others` says that not all who died are. */
function pausedLine(machine: string, untilMs: number, died: TaskId[], waiting: TaskId[], others: boolean): string {
  const within = `died there within ${WINDOW_MS / 60_000} min`;
  const who = died.length === 0 ? `agents ${within}, none of them yours` : others ? `${died.length} of your agents ${within} (${list(died)}), and others on this computer` : `${died.length} agents ${within} (${list(died)})`;
  const yours = waiting.length === 0 ? "None of yours waits on it" : `${list(waiting)} ${waiting.length === 1 ? "waits" : "wait"} to resume`;
  return `- Automatic recovery is paused on ${machine}: ${who}, claude exiting or stalling each time.
  > ${yours}; dead agents there resume again at ${clockTime(untilMs)} if no other dies, or once one there completes. To go on sooner, continue one with message_agent; stop_agent ends it.`;
}

/** The breaker on `machine` opened: its event, and the leads of the dead and the held told, each once, of its own agents. */
async function opened(tx: Tx, clock: Clock, machine: string, openedBy: TaskId[], untilMs: number): Promise<void> {
  const held = (await tx<{ task_id: string }[]>`select task_id from task_breaker_holds where machine_id = ${machine}`).map((r) => r.task_id).sort(bytes);
  const ids = [...new Set([...openedBy, ...held])];
  const refs = await tx<{ task_id: string; machine_id: string; project_id: string }[]>`
    select 'T' || n as task_id, machine_id, project_id from tasks where n = any (string_to_array(${numbers(ids)}, ',')::bigint[])`;
  const leads = new Map<string, { machineId: string; projectId: string; died: TaskId[]; waiting: TaskId[] }>();
  for (const taskId of ids) {
    const r = refs.find((x) => x.task_id === taskId);
    if (!r) continue;
    const key = `${r.machine_id}/${r.project_id}`;
    const entry = leads.get(key) ?? { machineId: r.machine_id, projectId: r.project_id, died: [], waiting: [] };
    leads.set(key, entry);
    if (openedBy.includes(taskId)) entry.died.push(taskId);
    if (held.includes(taskId)) entry.waiting.push(taskId);
  }
  const summary = `automatic recovery paused on ${machine}: agents kept dying there`;
  console.warn(`tasks: machine breaker open: ${summary} (${list(openedBy)})`);
  await breakerEvent(tx, clock, machine, summary, { paused: true, until: isoMs(untilMs) });
  for (const key of [...leads.keys()].sort()) {
    const { machineId, projectId, died, waiting } = leads.get(key)!;
    await wakeLead(tx, clock, { machineId, projectId }, { kind: "line", line: "recovery_paused", text: pausedLine(machine, untilMs, died, waiting, died.length < openedBy.length) });
  }
}

/**
 * Closes the machine's breaker, if open: `completed`, an agent there that got its work done, or else its quiet spell.
 * The tasks it held go on at the queue's next try, which the caller has due.
 */
export async function closeOn(tx: Tx, clock: Clock, machine: string, completed?: Task): Promise<boolean> {
  const [row] = await tx<Row[]>`select open_since_ms from task_breakers where machine_id = ${machine} and open_since_ms is not null for update`;
  if (!row) return false;
  const held = (await tx<{ task_id: string }[]>`delete from task_breaker_holds where machine_id = ${machine} returning task_id`).map((r) => r.task_id).sort(bytes);
  await tx`delete from task_breaker_deaths where machine_id = ${machine}`;
  await tx`update task_breakers set open_since_ms = null, last_death_ms = null, opened_by = '[]' where machine_id = ${machine}`;
  const why = completed ? "an agent completed there" : `no agent died there for ${QUIET_MS / 60_000} min`;
  const summary = `automatic recovery resumes on ${machine}`;
  console.info(`tasks: machine breaker closed: ${summary}: ${why}${completed ? ` (${completed.taskId})` : ""}${held.length === 0 ? "" : ` (held: ${list(held)})`}`);
  await breakerEvent(tx, clock, machine, summary, { paused: false });
  return true;
}

/**
 * `BREAKER`: the opening `openSince` of the machine's breaker, once its quiet spell is over, closes and has the queue
 * tried (`retry`, the tasks' own); a death since made the spell longer, so it looks again then. Another opening's
 * job, or a breaker closed meanwhile, ends here.
 */
export const breakerJob =
  (retry: (tx: Tx) => Promise<void>): JobHandler =>
  async ({ tx, clock }, job) => {
    const { machineId: machine, openSince } = job.data as { machineId: string; openSince: number };
    const [row] = await tx<Row[]>`select open_since_ms, last_death_ms, opened_by from task_breakers
      where machine_id = ${machine} and open_since_ms = ${openSince} for update`;
    if (!row) return;
    const now = clock.now();
    const b = load(machine, row);
    if (b.quiet(now).includes(machine)) {
      await closeOn(tx, clock, machine);
      await retry(tx);
      return;
    }
    const until = b.paused(machine)?.untilMs ?? now;
    await addJob(tx, BREAKER, { machineId: machine, openSince }, Math.max(0, (until - now) / 1000));
  };

/**
 * An imported team's breakers as its hub's log left them (the hub's `restoreBreakers`, at its start): each machine
 * whose last `machine.recovery_paused` opened it is open again, holding its queued recovering tasks, with its job. A
 * hub's event names who opened it; one written here doesn't, and then nobody is said to have.
 */
export async function restore(tx: Tx, clock: Clock): Promise<void> {
  const latest = await tx<{ machine_id: string; created_ms: string; data: { data?: { paused?: boolean; taskIds?: TaskId[]; until?: string } } }[]>`
    select distinct on (machine_id) machine_id, created_ms, data from events
    where type = 'machine.recovery_paused' and machine_id is not null order by machine_id, seq desc`;
  for (const { machine_id: machine, created_ms, data } of latest) {
    const paused = data.data;
    const until = paused?.until !== undefined ? Date.parse(paused.until) : Number.NaN;
    if (paused?.paused !== true || Number.isNaN(until)) continue;
    const at = Number(created_ms);
    await tx`insert into task_breakers (machine_id, open_since_ms, last_death_ms, opened_by)
      values (${machine}, ${at}, ${until - QUIET_MS}, ${JSON.stringify(paused.taskIds ?? [])}::text::jsonb)
      on conflict (team_id, machine_id) do update set open_since_ms = excluded.open_since_ms, last_death_ms = excluded.last_death_ms, opened_by = excluded.opened_by`;
    await tx`delete from task_breaker_deaths where machine_id = ${machine}`;
    await hold(tx, machine);
    await addJob(tx, BREAKER, { machineId: machine, openSince: at }, Math.max(0, (until - clock.now()) / 1000));
  }
}

// A task's life (the hub's hub/tasks, slots, queue, executor, usage, watchdog, work, agents, outage, sweep): what
// the area serves so far, which is reading tasks, work claims and the usage gate. A task's start is in ./tasks.ts and
// the slot board in ./slots.ts; its launch on a linked machine is ./launch.ts, and ./retry.ts tries a team's queue
// again; what a started task's thread does to it, its end among it, is ./follow.ts, and one whose run died goes on in its thread by ./resume.ts; a finished writer's PR is looked up by ./pr.ts. Work claims (the hub's hub/work) are in ./work/ and the usage gate (the hub's hub/usage) in ./usage/. A
// machine's sessions are in ./executor/: the instance holding a machine's socket reads its stream into rows
// (./executor/store.ts) and follows the sessions that are read (./executor/views.ts), and a session call reaches the
// machine from any instance. The task lead calls that read or wait (`agents`, `ask_lead`, `brief_read`, `wait_ci`)
// are ./calls/ and ./ci_wait.ts, which the leads area answers through ./lead_calls.ts; another agent's message to a
// done task that still waits wakes it by ./message_wake.ts.
import monitorMigration from "../../migrations/202612271911_tasks_monitor.sql" with { type: "text" };
import scanToldMigration from "../../migrations/202612281500_tasks_scan_told.sql" with { type: "text" };
import turnReportsMigration from "../../migrations/202612300930_tasks_turn_reports.sql" with { type: "text" };
import { CAP_GATED_TASK_RUN, HUB_CAP_TASK_SIZE } from "fleetd/shared/node_link";
import type { MachineEventFrame, ThreadEventFrame } from "fleetd/shared/sessions";
import { type Area, failure, type NodeHandler } from "../area.ts";
import { pushed } from "../train/pushes.ts";
import { BREAKER, breakerJob } from "./breaker.ts";
import { boxWorkTold } from "./box_work.ts";
import { capSet } from "./cap.ts";
import { CI_WAITS, ciWaitsJob, MONITOR_DUE, monitorDue } from "./ci_wait.ts";
import { executors } from "./executor/index.ts";
import { followJob, STOP, stopJob } from "./follow.ts";
import { HANDOFF, handoffJob } from "./handoff.ts";
import { KEEP, keepJob } from "./kept.ts";
import { MESSAGE_WAKES, messageWakesJob } from "./message_wake.ts";
import { OUTAGE, OUTAGE_LOOP, outageJob } from "./outage/outage.ts";
import { prJobs } from "./pr.ts";
import { prPorts } from "./pr_ports.ts";
import { OWN_PLACEMENT } from "./spawn.ts";
import { QUEUE } from "./queue/index.ts";
import { HELPER_ANSWER, helperAnswerJob } from "./helpers.ts";
import { QUIET_ENDS, quietEndsJob } from "./quiet_end.ts";
import { reads } from "./reads/index.ts";
import { retryJob, startsJob } from "./retry.ts";
import { wake } from "./sweep/every.ts";
import { SWEEP, SWEEP_LOOP, sweepJob } from "./sweep/sweep.ts";
import { taskStop } from "./stop.ts";
import { storageReported } from "./storage.ts";
import { FOLLOW, QUEUED_WAKES, RETRY, retryDue, STARTS_LOOK, taskGet, tasksList } from "./tasks.ts";
import { queued } from "./usage/continue.ts";
import { continues } from "./usage/port.ts";
import { usageResume, usageStatus } from "./usage/tools.ts";
import { follow, TICK, tick } from "./usage/usage.ts";
import { onWatch, WATCH_PATH, WATCHDOG, WATCHDOG_LOOP, watchdogJob } from "./watchdog/watchdog.ts";
import { wake as wakeWork, work } from "./work/index.ts";
import { MERGED, mergedJob, WORKTREES, WORKTREES_LOOP, worktreesJob } from "./worktrees.ts";
import { each, everyBot, ITS_ASKER } from "../seeing.ts";

const claims = work();

/** A session call's answer is its request's alone: the link hands it to the call that waits (src/link/links.ts). */
const answered: NodeHandler = () => {};

export const area: Area = {
  name: "tasks",
  migrations: [
    { name: "202612271911_tasks_monitor", sql: monitorMigration },
    { name: "202612281500_tasks_scan_told", sql: scanToldMigration },
    { name: "202612300930_tasks_turn_reports", sql: turnReportsMigration },
  ],
  abilities: [OWN_PLACEMENT, QUEUED_WAKES, HUB_CAP_TASK_SIZE, CAP_GATED_TASK_RUN],
  tools: {
    tasks_list: ({ tx, caller }, input) => tasksList(tx, caller, input),
    task_get: ({ tx, caller }, input) => taskGet(tx, caller, input),
    task_stop: taskStop,
    cap_set: capSet,
    ...claims.tools,
    ...reads().tools,
    usage_status: usageStatus,
    usage_resume: usageResume,
  },
  jobs: each(everyBot("the queue, the slots on a computer, usage limits and what follows an agent's work are the whole workspace's; a start runs as its bot"), {
    ...claims.jobs,
    ...QUEUE.jobs,
    [RETRY]: retryJob,
    [STARTS_LOOK]: startsJob,
    [FOLLOW]: followJob,
    [STOP]: stopJob,
    [MERGED]: mergedJob,
    ...prJobs(prPorts()),
    [CI_WAITS]: ciWaitsJob,
    [MONITOR_DUE]: monitorDue,
    [MESSAGE_WAKES]: messageWakesJob,
    [QUIET_ENDS]: quietEndsJob,
    [HELPER_ANSWER]: helperAnswerJob,
    [BREAKER]: breakerJob((tx) => retryDue(tx)),
    [HANDOFF]: handoffJob(prPorts()),
    [KEEP]: keepJob,
    [TICK]: (run, job) => tick(run, (job.data as { at?: string }).at),
    [OUTAGE]: outageJob,
    [WATCHDOG]: watchdogJob,
    [SWEEP]: sweepJob,
    [WORKTREES]: worktreesJob,
  }),
  loops: ["usage", ...QUEUE.loops, "outage", "watchdog", "sweep", "work", "slots", "tasks"],
  events(service, team, types) {
    if (team !== undefined) follow(service, team, types);
    if (team !== undefined) {
      let wakeLoops = types === undefined;
      if (types !== undefined) {
        for (const t of types) {
          if (t.startsWith("machine.") || t.startsWith("task.") || t.startsWith("thread.") || t.startsWith("workstream.") || t.startsWith("project.") || t.startsWith("change.")) {
            wakeLoops = true;
            break;
          }
        }
      }
      if (wakeLoops) wake(service, team, [OUTAGE_LOOP, WATCHDOG_LOOP, SWEEP_LOOP, WORKTREES_LOOP]);
    }
    wakeWork(service, team, types);
  },
  // The two events are only handed on in memory: a machine's frames wait behind each handler, its replies among them.
  node: each(everyBot("a computer's agents are of every bot on it, and a frame names an agent by its session"), {
    hb: storageReported,
    session_reply: answered,
    machine_event: ({ team, machine, link }, frame, service) => executors(service).machineEvent(team, machine, frame as unknown as MachineEventFrame, link),
    thread_event: ({ team, machine }, frame, service) => executors(service).threadEvent(team, machine, frame as unknown as ThreadEventFrame),
  }),
  sends: ["session_call"],
  peer: each(ITS_ASKER, {
    "/tasks/view": (request, service) => executors(service).views.onView(request),
    "/tasks/viewed": (request, service) => executors(service).views.onViewed(request),
    [WATCH_PATH]: onWatch,
  }),
  beat: (service) => executors(service).views.beat(),
  // The usage layer's "continue" goes through the write queue from the instance's start; a box's work that didn't come
  // back is its task's lead's (./box_work.ts).
  start(service) {
    continues(service).send = queued(service);
    executors(service).sinks.boxWork = async (tx, machineId, at, event) => void (await boxWorkTold(tx, service.clock, machineId, at, event));
    executors(service).sinks.pushed = (team, r, pushes) =>
      void service.db.transaction(team, (tx) => pushed(tx, r, pushes)).catch((error: unknown) => console.warn(`tasks: pushes of ${r.threadId} not kept: ${failure(error)}`));
  },
};

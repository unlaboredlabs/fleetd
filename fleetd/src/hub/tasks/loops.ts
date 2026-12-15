import type { ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { doctor } from "../doctor/index.ts";
import { executors } from "../executor/index.ts";
import { leadWiring } from "../leads/ports.ts";
import { link } from "../link/index.ts";
import { registerLeadCalls as registerLedger } from "../ledger/calls.ts";
import { capHooks } from "../slots/cap.ts";
import { steerTasks } from "../steer/index.ts";
import { sweep } from "../sweep/index.ts";
import { work } from "../work/index.ts";
import { registerLeadCalls } from "./calls.ts";
import { run as ciWaits } from "./ci_wait.ts";
import { tasks } from "./index.ts";
import { taskHooks } from "./ports.ts";
import { KeptSteps } from "./steps_kept.ts";
import { clockTime } from "./sweep.ts";
import { run as worktrees } from "./worktrees.ts";

const sleep = (hub: Hub) => (ms: number) =>
  new Promise<void>((resolve) => {
    const signal = hub.shutdown.signal;
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * Starts this module's loops (Rust: tasks.run, tasks::ci_wait::run, tasks::worktrees::run), each stopping on `hub.shutdown`, and wires what
 * the Rust hub's `tasks::wire::wire` does: the lead calls, the hooks tasks fill in on other areas (cap_set's pause,
 * the leads' tasks hook, steering, the work area's GitHub reach, the executor's caught-up sink, the sweep's checks). It also registers the ledger's lead calls, whose module has no loops of its own.
 */
export function start(hub: Hub): void {
  registerLedger(hub);
  const t = tasks(hub);
  const reconciling = new Set<string>();
  link(hub).on("hb", (machineId, frame) => {
    if (!Array.isArray(frame.storage) || reconciling.has(machineId)) return;
    reconciling.add(machineId);
    void t.reconcileStorage(machineId, frame.storage).catch(console.warn).finally(() => reconciling.delete(machineId));
  });
  registerLeadCalls(hub);
  // cap_set's "pause the extras" (cap.rs `pause_extras`).
  capHooks(hub).pauseExtras = (r, maxAgents) => t.pauseExtras(r, maxAgents);
  // Digest lines, and listing and cancelling the tasks of removed projects and closed orders (wire.rs TasksForLeads).
  leadWiring(hub).hooks.tasks = {
      digestLines: (r: ProjectRef, since: string | undefined, limit: number) => t.digestLines(r, since, limit),
      agents: (r: ProjectRef) => t.agents(r),
      live: (r: ProjectRef | undefined) => t.live(r),
      liveInRepos: () =>
        t.live(undefined).flatMap(({ taskId, projectRef }) => {
          const repoId = t.get(taskId)?.repoId;
          return repoId !== undefined ? [{ taskId, projectRef, repoId }] : [];
        }),
      cancel: (r: ProjectRef, taskId: string, reason: string) => t.cancelForRemoval(r, taskId, reason),
      leftovers: (r: ProjectRef, workstreamId: string) => t.liveIn(r, workstreamId).filter((id) => !(taskHooks(hub).reviews?.isReviewer(id) ?? false)),
      endFor: (r: ProjectRef, workstreamId: string) => t.endFor(r, workstreamId),
  };
  // The doctor's recovery breaker and unowned sessions checks read the tasks sweep's memory (usage/wire.rs `Fleet`).
  Object.assign(doctor(hub).sources, {
    recoveryPaused: (machineId: string) => {
      const paused = t.recoveryPausedOn(machineId);
      return paused && { openedBy: paused.openedBy, waiting: paused.held, until: clockTime(paused.untilMs) };
    },
    unownedSessions: (machineId: string) => t.unownedOn(machineId),
  });
  // A steer to a task that isn't running waits in its next run's message.
  Object.assign(steerTasks(hub), {
    message: async (caller: { projectRef: ProjectRef; by: string }, taskId: string, text: string, hold?: () => void) => void (await t.message(caller, taskId, text, hold)),
    takeBack: (taskId: string, message: string) => t.takeBack(taskId, message),
    holdMessage: (taskId: string, text: string, hold?: () => void) => t.holdMessage(taskId, text, hold),
    askedAt: (taskId: string) => t.askedAt(taskId),
    answered: (taskId: string, answerTo?: string) => t.answered(taskId, answerTo),
    wakeForMessage: (taskId: string) => t.wakeForMessage(taskId),
    wakeDue: (taskId: string) => t.wakeDue(taskId),
    waitingOn: (taskId: string) => t.waitingOn(taskId),
    closedOrder: (taskId: string) => {
      const task = t.get(taskId);
      return task ? t.closedOrder(task) : undefined;
    },
  });
  // The landing scanner found git on a machine lose or regain GitHub: its agents hear it once per flip.
  work(hub).onGithubReach = (machineId, reached) => t.githubReach(machineId, reached);
  // Before a reconnecting machine renews GitHub tokens or subscribes/wakes held sessions, stop any threads of tasks
  // that moved off it so they cannot act or push on the moved branch.
  const prevBeforeSubscribe = executors(hub).sinks.beforeSubscribe;
  executors(hub).sinks.beforeSubscribe = async (machineId) => {
    await t.stopStaleThreadsOn(machineId);
    await prevBeforeSubscribe?.(machineId);
  };
  // A node back from a restart has reported every run it cut off: resume tasks waiting for it.
  executors(hub).sinks.caughtUp = (machineId) => {
    void t.stopStaleThreadsOn(machineId);
    t.retrySoon();
  };
  sweep(hub).register({ name: "unreachable-tasks", run: () => t.unreachable() });
  // Orphaned tasks, sessions nobody owns, and breakers whose quiet spell is over.
  sweep(hub).register({ name: "tasks", run: () => t.sweep() });
  // A finished agent's kept steps go KEPT_FOR_MS after its end.
  sweep(hub).register({ name: "kept-steps", run: () => void hub.db.transaction((c) => KeptSteps.prune(c, hub.clock.now())) });
  void t.run().catch((error) => console.error("tasks: the follower stopped:", error));
  void ciWaits(hub, t, sleep(hub)).catch((error) => console.error("tasks: the CI waits stopped:", error));
  void worktrees(hub, t, sleep(hub)).catch((error) => console.error("tasks: the worktree sweep stopped:", error));
}

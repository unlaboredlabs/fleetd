// The steers held for a task, as its next run takes them (the hub's hub/tasks/ports.ts `TaskHooks.steer`, which its
// steer area sets when it starts): the words of a steer to a task that isn't running are held on the task's row
// (./tasks.ts `hold`), and the steer itself waits here to be tagged with the run that carries them.
//
// On the hub this is a hook in memory, empty until the steer area starts. Here it is this table of calls, each
// in the caller's transaction, which the steers' area fills; until it does, no steer is held for any task. The
// caller holds the task's row.
import type { Task, ThreadRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";

/** The steer a run is tagged with (the newest held), and the older ones that ride with it. */
export type HeldSteer = { id: string; riders: string[]; text?: string };

export type Steers = {
  /**
   * The steers held for the task become the run's that `clientRequestId` starts on `thread`. The same answer for
   * the same request, however often it is asked: a resume sent again is the same run.
   */
  takeHeld(tx: Tx, taskId: string, thread: ThreadRef, request: string | { runId: string }, through?: string): Promise<HeldSteer | undefined>;
  launched(tx: Tx, clock: Clock, id: string): Promise<void>;
  /** Remove outstanding writes and report what happened to messages pending at Stop. */
  cancelled(tx: Tx, clock: Clock, task: Task, pending: string[]): Promise<string | undefined>;
  dropHeld(tx: Tx, clock: Clock, task: Task): Promise<void>;
  /** The run it was tagged with never went out: it and its riders are held again. */
  rehold(tx: Tx, id: string): Promise<void>;
  /** The task's run was cut for steer run `runId`, which never began: its steers are held again; their words. */
  holdUnrun(tx: Tx, taskId: string, runId: string): Promise<string[]>;
};

export const steers: Steers = {
  takeHeld: async () => undefined,
  launched: async () => {},
  cancelled: async () => undefined,
  dropHeld: async () => {},
  rehold: async () => {},
  holdUnrun: async () => [],
};

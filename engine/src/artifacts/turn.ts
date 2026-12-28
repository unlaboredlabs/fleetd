// One tool-less model turn run for the service itself and read the answer of: a memory import's distilling (the hub's
// hub/executor/turn.ts `ExecutorTurn`, for `Owner.MemoryImport`). The session is launched on a project's machine
// through the tasks area's launch, recorded as the service's own (`memory_imports`), waited on to its end, and
// stopped either way: a session left running holds what it read in a process.
//
// What the hub keeps in memory, and what does here:
// - Its event bus, which wakes the wait at each new event. Here the waits are this instance's (`perInstance`), and
//   the area's `events` hook wakes a team's at each notice; the end itself is a row of `events`, appended by whichever
//   instance holds the machine's link, so the wait reads it there.
// - The session it owns, a row it writes after the launch. Here before it, under the thread the request derives,
//   so an instance that dies while it waits leaves the row: the refresh's pass (./refresh.ts) stops that session
//   once its time is over, and deletes the row.
// - The stop at the end, awaited. Here the tasks area's STOP job, added as the row goes, so the stop is asked for once
//   from any instance.
import type { HubEvent, PersonId, ProjectRef, ThreadRef } from "fleetd/contracts";
import { type LaunchInput, type LaunchOptions, launchCall } from "fleetd/hub/executor/launch_call";
import { addJob, perInstance, type Service, type Tx } from "../area.ts";
import { executors } from "../tasks/executor/index.ts";
import { launch } from "../tasks/executor/sessions.ts";
import { STOP } from "../tasks/follow.ts";
import { refused, type Stop, stopOfEvent } from "../vault/account_stop.ts";
import { markMemorySession } from "./memory_sessions.ts";
import { wakeRefresh } from "./refresh_tick.ts";

/** A turn that stopped without answering; `stop` when its model account was refused for something only a person can end. */
export class TurnFailed extends Error {
  readonly stop?: Stop;
  constructor(message: string, stop?: Stop) {
    super(message);
    if (stop !== undefined) this.stop = stop;
  }
}

/** A memory import's turn still going after this long is stopped, and fails (the hub's `limitMs(MemoryImport)`). */
export const IMPORT_LIMIT_MS = 240_000;
const END_EVENTS = ["thread.completed", "thread.failed", "thread.interrupted", "thread.usage_limited"];

/** The session's first end event after `startedMs`, or undefined while it still runs. */
export async function endEvent(tx: Tx, thread: ThreadRef, startedMs: number): Promise<HubEvent | undefined> {
  // By events_by_thread.
  const [row] = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`
    select seq, data from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
      and type = any (string_to_array(${END_EVENTS.join(",")}, ',')) and created_ms >= ${startedMs}
    order by seq limit 1`;
  return row === undefined ? undefined : ({ ...row.data, seq: Number(row.seq) } as HubEvent);
}

/** Whether the session ended after `startedMs`: true when it completed. */
export async function ended(tx: Tx, thread: ThreadRef, startedMs: number): Promise<boolean | undefined> {
  const row = await endEvent(tx, thread, startedMs);
  return row === undefined ? undefined : row.type === "thread.completed";
}

/** The thread a launch of `input` on `m` names: its id derives from the request. */
export const threadOf = (m: string, input: LaunchInput, options: LaunchOptions): string =>
  launchCall(m, input, options, { title: "", runner: "claude", rules: { allow: [], deny: [] }, skills: [], prompt: "" }).sessionId;

/** The waits under way on this instance, by team: each is woken at the team's next notice. */
type Waits = { readonly byTeam: Map<string, Set<() => void>>; stopping: boolean };
const waits = perInstance((): Waits => ({ byTeam: new Map(), stopping: false }));

/** The area's `events` hook: the team's waits look again (every team's, without one). */
export function wakeTurns(service: Service, team: string | undefined): void {
  const { byTeam } = waits(service);
  for (const [t, wakes] of byTeam) if (team === undefined || t === team) for (const wake of [...wakes]) wake();
}

/** The area's `drain` hook: no end will be read now, so every wait ends. */
export function stopTurns(service: Service): void {
  waits(service).stopping = true;
  wakeTurns(service, undefined);
}

/** Runs one session to its end on a project's machine and gives back its last reply, or throws an Error saying why there is none. */
export type Turn = {
  run(service: Service, team: string, r: ProjectRef, person: PersonId | undefined, input: LaunchInput, options: LaunchOptions): Promise<string>;
};

/** The executors' turn; `limitMs` is IMPORT_LIMIT_MS but in a test that sets its own. */
export const turns = perInstance((): { turn: Turn; limitMs: number } => {
  const held = { limitMs: IMPORT_LIMIT_MS, turn: undefined as unknown as Turn };
  held.turn = { run: (service, team, r, person, input, options) => runTurn(service, team, r, person, input, options, held.limitMs) };
  return held;
});

async function runTurn(service: Service, team: string, r: ProjectRef, person: PersonId | undefined, input: LaunchInput, options: LaunchOptions, limitMs: number): Promise<string> {
  const { db, clock } = service;
  const started = clock.now();
  const thread: ThreadRef = { machineId: r.machineId, threadId: threadOf(r.machineId, input, options) };
  const state = waits(service);
  // Listening before the launch, so an end told before the first look still wakes the wait.
  let changed = false;
  let wake: (() => void) | undefined;
  const onNotice = () => {
    changed = true;
    wake?.();
  };
  const own = state.byTeam.get(team) ?? new Set();
  state.byTeam.set(team, own);
  own.add(onNotice);
  let timer: Timer | undefined;
  let reply: { ok: string } | { err: string; stop?: Stop };
  try {
    await db.transaction(team, async (tx) => {
      await tx`insert into memory_imports (machine_id, thread_id, project_id, person_id, started_ms)
        values (${thread.machineId}, ${thread.threadId}, ${r.projectId}, ${person ?? null}, ${started}) on conflict do nothing`;
      await markMemorySession(tx, clock, r, thread.threadId);
      await wakeRefresh(tx);
    });
    try {
      const launched = await launch(service, team, r.machineId, input, { ...options, usageTags: false });
      if (launched.threadId !== thread.threadId) {
        const was = thread.threadId;
        thread.threadId = launched.threadId;
        await db.transaction(team, async (tx) => {
          await tx`update memory_imports set thread_id = ${thread.threadId} where machine_id = ${thread.machineId} and thread_id = ${was}`;
          await markMemorySession(tx, clock, r, thread.threadId);
        });
      }
    } catch (error) {
      await db.transaction(team, (tx) => tx`delete from memory_imports where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}`);
      throw error;
    }
    let over = false;
    timer = setTimeout(() => {
      over = true;
      wake?.();
    }, limitMs);
    reply = await (async (): Promise<{ ok: string } | { err: string; stop?: Stop }> => {
      for (;;) {
        changed = false;
        const end = await db.transaction(team, async (tx) => {
          const e = await endEvent(tx, thread, started);
          if (e === undefined || e.type === "thread.completed") return e;
          const found = await stopOfEvent(tx, e);
          const over = found && (await refused(tx, clock, found.account, found.stop, e));
          return { stop: over === "over" ? undefined : found?.stop };
        });
        if (end !== undefined && "stop" in end) return { err: "it stopped before it answered", ...(end.stop ? { stop: end.stop } : {}) };
        if (end !== undefined) break;
        // The instance is going away, or the time ran out: no end will be read.
        if (state.stopping) return { err: "it stopped before it answered" };
        if (over) return { err: "it ran past its time" };
        if (!changed) await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
      try {
        const messages = await executors(service).views.messages(team, thread);
        const last = messages.findLast((m) => m.role === "assistant" && m.text.trim() !== "");
        return last ? { ok: last.text } : { err: "it answered nothing" };
      } catch (error) {
        return { err: (error as Error).message };
      }
    })();
  } finally {
    clearTimeout(timer);
    own.delete(onNotice);
    if (own.size === 0 && state.byTeam.get(team) === own) state.byTeam.delete(team);
  }
  // Its work is done either way; a session left running holds what it read in a process.
  await db.transaction(team, async (tx) => {
    await tx`delete from memory_imports where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}`;
    await addJob(tx, STOP, { thread });
  });
  if ("err" in reply) throw new TurnFailed(reply.err, reply.stop);
  return reply.ok;
}

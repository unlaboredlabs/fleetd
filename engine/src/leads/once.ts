// A node's lead call answered once: when the instance holding a box's link stops, as at every deploy, a call in
// flight is cut, and fleetd's box side sends it again with the same id once the link is back, on whichever instance
// holds it then. The node's relay names that id on the frame (`callId`, fleetd's per-call `cli-<pid>-<uuid>`), and
// here the first to take it claims its row in `lead_calls_once`, runs the call and keeps its answer; a repeat gets
// that answer and runs nothing (no second chat message, no second spawn). A repeat that comes
// while the first is under way, on this instance or another, waits for its answer: the answer's commit NOTIFYs the
// team when one waits (`waited`), and every instance's waiters read their rows again (`events`).
//
// - Keyed by team, machine, session (the frame's `threadId`, as the link put it down) and the call's id: another
//   team's, or another session's, same id is another call. Row security keeps each team's rows its own.
// - A call with no `callId`, or one not of the per-call form (an older fleetd's `cli-<pid>`, one per process), runs as
//   it always did: never deduped against another. One marked `resent` with no such id (a relay older than the
//   per-call id forwarded a repeat) is answered as maybe gone through, never run again.
// - A picture of a person's own screen isn't kept: its repeat is told to take another (UNKEPT).
// - Kept KEPT_MS. A box resends only within 60 s of the first send and its guest holds a connection up to 30 s for a
//   link, so a repeat comes at most about 90 s after the first: five minutes is well past that, and matches what the
//   self-hosted hub keeps in memory. A team's expired rows go at its next call, at most once a minute per instance,
//   by the index on their expiry: no scan per call.
// - A repeat waits WAIT_MS at most: the relay that sent it gives up on an answer at 30 s. A first whose instance died
//   mid-call left no answer and may or may not have acted: the repeat is answered so, never run again: at once when that
//   instance is known to be gone, else after the wait, as is one whose first is still running past it. A database blip on the call's row answers it at once, unrun.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Task } from "fleetd/contracts";
import type { LeadCallFrame, LeadResultFrame } from "fleetd/hub/lead_calls/types";
import { isCallId, LEAD_CALL_ONCE } from "fleetd/shared/lead_once";
import { failure, perInstance, type Service, type Tx } from "../area.ts";

/** The hub capability a node's relay needs before it sends a call again. */
export { LEAD_CALL_ONCE };
/** How long a call's answer is kept for its repeats. */
export const KEPT_MS = 5 * 60_000;
/** How long a repeat waits for its first's answer: under the relay's 30 s. */
const WAIT_MS = 25_000;
/** How often an instance deletes a team's expired rows, at most. */
const SWEEP_MS = 60_000;

/** A kept answer: its result or its error, without the link id it went back under. */
type Answer = LeadResultFrame extends infer F ? (F extends { id: string } ? Omit<F, "id"> : never) : never;
type Key = { team: string; machine: string; session: string; call: string };
type Waiter = { key: Key; done: (answer: Answer | undefined) => void };

const callClaim = new AsyncLocalStorage<(tx: Tx, answer: Answer) => Promise<void>>();

export async function keepSpawn(tx: Tx, task: Task): Promise<void> {
  await callClaim.getStore()?.(tx, { result: { op: "task_spawn", task, next: `${task.taskId} exists. Check its current state with agents; don't spawn it again.` } });
}

export async function keepMonitor(tx: Tx, runId: string): Promise<void> {
  await callClaim.getStore()?.(tx, { result: { op: "monitor_wake", runId } });
}

/** The calls this instance's repeats wait on, and when it last swept each team. */
const state = perInstance(() => ({ waiting: new Set<Waiter>(), swept: new Map<string, number>() }));

/** The frame's per-call id, if it carries one: the old `cli-<pid>` and `relay-…` never are. */
export function callIdOf(frame: Record<string, unknown>): string | undefined {
  return isCallId(frame.callId) ? frame.callId : undefined;
}

/** A repeat whose first had no answer within the wait: still running, or its instance stopped mid-call. */
const unanswered = (): Answer => ({
  error: {
    code: "machine_offline",
    message: "this call was sent again, and its first try has no answer yet (it is still running, or its instance stopped mid-call); the call may or may not have gone through",
    fix: "check whether it went through before trying it again",
  },
});

/** A repeat with no per-call id to match its first by. */
const unmatched = (): Answer => ({
  error: {
    code: "machine_offline",
    message: "this call was sent again with no id to match its first try by; the call may or may not have gone through",
    fix: "check whether it went through before trying it again",
  },
});

/** The call's row couldn't be read or written (a database blip): answered at once, never left to the relay's 30 s. */
const unchecked = (resent: boolean): Answer => ({
  error: {
    code: "failed",
    message: resent
      ? "fleetd couldn't check whether this call's first try went through, so it didn't run it again; the call may or may not have gone through"
      : "fleetd couldn't record this call before running it, so it didn't run",
    fix: resent ? "check whether it went through before trying it again" : "try it again in a few seconds",
  },
});

/** Kept in place of a picture of a person's own screen, which is never written to the database: a repeat takes another. */
const UNKEPT: Answer = {
  error: { code: "machine_offline", message: "The connection dropped before this picture reached you, and it isn't kept.", fix: "Take the screenshot again." },
};

/** The first answer to `sent`'s call id, or `run`'s as the first; `run` alone for a call with no per-call id. */
export async function once(service: Service, team: string, machine: string, sent: LeadCallFrame, run: () => Promise<LeadResultFrame>): Promise<LeadResultFrame> {
  const call = callIdOf(sent as unknown as Record<string, unknown>);
  const resent = (sent as { resent?: unknown }).resent === true;
  if (call === undefined) {
    // Sent again through a relay older than the per-call id (it spreads `resent` but names no id): its first may
    // have run, and nothing here says, so it is answered as unknown rather than run as a new call.
    return resent ? ({ ...unmatched(), id: sent.id } as LeadResultFrame) : run();
  }
  const key: Key = { team, machine, session: sent.threadId ?? "", call };
  const now = service.clock.now();
  const claimed = await claim(service, key, now).catch((error: unknown) => {
    console.error(`lead call ${sent.call?.op}: its id wasn't claimed: ${failure(error)}`);
    return undefined;
  });
  if (claimed === undefined) return { ...unchecked(resent), id: sent.id } as LeadResultFrame;
  if (!claimed) {
    const first = await repeat(service, key).catch((error: unknown) => {
      console.error(`lead call ${sent.call?.op}: its first's answer wasn't read: ${failure(error)}`);
      return unchecked(true);
    });
    if (!first && sent.call?.op === "task_spawn") {
      const { recoverSpawn } = await import("./calls.ts");
      const task = await recoverSpawn(service, team, machine, sent).catch(() => undefined);
      if (task) return { id: sent.id, result: { op: "task_spawn", task, next: `Recovered ${task.taskId} after a restart. No new agent started.` } };
    }
    return { ...(first ?? unanswered()), id: sent.id } as LeadResultFrame;
  }
  const keep = async (tx: Tx, answer: Answer) => {
    const [row] = await tx<{ waited: boolean }[]>`
      update lead_calls_once set answer = ${answer}::jsonb
      where machine_id = ${machine} and session_id = ${key.session} and call_id = ${call} and instance_id = ${service.instance.id}
      returning waited`;
    // Its repeat waits, here or on another instance: the team's notice wakes it (src/events.ts).
    if (row?.waited) await tx`select pg_notify('fleetd_events', ${`${team}:0`})`;
  };
  const monitor = sent.call?.op === "monitor_wake" && sent.call.queued === true;
  const done = sent.call?.op === "task_spawn" || monitor ? await callClaim.run(keep, run) : await run();
  const { id: _, ...said } = done;
  const answer = sent.call?.op === "personal_computer" && "result" in said && "jpegB64" in said.result ? UNKEPT : said;
  await service.db
    .transaction(team, async tx => {
      if (monitor && "error" in answer) {
        await tx`delete from lead_calls_once where machine_id = ${machine} and session_id = ${key.session} and call_id = ${call}
          and instance_id = ${service.instance.id} and answer is null`;
      } else await keep(tx, answer);
    })
    .catch((error: unknown) => console.error(`lead call ${sent.call?.op}: its answer wasn't kept for a repeat: ${failure(error)}`));
  return done;
}

/** Claims `key` for this instance: true when this call runs it, false when another already did or does. */
function claim(service: Service, key: Key, now: number): Promise<boolean> {
  const { team, machine, call } = key;
  return service.db.transaction(team, async (tx) => {
    const swept = state(service).swept;
    if (now - (swept.get(team) ?? -Infinity) >= SWEEP_MS) {
      swept.set(team, now);
      await tx`delete from lead_calls_once where expires_ms <= ${now}`;
    }
    // An expired row is no one's: taken again as new.
    const rows = await tx`
      insert into lead_calls_once (machine_id, session_id, call_id, instance_id, expires_ms)
      values (${machine}, ${key.session}, ${call}, ${service.instance.id}, ${now + KEPT_MS})
      on conflict (team_id, machine_id, session_id, call_id) do update set instance_id = excluded.instance_id, expires_ms = excluded.expires_ms, answer = null, waited = false
        where lead_calls_once.expires_ms <= ${now}
      returning 1`;
    return rows.length > 0;
  });
}

/** The first's answer, read now, and whether the instance that ran it is gone; marks the row waited on when `mark`. */
async function read(service: Service, key: Key, mark: boolean): Promise<{ answer?: Answer; gone: boolean }> {
  const [row] = await service.db.transaction(key.team, (tx) => {
    const gone = tx`not exists (select 1 from instances i where i.instance_id::text = lead_calls_once.instance_id) as gone`;
    return mark
      ? tx<{ answer: Answer | null; gone: boolean }[]>`
          update lead_calls_once set waited = true where machine_id = ${key.machine} and session_id = ${key.session} and call_id = ${key.call} returning answer, ${gone}`
      : tx<{ answer: Answer | null; gone: boolean }[]>`
          select answer, ${gone} from lead_calls_once where machine_id = ${key.machine} and session_id = ${key.session} and call_id = ${key.call}`;
  });
  return { ...(row?.answer ? { answer: row.answer } : {}), gone: row?.gone ?? false };
}

/** A repeat: the first's answer once it is kept, or none within the wait, nor from an instance that is gone. */
async function repeat(service: Service, key: Key): Promise<Answer | undefined> {
  const { waiting } = state(service);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiter: Waiter = { key, done: () => {} };
  const woken = new Promise<Answer | undefined>((resolve) => {
    waiter.done = resolve;
    timer = setTimeout(() => resolve(undefined), WAIT_MS);
  });
  // Waiting before the row says so: an answer kept between the two is read below, one kept after is noticed.
  waiting.add(waiter);
  try {
    const now = await read(service, key, true);
    if (now.answer !== undefined || now.gone) return now.answer;
    return (await woken) ?? (await read(service, key, false)).answer;
  } finally {
    clearTimeout(timer);
    waiting.delete(waiter);
  }
}

/** A team's notice (or any team's, after a fresh LISTEN or the slow re-read): its repeats read their answers again. */
export function wakeRepeats(service: Service, team: string | undefined): void {
  for (const waiter of state(service).waiting) {
    if (team !== undefined && waiter.key.team !== team) continue;
    void read(service, waiter.key, false).then(
      ({ answer }) => answer !== undefined && waiter.done(answer),
      (error: unknown) => console.warn(`lead call: a repeat's answer wasn't read: ${failure(error)}`),
    );
  }
}

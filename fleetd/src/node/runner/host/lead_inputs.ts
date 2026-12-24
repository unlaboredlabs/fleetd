import { joinsTurn, personGroup } from "../../../shared/lead_groups.ts";
import type { RunnerEvent, SessionCommand } from "./events.ts";
import type { Driver } from "./session.ts";

type Send = Extract<SessionCommand, { Send: unknown }>["Send"];
type Output = ReturnType<Driver["send"]>;

export const MAX_PASSES = 3;
export const isCompact = (text: string) => text === "/compact";

function withdrawn(runId: string, byStop: boolean): RunnerEvent[] {
  return [
    { Withdrawn: { run_id: runId, cancelled: true, by_stop: byStop } },
    { RunEnded: { run_id: runId, outcome: "Interrupted", usage: null } },
  ];
}

/** Whether a waiting send is only background work, which a person's message goes ahead of. */
const isRoutine = (send: { text: string; leadGroup?: string }) => !personGroup(send.leadGroup) && !isCompact(send.text);

/** The context of a driver that can be summarized while nobody waits (./mapper.ts `compactQuietly`). */
export type QuietCompaction = {
  /** Starts one if it is due; between turns only. */
  start(): unknown;
  running(): boolean;
  /** Stops the one running, for a message that must not wait for it; undefined when it is stopping already. */
  cut(): unknown;
};

/**
 * Gives a lead's inputs to its driver a turn at a time. A person's message goes into the running turn when that is
 * theirs or background work they may join (../../../shared/lead_groups.ts), so the turn answers it at its next step;
 * anything else waits for the turn to end, a person's message ahead of background work.
 */
export function separateLeadInputs(driver: Driver, interruptCold?: (runId: string) => unknown, quiet?: QuietCompaction): Driver {
  const waiting: Send[] = [];
  const submitted = new Map<string, string | undefined>();
  let passes = 0;
  let stopping = false;

  function submit({ run_id, text, mode, leadGroup }: Send) {
    submitted.set(run_id, leadGroup);
    return driver.send(run_id, text, mode);
  }

  /** Whether the turn under way takes this send. A person's plain one waits rather than join background work. */
  const joins = ({ leadGroup, mode }: Send) => {
    const turn = submitted.size ? [...submitted.values()] : [undefined];
    return joinsTurn(leadGroup, turn) && (mode === "boundary" || !personGroup(leadGroup) || turn.every(personGroup));
  };

  /** The next waiting send to give the driver: a turn's first, or a person's message the turn under way can take. */
  function next(out: Output): Send | undefined {
    if (stopping || !waiting.length || quiet?.running()) return;
    const direct = waiting.findIndex(send => send.mode === "now" || !isRoutine(send));
    if (!out.close && driver.hasOpenRun()) {
      const send = waiting[direct];
      return send && personGroup(send.leadGroup) && send.mode !== "now" && joins(send) ? waiting.splice(direct, 1)[0] : undefined;
    }
    const index = passes < MAX_PASSES ? Math.max(0, direct) : 0;
    passes = index ? passes + 1 : 0;
    return waiting.splice(index, 1)[0];
  }

  function advance(out: Output | undefined) {
    if (!out) return;
    let answered = false;
    for (const event of out.events) {
      if ("RunEnded" in event) {
        submitted.delete(event.RunEnded.run_id);
        answered = typeof event.RunEnded.outcome === "object" && "Completed" in event.RunEnded.outcome;
      }
      if ("RunStarted" in event && !submitted.has(event.RunStarted.run_id)) submitted.set(event.RunStarted.run_id, undefined);
    }
    for (let send = next(out); send; send = next(out)) {
      const sent = submit(send);
      out.events.push(...sent.events);
      out.replies.push(...sent.replies);
      if (sent.close) out.close = true;
    }
    if (!driver.hasOpenRun()) {
      submitted.clear();
      const compact = answered && !stopping && !out.close && !waiting.length && quiet?.start();
      if (compact) out.replies.push(compact);
    }
    return out;
  }

  const queue = (send: Send, reply?: unknown): Output => {
    if (send.mode === "now") waiting.unshift(send);
    else waiting.push(send);
    return { events: [{ Queued: { run_id: send.run_id } }], replies: reply ? [reply] : [] };
  };

  return {
    ...driver,
    send(runId, text, mode, _images, leadGroup) {
      const send = { run_id: runId, text, mode, leadGroup };
      if (quiet?.running()) return queue(send, (mode === "now" || !isRoutine(send)) && quiet.cut());
      const interrupt = mode === "now" && interruptCold?.(runId);
      if (interrupt) return queue(send, interrupt);
      const ahead = personGroup(leadGroup) ? waiting.some(send => !isRoutine(send)) : waiting.length > 0;
      if (mode !== "now" && driver.hasOpenRun() && (!joins(send) || ahead)) return queue(send);
      return advance(submit(send))!;
    },
    line: (raw, now) => advance(driver.line(raw, now)),
    quiet: now => advance(driver.quiet?.(now)),
    withdraw(runId) {
      const index = waiting.findIndex(send => send.run_id === runId);
      if (index < 0) return advance(driver.withdraw(runId));
      waiting.splice(index, 1);
      return { events: withdrawn(runId, false), replies: [] };
    },
    stop() {
      const held = waiting.splice(0);
      const out = advance(driver.stop())!;
      out.events.push(...held.flatMap(send => withdrawn(send.run_id, true)));
      return out;
    },
    stopping() {
      stopping = true;
      driver.stopping();
    },
  };
}

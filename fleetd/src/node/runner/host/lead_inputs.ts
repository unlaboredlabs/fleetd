import type { RunnerEvent, SessionCommand } from "./events.ts";
import type { Driver } from "./session.ts";

type Send = Extract<SessionCommand, { Send: unknown }>["Send"];
type Output = ReturnType<Driver["send"]>;

export const MAX_PASSES = 3;
export const instructionChange = (text: string) => text === "/compact" || /^## Custom instructions from the human \(replace all earlier custom instructions/m.test(text);

function withdrawn(runId: string, byStop: boolean): RunnerEvent[] {
  return [
    { Withdrawn: { run_id: runId, cancelled: true, by_stop: byStop } },
    { RunEnded: { run_id: runId, outcome: "Interrupted", usage: null } },
  ];
}

export function separateLeadInputs(driver: Driver, interruptCold?: (runId: string) => unknown): Driver {
  const waiting: Send[] = [];
  const submitted = new Map<string, string | undefined>();
  let passes = 0;
  let stopping = false;

  function submit({ run_id, text, mode, leadGroup }: Send) {
    submitted.set(run_id, leadGroup);
    return driver.send(run_id, text, mode);
  }

  function advance(out: Output | undefined) {
    if (!out) return;
    for (const event of out.events) {
      if ("RunEnded" in event) submitted.delete(event.RunEnded.run_id);
      if ("RunStarted" in event && !submitted.has(event.RunStarted.run_id)) submitted.set(event.RunStarted.run_id, undefined);
    }
    while (!stopping && (out.close || !driver.hasOpenRun()) && waiting.length) {
      const first = passes < MAX_PASSES ? waiting.findIndex(send => send.mode === "now" || send.leadGroup || instructionChange(send.text)) : -1;
      const index = Math.max(0, first);
      passes = index ? passes + 1 : 0;
      const next = submit(waiting.splice(index, 1)[0]!);
      out.events.push(...next.events);
      out.replies.push(...next.replies);
      if (next.close) out.close = true;
    }
    if (!driver.hasOpenRun()) submitted.clear();
    return out;
  }

  return {
    ...driver,
    send(runId, text, mode, _images, leadGroup) {
      const send = { run_id: runId, text, mode, leadGroup };
      const interrupt = mode === "now" && interruptCold?.(runId);
      if (interrupt) {
        waiting.unshift(send);
        return { events: [{ Queued: { run_id: runId } }], replies: [interrupt] };
      }
      const compatible = submitted.size ? [...submitted.values()].every(active => active === leadGroup) : !leadGroup;
      const bypass = leadGroup && passes < MAX_PASSES && waiting.every(send => !send.leadGroup && !instructionChange(send.text));
      if (mode !== "now" && driver.hasOpenRun() && (!compatible || (waiting.length && !bypass))) {
        waiting.push(send);
        return { events: [{ Queued: { run_id: runId } }], replies: [] };
      }
      if (waiting.length && mode !== "now") passes++;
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

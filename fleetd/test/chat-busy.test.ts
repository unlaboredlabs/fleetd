// A queued wake keeps the machine summary running across turn ends. Only the follow sees each individual end.
import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { run } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { applyMachineEvent, newShellState, transitionEvent } from "../src/hub/executor/shell_mapper.ts";
import { leads } from "../src/hub/leads/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { settle } from "../src/node/sessions/state.ts";
import type { RunInfo, SessionSummary, ThreadEvent } from "../src/shared/sessions.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

test("a busy lead posts each completed answer without waiting for the wake queue to drain", async () => {
  const { hub, clock, home, done } = testHub();
  const { machineId, projectId } = PROJECT;
  const threadId = "lead-1";
  const at = () => new Date(clock.ms).toISOString();
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId, startedAt: at(), sessionGeneration: 1 });
  const c = chat(hub);
  await c.readHistory(PROJECT, () => []);
  const lines = (h = hub) => chat(h).page(PROJECT, undefined, undefined, 50).messages.map((m) => m.text);
  const ex = executors(hub);
  const summary: SessionSummary = {
    sessionId: threadId, projectId, title: "Busy", model: "gpt-6-luna", effort: "high", runtimeMode: "full-access", status: "running", createdAt: at(), updatedAt: at(),
  };
  const runs: RunInfo[] = [{ id: "first", status: "running", ordinal: 1 }, { id: "next", status: "queued", ordinal: 2 }, { id: "wake", status: "queued", ordinal: 3 }];
  const shell = newShellState();
  let seq = 0;
  const machine = () => {
    settle(summary, runs, at());
    const applied = applyMachineEvent(shell, ++seq, { type: "session_updated", ...summary }, { machineId, now: at(), stored: new Map(), baseline: false });
    const tracked = shell.threads.get(threadId)!;
    store(hub).threadUpsert({ thread: tracked.summary as never });
    for (const tr of applied.transitions) events(hub).append(transitionEvent(tr, tracked, machineId));
  };
  machine();
  ex.isConnected = () => true;
  ex.call = async () => ({ kind: "snapshot", summary, messages: [], items: [], runs: structuredClone(runs), truncated: false });
  const frame = (event: ThreadEvent) => ex.handleFrame(machineId, { t: "thread_event", sessionId: threadId, at: at(), event });
  const text = (runId: string, id: string, text: string) => frame({ type: "message", role: "assistant", runId, id, text, createdAt: at() });
  const turn = (index: number, status: RunInfo["status"]) => {
    const r = runs[index]!;
    r.status = status;
    frame({ type: "run", ...r });
    machine();
  };
  const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    void run(hub);
    await ex.views.view({ machineId, threadId });
    await drain(); // Finish startup before any replies exist.
    c.add(PROJECT, { author: "human", text: "Status?", delivery: "turn" });
    c.add(PROJECT, { author: "human", text: "And the tests?", delivery: "steer" });
    clock.ms += 1000;
    text("first", "first:m9", "Checking.");
    text("first", "first:m10", "Ready for review.");
    turn(0, "completed");
    turn(1, "running");
    text("next", "next:m11", "Reading the results.");
    await drain();
    expect(lines()).toEqual(["Status?", "And the tests?", "Ready for review."]);
    clock.ms += 1000;
    text("next", "next:m12", "They passed.");
    turn(1, "completed");
    turn(1, "completed");
    turn(2, "running");
    await drain();
    expect(events(hub).page(0).events.some((e) => e.type === "thread.completed")).toBe(false);
    const expected = ["Status?", "And the tests?", "Ready for review.", "They passed."];
    expect(lines()).toEqual(expected);
    // A relink replays a completed reply, a cancelled turn, and an end the live follow missed.
    clock.ms += 1000;
    const recovered = { id: "recovered", ordinal: 4, status: "completed" as const };
    const cancelled = { id: "cancelled", ordinal: 5, status: "interrupted" as const };
    frame({ type: "snapshot", summary, items: [], since: at(), truncated: false, runs: [...runs, recovered, cancelled], messages: [
      { id: "next:m12", role: "assistant", runId: "next", text: "They passed.", createdAt: at() },
      { id: "recovered:m1", role: "assistant", runId: recovered.id, text: "Also deployed.", createdAt: at() },
      { id: "cancelled:m1", role: "assistant", runId: cancelled.id, text: "Looking.", createdAt: at() },
    ] });
    await drain();
    expected.push("Also deployed.");
    expect(lines()).toEqual(expected);
    text("wake", "wake:m13", "(quiet)");
    turn(2, "completed");
    await drain();
    const reopened = new Hub({ home, listen: { host: "127.0.0.1", port: 0 } }, HubDb.open(home), clock);
    try {
      expect(lines(reopened)).toEqual(expected);
    } finally {
      reopened.shutdown.abort();
      reopened.db.close();
    }
  } finally {
    done();
  }
});

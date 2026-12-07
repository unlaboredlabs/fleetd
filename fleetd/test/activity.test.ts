// Ports crates/fleetd/src/hub/executor/activity.rs's tests.
import { expect, test } from "bun:test";
import { ActivityTracker } from "../src/hub/executor/activity.ts";
import type { ThreadEvent } from "../src/shared/sessions.ts";

const T0 = 1_760_000_000_000;
const run = (status: string): ThreadEvent =>
  ({
    type: "run",
    id: "r1",
    status,
    ordinal: 1,
    ...(status === "completed"
      ? { usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 0 } }
      : {}),
  }) as ThreadEvent;
const delta = (text: string): ThreadEvent => ({ type: "delta", messageId: "m1", runId: "r1", append: text });
const message = (id: string, text: string): ThreadEvent =>
  ({ type: "message", id, runId: "r1", role: "assistant", text, createdAt: "2026-10-18T10:00:00.000Z" }) as ThreadEvent;

test("keeps the run's complete messages whatever deltas went missing", () => {
  const t = new ActivityTracker();
  t.apply(message("m0", "before any run"), T0);
  t.apply(run("running"), T0);
  t.apply(delta("Reading the proposal and the"), T0 + 10);
  t.apply(message("m1", "Reading the proposal and the current app code."), T0 + 20);
  expect(t.text()?.total).toBe(28);
  expect(t.done()).toEqual([{ messageId: "m1", text: "Reading the proposal and the current app code." }]);
  for (let n = 0; n < 10; n++) t.apply(message(`n${n}`, "more"), T0 + 30);
  expect(t.done()).toHaveLength(8);
  expect(t.done().at(-1)?.messageId).toBe("n9");
  t.apply(run("completed"), T0 + 40);
  expect(t.done()).toEqual([]);
  const said = (id: string, runId: string) => ({ id, runId, role: "assistant", text: id, createdAt: "2026-10-18T10:00:00.000Z" });
  t.apply(
    {
      type: "snapshot",
      summary: { sessionId: "s1", projectId: "p1", title: "t", status: "running", activeRunId: "r2" },
      messages: [said("old", "r1"), said("new", "r2")],
      items: [],
      runs: [
        { id: "r1", status: "completed", ordinal: 1 },
        { id: "r2", status: "running", ordinal: 2 },
      ],
      truncated: false,
    } as unknown as ThreadEvent,
    T0 + 50,
  );
  expect(t.done().map((d) => d.messageId)).toEqual(["new"]);
});

// W836: a start item left running by a run that ended (a stop mid-start, its run switched) came back on the next
// snapshot, over the lead's real work, with that old start's time: "Still waking up 42m 37s" on a fresh message.
test("a start item of a run that ended never comes back over the current turn", () => {
  const old = "2026-10-18T10:00:00.000Z";
  const stale = { id: "start-r1", runId: "r1", status: "running", title: "", startedAt: old, updatedAt: old, kind: { type: "starting", text: "Starting its computer", step: "box", startedAt: old } };
  const snapshot = (runs: unknown[], items: unknown[]) =>
    ({ type: "snapshot", summary: { sessionId: "s1", projectId: "p1", title: "t", status: "running", activeRunId: "r2" }, messages: [], items, runs, truncated: false }) as unknown as ThreadEvent;
  const t = new ActivityTracker();
  t.apply(snapshot([{ id: "r1", status: "interrupted", ordinal: 1 }, { id: "r2", status: "running", ordinal: 2 }], [stale]), T0);
  expect(t.now(T0 + 10)?.activity).toEqual({ kind: "thinking" });
  // One whose run isn't in the snapshot at all is as old.
  t.apply(snapshot([{ id: "r2", status: "running", ordinal: 2 }], [stale]), T0 + 20);
  expect(t.now(T0 + 30)?.activity).toEqual({ kind: "thinking" });
  // The current run's own start is still what it does.
  t.apply(snapshot([{ id: "r2", status: "running", ordinal: 2 }], [{ ...stale, id: "start-r2", runId: "r2" }]), T0 + 40);
  expect(t.now(T0 + 50)?.activity).toMatchObject({ kind: "starting", step: "box" });
});


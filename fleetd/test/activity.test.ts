// Ports crates/fleetd/src/hub/executor/activity.rs's tests.
import { expect, test } from "bun:test";
import { ActivityTracker } from "../src/hub/executor/activity.ts";
import type { ThreadEvent } from "../src/shared/sessions.ts";

const T0 = 1_760_000_000_000;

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

test("a start's measured usual time goes along to the apps, and none is made up", () => {
  const at = new Date(T0).toISOString();
  const started = (usual: object) => {
    const item = { id: "start-r1", runId: "r1", status: "running", title: "", startedAt: at, updatedAt: at, kind: { type: "starting", text: "Starting its computer", step: "box", startedAt: at, ...usual } };
    const t = new ActivityTracker();
    t.apply({ type: "snapshot", summary: { sessionId: "s1", projectId: "p1", title: "t", status: "running", activeRunId: "r1" }, messages: [], items: [item], runs: [{ id: "r1", status: "running", ordinal: 1 }], truncated: false } as unknown as ThreadEvent, T0);
    return t.now(T0 + 10)?.activity;
  };
  expect(started({ usualMs: 42_000 })).toMatchObject({ usualMs: 42_000 });
  expect(started({})).not.toHaveProperty("usualMs");
});


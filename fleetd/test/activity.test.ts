// Ports crates/fleetd/src/hub/executor/activity.rs's tests.
import { expect, test } from "bun:test";
import { activityOf, ActivityTracker, TEXT_TAIL_CHARS, WRITING_FOR_MS } from "../src/hub/executor/activity.ts";
import { isoMs } from "../src/hub/auth/index.ts";
import { SPARK_BUCKETS } from "../src/shared/contracts.ts";
import type { ItemKind, ThreadEvent } from "../src/shared/sessions.ts";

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
const item = (id: string, status: string, kind: unknown): ThreadEvent =>
  ({ type: "item", id, runId: "r1", status, title: "", startedAt: "2026-10-18T10:00:00.000Z", updatedAt: "2026-10-18T10:00:00.000Z", kind }) as ThreadEvent;
const delta = (text: string): ThreadEvent => ({ type: "delta", messageId: "m1", runId: "r1", append: text });
const message = (id: string, text: string): ThreadEvent =>
  ({ type: "message", id, runId: "r1", role: "assistant", text, createdAt: "2026-10-18T10:00:00.000Z" }) as ThreadEvent;
const usage = (out: number, input = 40): ThreadEvent => ({
  type: "usage",
  runId: "r1",
  usage: { inputTokens: input, outputTokens: out, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
});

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

test("a tool reads by its class, never its name", () => {
  const tool = (toolName: string, input: unknown, cls?: unknown) =>
    activityOf({ type: "tool", toolName, input, ...(cls ? { class: cls } : {}) } as ItemKind, "/w/p");
  expect(tool("open_file", {}, { type: "read", path: "/w/p/src/a.rs" })).toEqual({ kind: "read", path: "src/a.rs" });
  expect(tool("find", {}, { type: "search", pattern: "fn main" })).toEqual({ kind: "read", pattern: "fn main" });
  expect(tool("browse", {}, { type: "web", url: "https://docs.rs/x?y" })).toEqual({ kind: "web", detail: "docs.rs" });
  expect(tool("todo", {}, { type: "plan" })).toEqual({ kind: "planning" });
  expect(tool("mcp__fleetd__report", { description: "done" }, { type: "mcp", server: "fleetd", tool: "report" })).toEqual({
    kind: "tool",
    name: "report",
    detail: "done",
    server: "fleetd",
  });
  expect(tool("Read", { file_path: "/w/p/a" })).toEqual({ kind: "tool", name: "Read", detail: "/w/p/a" });
});

test("says what the thread is doing now", () => {
  const t = new ActivityTracker();
  t.setRoot("/w/fleetd/.fleetd/worktrees/T31/");
  expect(t.now(T0)).toBeUndefined();
  t.apply(run("running"), T0);
  expect(t.now(T0 + 10)?.activity).toEqual({ kind: "thinking" });
  t.apply(item("i1", "running", { type: "command", command: "cd /w && cargo test -p fleetd\nmore" }), T0 + 100);
  expect(t.now(T0 + 200)?.activity).toEqual({ kind: "command", text: "cargo test -p fleetd" });
  t.apply(item("i2", "running", { type: "file_change", toolName: "Edit", path: "/w/fleetd/.fleetd/worktrees/T31/src/lib.rs" }), T0 + 300);
  expect(t.now(T0 + 400)?.activity).toEqual({ kind: "edit", path: "src/lib.rs" });
  t.apply(item("i2", "completed", { type: "file_change", toolName: "Edit", path: "x" }), T0 + 500);
  t.apply(item("i1", "completed", { type: "command", command: "cargo test" }), T0 + 600);
  t.apply(delta("Done."), T0 + 700);
  const writing = t.now(T0 + 1000);
  expect(writing?.activity).toEqual({ kind: "writing", words: 1 });
  expect(writing?.since).toBe(isoMs(T0 + 700));
  expect(t.now(T0 + 700 + WRITING_FOR_MS + 1)?.activity).toEqual({ kind: "thinking" });
  // Its words counted as they stream, a word split across deltas once (decision J).
  t.apply(delta(" All tes"), T0 + 4000);
  t.apply(delta("ts pass,\nand the  build"), T0 + 4100);
  expect(t.now(T0 + 4200)?.activity).toEqual({ kind: "writing", words: 7 });
  t.apply(run("completed"), T0 + 5000);
  expect(t.now(T0 + 5001)).toBeUndefined();
  expect(t.tokens()).toEqual({ input: 100, output: 20, cacheRead: 5, live: false });
});

test("of two calls opened in the same millisecond, the later is what the thread does", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  t.apply(item("i1", "running", { type: "command", command: "bun test" }), T0 + 100);
  t.apply(item("i2", "running", { type: "command", command: "bun run build" }), T0 + 100);
  expect(t.now(T0 + 200)).toEqual({ activity: { kind: "command", text: "bun run build" }, since: isoMs(T0 + 100) });
  // A later event of the older call doesn't make it the newer one.
  t.apply(item("i1", "running", { type: "command", command: "bun test" }), T0 + 300);
  expect(t.now(T0 + 400)?.activity).toEqual({ kind: "command", text: "bun run build" });
  t.apply(item("i2", "completed", { type: "command", command: "bun run build" }), T0 + 500);
  expect(t.now(T0 + 600)?.activity).toEqual({ kind: "command", text: "bun test" });
});

test("a hosted start's progress line is what the thread does until it ends, over the setup commands it runs", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  t.apply(item("starting-r1", "running", { type: "starting", text: "Starting its computer at boat.dev (first time: a few minutes)" }), T0 + 10);
  expect(t.now(T0 + 20)?.activity).toEqual({ kind: "starting", text: "Starting its computer at boat.dev (first time: a few minutes)" });
  t.apply(item("starting-r1", "running", { type: "starting", text: "Running setup" }), T0 + 30);
  t.apply(item("setup-r1-0", "running", { type: "command", command: "bun install" }), T0 + 40);
  expect(t.now(T0 + 50)?.activity).toEqual({ kind: "starting", text: "Running setup" });
  t.apply(item("setup-r1-0", "completed", { type: "command", command: "bun install" }), T0 + 60);
  t.apply(item("starting-r1", "completed", { type: "starting", text: "Running setup" }), T0 + 70);
  expect(t.now(T0 + 80)?.activity).toEqual({ kind: "thinking" });
});

test("a hosted start's step, when it began and a failed try's reason and retry reach the apps", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  const startedAt = "2026-10-18T10:00:00.000Z";
  t.apply(item("start-r1", "running", { type: "starting", text: "Starting its computer at boat.dev", step: "box", startedAt }), T0 + 10);
  expect(t.now(T0 + 20)?.activity).toEqual({ kind: "starting", text: "Starting its computer at boat.dev", step: "box", startedAt });
  // When fleetd's computers start again after their account's limit, too (W791).
  const failed = { reason: "No computer was free", retryAt: "2026-10-18T10:00:19.000Z", freeAt: "2026-10-19T11:18:00.000Z" };
  t.apply(item("start-r1", "running", { type: "starting", text: "Starting its computer at boat.dev: no free computers. Trying again in 10 s, by itself.", step: "box", startedAt, failed }), T0 + 30);
  expect(t.now(T0 + 40)?.activity).toMatchObject({ kind: "starting", step: "box", startedAt, failed });
  // A billing hold: the reason alone, with no retry of its own.
  t.apply(item("start-r1", "running", { type: "starting", text: "Held", step: "box", startedAt, failed: { reason: "Your team is out of credits." } }), T0 + 50);
  expect(t.now(T0 + 60)?.activity).toMatchObject({ failed: { reason: "Your team is out of credits." } });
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

test("a run that ends closes its own start item, whichever run was the newest", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  t.apply(item("start-r1", "running", { type: "starting", text: "Starting its computer", step: "box" }), T0 + 10);
  t.apply({ type: "run", id: "r2", status: "queued", ordinal: 2 } as ThreadEvent, T0 + 20);
  t.apply(run("interrupted"), T0 + 30);
  expect(t.now(T0 + 40)?.activity).toEqual({ kind: "thinking" });
});

test("live usage counts until the run reports its own", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  expect(t.tokens()).toBeUndefined();
  t.apply(usage(3), T0 + 1);
  expect(t.tokens()).toMatchObject({ input: 40, live: true });
  t.apply(run("completed"), T0 + 2);
  expect(t.tokens()).toMatchObject({ input: 100, live: false });
});

test("the sparkline counts real work per two-second bucket", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  const start = T0 - (T0 % 2000);
  t.apply(item("a", "running", { type: "command", command: "ls" }), start + 10);
  t.apply(item("b", "running", { type: "command", command: "ls" }), start + 20);
  t.apply(delta("x".repeat(64)), start + 2_100);
  const spark = t.spark(start + 4_000);
  expect(spark.samples).toHaveLength(SPARK_BUCKETS);
  expect(spark.samples.slice(-2)).toEqual([32, 2]);
  expect(spark.samples.slice(0, -2).every((v) => v === 0)).toBe(true);
  expect(spark.endAt).toBe(isoMs(start + 4_000));
  expect(t.spark(start + 70_000).samples.every((v) => v === 0)).toBe(true);
});

test("output that did not stream as text counts once per report", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  const start = T0 - (T0 % 2000);
  t.apply(usage(5_000), start + 10);
  t.apply(usage(5_800), start + 2_010);
  t.apply(delta("y".repeat(400)), start + 4_010);
  t.apply(usage(5_960), start + 4_500);
  const s = t.spark(start + 6_000).samples;
  expect(s[SPARK_BUCKETS - 3]).toBe(0);
  expect(s[SPARK_BUCKETS - 2]).toBe(100);
  expect(s[SPARK_BUCKETS - 1]).toBe(12 + 7);
});

test("streamed text keeps a bounded tail and counts everything", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  t.apply(delta("a".repeat(1500)), T0);
  t.apply(delta("b".repeat(1500)), T0 + 100);
  const text = t.text();
  expect(text?.total).toBe(3000);
  expect(text?.tail.length).toBe(TEXT_TAIL_CHARS);
  expect(text?.since(2990)).toBe("b".repeat(10));
  expect(text?.since(0).length).toBe(TEXT_TAIL_CHARS);
});

test("a tracker idle past its time with no run going is dropped, whoever ends its follow", () => {
  let now = T0;
  const { activity: activityArea, TRACKER_IDLE_MS } = require("../src/hub/executor/activity.ts");
  const hub = { clock: { now: () => now }, area: (_: string, make: (h: unknown) => unknown) => (cached ??= make(hub)) } as never;
  let cached: unknown;
  const a = activityArea(hub);
  const frame = (sessionId: string, event: ThreadEvent) => ({ sessionId, at: isoMs(now), event });
  a.onThreadEvent("devbox", frame("done", run("completed")));
  a.onThreadEvent("devbox", frame("busy", run("running")));
  now += TRACKER_IDLE_MS + 61_000;
  a.onThreadEvent("devbox", frame("fresh", run("running")));
  expect(a.size()).toBe(2);
});

// W791: Claude overloaded mid-turn retries for minutes; each retry used to restart the wait, so no app could tell a long
// one from a blip and the person saw typing dots alone.
test("a run of retries counts from the first, and ends with the work that follows", () => {
  const t = new ActivityTracker();
  t.apply(run("running"), T0);
  const retry = (n: number) => item(`retry-${n}`, "completed", { type: "api_retry", attempt: n, maxRetries: 10, errorStatus: 529, error: "Overloaded" });
  t.apply(retry(1), T0 + 1_000);
  t.apply(retry(2), T0 + 3_000);
  t.apply(retry(3), T0 + 25_000);
  expect(t.now(T0 + 26_000)).toEqual({ activity: { kind: "retrying", attempt: 3, of: 10, reason: "overloaded" }, since: isoMs(T0 + 1_000) });
  // Claude answers: the next retry is a new wait.
  t.apply(delta("Here"), T0 + 30_000);
  t.apply(retry(1), T0 + 40_000);
  expect(t.now(T0 + 41_000)?.since).toBe(isoMs(T0 + 40_000));
});

// B1 of the Nov 26 sweep: the node's own retry says when it goes, so the chat can too.
test("a node retry's activity carries when it goes", () => {
  const failure = { class: "overloaded" as const, message: "API Error: Repeated 529 Overloaded errors", retries: 0 };
  const kind: ItemKind = { type: "node_retry", attempt: 2, of: 30, delayMs: 30_000, retryAt: isoMs(T0 + 30_000), reason: failure };
  expect(activityOf(kind, undefined)).toEqual({ kind: "retrying", attempt: 2, of: 30, reason: "overloaded", retryAt: isoMs(T0 + 30_000) });
  // An older node's says nothing of it.
  expect(activityOf({ type: "node_retry", attempt: 1, of: 3, delayMs: 60_000, reason: failure }, undefined)).toEqual({ kind: "retrying", attempt: 1, of: 3, reason: "overloaded" });
});

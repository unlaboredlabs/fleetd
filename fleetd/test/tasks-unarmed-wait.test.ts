// A turn that ends saying the agent waits on a job (a benchmark, its tests) while nothing is armed to wake it is
// continued at once, told so, up to twice in a row; one that has a wait armed, or a command of its own running in the
// background, ends as before.
import { expect, test } from "bun:test";
import { newView, openTool } from "../src/hub/executor/thread_view.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { thresholdMs } from "../src/hub/watchdog/rules.ts";
import { UNARMED_WAIT_DONE_NOTE, UNARMED_WAIT_MESSAGE } from "../src/hub/tasks/waiting.ts";
import type { ThreadItem } from "../src/shared/sessions.ts";
import { tasksKit, until } from "./tasks-kit.ts";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const command = (id: string, status: ThreadItem["status"], startedAt: string, extra: { background?: boolean; timeoutMs?: number } = {}): ThreadItem =>
  ({ id, runId: "r1", status, title: "bench", startedAt, updatedAt: startedAt, kind: { type: "command", command: "bun bench.ts", ...extra } }) as ThreadItem;
const viewOf = (...items: ThreadItem[]) => {
  const view = newView();
  for (const item of items) view.items.set(item.id, item);
  return view;
};

test("the watchdog waits a background command's time for a turn agy holds open on one, not a tool's", () => {
  const STALL = 10 * 60_000;
  // A command with no stated time: 20 minutes, then it is a stall.
  expect(thresholdMs(STALL, openTool(viewOf(command("a", "running", at(1))), "r1"))).toBe(20 * 60_000);
  // The same command once agy moved it to the background: the 30 minutes a background command is waited on, then 10.
  expect(thresholdMs(STALL, openTool(viewOf(command("a", "running", at(1), { background: true })), "r1"))).toBe(40 * 60_000);
  // A longer stated time still counts.
  expect(thresholdMs(STALL, openTool(viewOf(command("a", "running", at(1), { background: true, timeoutMs: 50 * 60_000 })), "r1"))).toBe(60 * 60_000);
});

test("a task whose turn ends saying it waits with nothing armed is continued at once, twice, then ends done with a note", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Speed up the desktop start");

  k.threadRow("s1", "completed", "Started the benchmark with nohup. Waiting for the full desktop Settings baseline benchmark.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 3 });
  await until(() => k.ports.sends.length === 1);
  expect(k.t.get("T1")?.state).toBe("running");
  expect(k.ports.sends[0]?.message).toBe(UNARMED_WAIT_MESSAGE);

  const r2 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends[0]!.id);
  k.thread("thread.started", "s1", { runId: r2 });
  k.threadRow("s1", "completed", "Still waiting for the benchmark to finish.");
  k.thread("thread.completed", "s1", { runId: r2, endCause: "completed", toolCalls: 1 });
  await until(() => k.ports.sends.length === 2);

  const r3 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends[1]!.id);
  k.thread("thread.started", "s1", { runId: r3 });
  k.threadRow("s1", "completed", "Waiting for the benchmark.");
  k.thread("thread.completed", "s1", { runId: r3, endCause: "completed", toolCalls: 1 });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.t.get("T1")?.result?.tail).toContain(UNARMED_WAIT_DONE_NOTE);
  expect(k.ports.sends.length).toBe(2);
  k.hub.shutdown.abort();
});

test("a task that waits on a command of its own in the background, or an armed wait, or that is done, ends its turn as before", async () => {
  {
    const k = tasksKit();
    void k.t.run();
    await k.spawn("Fix the upload modal");
    k.threadRow("s1", "completed", "Fixed the upload modal and opened the change.\n\nThe spinner now hides when the upload finishes.");
    k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 1 });
    await until(() => k.t.get("T1")?.state === "done");
    expect(k.ports.sends.length).toBe(0);
    k.hub.shutdown.abort();
  }
  {
    const k = tasksKit();
    k.ports.background = true;
    void k.t.run();
    await k.spawn("Run the benchmark");
    k.threadRow("s1", "completed", "I started the benchmark in the background; waiting for it to finish.");
    k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 1 });
    await until(() => k.t.get("T1")?.state === "done");
    expect(k.ports.sends.length).toBe(0);
    k.hub.shutdown.abort();
  }
  {
    const k = tasksKit();
    void k.t.run();
    await k.spawn("Run the benchmark");
    k.threadRow("s1", "completed", "Waiting for the benchmark: my monitor wakes me when it exits.", { watchingUntil: "2099-01-01T00:00:00.000Z" });
    k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 1 });
    await until(() => k.t.get("T1")?.state === "done");
    expect(k.ports.sends.length).toBe(0);
    k.hub.shutdown.abort();
  }
});

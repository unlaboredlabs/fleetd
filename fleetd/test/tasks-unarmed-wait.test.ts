// A turn that ends saying the agent waits on a job (a benchmark, its tests) while nothing is armed to wake it is
// continued at once, told so, up to twice in a row; one that has a wait armed, or a command of its own running in the
// background, ends as before.
import { expect, test } from "bun:test";
import { backgroundRunning, newView, openTool } from "../src/hub/executor/thread_view.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { thresholdMs } from "../src/hub/watchdog/rules.ts";
import { claimsWaiting, decideUnarmedWait, isUnarmedWait, UNARMED_WAIT_DONE_NOTE, UNARMED_WAIT_MESSAGE } from "../src/hub/tasks/waiting.ts";
import type { ThreadItem } from "../src/shared/sessions.ts";
import { tasksKit, until } from "./tasks-kit.ts";

test("the last words of a turn that waits on a job are a claim to wait; a wait on a person, a review or the train is not", () => {
  for (const said of [
    // How the Gemini agents that were never woken ended their turns.
    "Waiting for the full desktop Settings baseline benchmark",
    "Running the second group of test suites (unit and integration); waiting for both to finish.",
    "The live baseline is running. I'm waiting for the live Desktop & Web end-to-end baseline benchmark (`task-195`).",
    "Waiting for the WebSocket vs WebRTC benchmark run",
    "I'll report back when the benchmark finishes.",
    "**Status**: still waiting on the build.",
    "Kicked off both suites. Now waiting until they finish.",
    "Fixed the parser.\n\nThe full suite is running now; I will wait until it completes.",
  ])
    expect([said, claimsWaiting(said)]).toEqual([said, true]);
  for (const said of [
    "PR #12 is open; waiting for the train's review.",
    "Waiting on #7 and #8 to merge.",
    "Asked my lead; waiting for an answer.",
    "Opened the PR; waiting on its CI.",
    "Done. Nothing left to wait for.",
    "No need to wait: the benchmark finished in 3 min.",
    "I fixed the waiting logic in the queue.",
    // What the work does, not a wait of the agent's.
    "Fixed the upload modal and opened the change.\n\nThe spinner now hides when the upload finishes.",
    "The watchdog now restarts the job once it exits.",
    "Results: 412 ms. The cache now clears after the build completes.",
    "Done. The dev server keeps running in the background on port 5173.",
    "The CLI no longer hangs waiting for input.",
    "Fixed a bug where the queue kept waiting on a closed socket.",
    // Only the last paragraph counts.
    "Earlier I was waiting for the benchmark.\n\nIt finished: 412 ms, down from 980 ms. PR opened.",
    "",
  ])
    expect([said, claimsWaiting(said)]).toEqual([said, false]);
});

test("fleetd-cloud reads the rule from the package, as it does the announce-only one", async () => {
  const manifest = (await Bun.file(new URL("../../package.json", import.meta.url)).json()) as { exports: Record<string, string> };
  const target = manifest.exports["./hub/tasks/waiting"];
  expect(target).toBe("./fleetd/src/hub/tasks/waiting.ts");
  const shared = await import(new URL(`../../${target}`, import.meta.url).href);
  expect(shared.claimsWaiting("Waiting for the benchmark.")).toBe(true);
  expect(shared.decideUnarmedWait(0).action).toBe("continue");
});

test("a claim to wait is told only when nothing armed would wake the agent", () => {
  const base = { text: "Waiting for the benchmark.", closedOrder: false, hasQuestion: false, hasArmedWait: false, backgroundRunning: false };
  expect(isUnarmedWait(base)).toBe(true);
  expect(isUnarmedWait({ ...base, hasArmedWait: true })).toBe(false);
  expect(isUnarmedWait({ ...base, backgroundRunning: true })).toBe(false);
  // A node that couldn't say is never told wrongly.
  expect(isUnarmedWait({ ...base, backgroundRunning: undefined })).toBe(false);
  expect(isUnarmedWait({ ...base, hasQuestion: true })).toBe(false);
  expect(isUnarmedWait({ ...base, closedOrder: true })).toBe(false);
  expect(isUnarmedWait({ ...base, text: "Done: the benchmark runs in 412 ms." })).toBe(false);

  expect(decideUnarmedWait(0)).toEqual({ action: "continue", count: 1, message: UNARMED_WAIT_MESSAGE });
  expect(decideUnarmedWait(1)).toEqual({ action: "continue", count: 2, message: UNARMED_WAIT_MESSAGE });
  expect(decideUnarmedWait(2)).toEqual({ action: "done_with_note", note: UNARMED_WAIT_DONE_NOTE });
});

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const command = (id: string, status: ThreadItem["status"], startedAt: string, extra: { background?: boolean; timeoutMs?: number } = {}): ThreadItem =>
  ({ id, runId: "r1", status, title: "bench", startedAt, updatedAt: startedAt, kind: { type: "command", command: "bun bench.ts", ...extra } }) as ThreadItem;
const viewOf = (...items: ThreadItem[]) => {
  const view = newView();
  for (const item of items) view.items.set(item.id, item);
  return view;
};

test("a command in the background may still run: one open, or one whose call ended into the background within 30 minutes", () => {
  expect(backgroundRunning(viewOf(command("a", "running", at(45), { background: true })), NOW)).toBe(true);
  expect(backgroundRunning(viewOf(command("a", "completed", at(29), { background: true })), NOW)).toBe(true);
  // Past the node's time for it, its agent is no longer kept up for it.
  expect(backgroundRunning(viewOf(command("a", "completed", at(31), { background: true })), NOW)).toBe(false);
  // A command that ran in the turn and ended, or one cut off, wakes nobody.
  expect(backgroundRunning(viewOf(command("a", "completed", at(1)), command("b", "cancelled", at(1), { background: true })), NOW)).toBe(false);
});

test("from a node that names its commands in the background in its summary, that is read, not the window", () => {
  const recent = viewOf(command("a", "completed", at(1), { background: true }));
  // One that exited while the turn's last answer was written: its exit is still to wake the agent.
  expect(backgroundRunning(newView(), NOW, { backgroundUntil: new Date(NOW + 60_000).toISOString() })).toBe(true);
  // None named: none left, though one ended into the background a minute ago.
  expect(backgroundRunning(recent, NOW, {})).toBe(false);
  // Its time ran out.
  expect(backgroundRunning(newView(), NOW, { backgroundUntil: new Date(NOW - 1).toISOString() })).toBe(false);
  // An older node's says nothing: the window is read.
  expect(backgroundRunning(recent, NOW)).toBe(true);
});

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

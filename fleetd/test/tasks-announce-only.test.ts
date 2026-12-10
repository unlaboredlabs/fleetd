// Announce-only turns on writers (zero tool calls, no armed wait, no question, no PR/branch change) are continued
// automatically up to 2 times, and a 3rd in a row ends done with a note in its result.
import { expect, test } from "bun:test";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { tasksKit, until } from "./tasks-kit.ts";

test("announce-only turns on a writer are continued twice automatically, and a third ends done with a note", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  await k.spawn("Fix setup-token");

  // 1st announce-only turn -> continued automatically.
  k.threadRow("s1", "completed", "I will test setup-token now and open the PR.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 0 });
  await until(() => k.ports.sends.length === 1);
  expect(k.t.get("T1")?.state).toBe("running");
  expect(k.t.get("T1")?.attempt).toBe(2);
  expect(k.ports.sends[0]?.message).toContain("no tool calls");
  expect(k.ports.sends[0]?.message).toContain("If nothing is left to do and you were only answering, reply with your final answer and end.");

  // 2nd announce-only turn -> continued automatically.
  const r2 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends[0]!.id);
  k.thread("thread.started", "s1", { runId: r2 });
  k.threadRow("s1", "completed", "I will run the tests and fix it now.");
  k.thread("thread.completed", "s1", { runId: r2, endCause: "completed", toolCalls: 0 });
  await until(() => k.ports.sends.length === 2);
  expect(k.t.get("T1")?.state).toBe("running");
  expect(k.t.get("T1")?.attempt).toBe(3);

  // 3rd announce-only turn -> ends done with a note (never failed).
  const r3 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends[1]!.id);
  k.thread("thread.started", "s1", { runId: r3 });
  k.threadRow("s1", "completed", "I will do it now.");
  k.thread("thread.completed", "s1", { runId: r3, endCause: "completed", toolCalls: 0 });
  await until(() => k.t.get("T1")?.state === "done");
  const done = k.t.get("T1")!;
  expect(done.result?.status).toBe("done");
  expect(done.result?.tail).toContain("ended twice without doing anything after continues");
  expect(k.ports.sends.length).toBe(2);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

test("a turn with tool calls completes normally after an announce-only continue", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  await k.spawn("Fix setup-token");

  k.threadRow("s1", "completed", "I will do it now.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 0 });
  await until(() => k.ports.sends.length === 1);

  const r2 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends[0]!.id);
  k.thread("thread.started", "s1", { runId: r2 });
  k.threadRow("s1", "completed", "Done, opened PR.");
  k.thread("thread.completed", "s1", { runId: r2, endCause: "completed", toolCalls: 4 });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.t.get("T1")?.result?.status).toBe("done");
  expect(k.ports.sends.length).toBe(1);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

test("a zero-tool-call turn with an ask_lead question is not auto-continued", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  await k.spawn("Needs answer");
  k.t.askLead("T1", "Which branch?");
  k.threadRow("s1", "completed", "Waiting for your answer.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 0 });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.sends.length).toBe(0);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

test("a zero-tool-call turn with an armed monitor wait is not auto-continued", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  await k.spawn("Watching build");
  k.threadRow("s1", "completed", "Watching the build.");
  k.hub.db.conn
    .query("UPDATE threads SET data = json_set(data, '$.watchingUntil', '2099-01-01T00:00:00.000Z') WHERE thread_id = 's1'")
    .run();
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 0 });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.sends.length).toBe(0);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

test("a zero-tool-call turn with a branch or worktree change is not auto-continued", async () => {
  const k = tasksKit();
  k.ports.changes = async () => ({ branch: "fleetd/T1-fix", paths: ["src/foo.ts"] });
  const loop = k.t.run();
  await k.spawn("Changed files");
  k.threadRow("s1", "completed", "All set.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 0 });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.sends.length).toBe(0);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

test("a Claude turn with no toolCalls field is unaffected", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  await k.spawn("Claude turn");
  k.threadRow("s1", "completed", "All done.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.sends.length).toBe(0);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

test("a read task is unaffected even with toolCalls: 0", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  await k.t.spawn(k.lead, { workstreamId: "W1", title: "Read question", kind: "read", prompt: "check" });
  k.threadRow("s1", "completed", "Acknowledged.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 0 });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.sends.length).toBe(0);
  k.hub.shutdown.abort();
  await loop;
  k.hub.db.close();
});

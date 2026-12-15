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
  expect(k.ports.sends.length).toBe(2);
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

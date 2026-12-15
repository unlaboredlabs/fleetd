// A task whose model needs a runtime its linked node's release lacks (Codex, on a node from before it): the executor
// refuses that launch or send every time (executor/sessions.ts requireCodex), so the task waits for the node's update,
// holding no slot, and starts once when the node links again with it, rather than fail or be tried again and again.
import { expect, test } from "bun:test";
import { slots } from "../src/hub/slots/index.ts";
import { rehold, takeHeld } from "../src/hub/steer/index.ts";
import * as steers from "../src/hub/steer/store.ts";
import { events } from "../src/hub/store/events.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { PortError } from "../src/hub/tasks/ports.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";
const OPENAI = "gpt-6.3-astra-high";

/** The tasks kit on a node whose release has Codex while `codex` holds; Claude models run either way. */
function kit() {
  const k = tasksKit();
  const node = { codex: false };
  const asked: { profile: string; thread?: string }[] = [];
  Object.assign(k.ports, {
    missingRuntime: (_m: string, profile: string, thread?: { threadId: string }) => {
      asked.push({ profile, ...(thread ? { thread: thread.threadId } : {}) });
      return !node.codex && profile.startsWith("gpt-") ? "Codex" : undefined;
    },
  });
  const queuedEvents = (taskId: string) =>
    events(k.hub).page(0, ["task.queued"]).events.filter((e) => e.summary.startsWith(`${taskId} queued`));
  /** The node links again (the executor's caughtUp callback), as often as `times`. */
  const relink = async (times = 1) => {
    for (let i = 0; i < times; i++) k.t.retrySoon();
    await k.t.startsRecorded();
  };
  return { ...k, node, asked, queuedEvents, relink };
}

test("an OpenAI task on a node without Codex waits for its update, holding no slot, and starts once when it relinks", async () => {
  const k = kit();
  const loop = k.t.run();
  try {
    const waiting = await k.spawn("Codex work", "write", { model: "gpt-6.3-astra" });
    expect(waiting.profile).toBe(OPENAI);
    expect(waiting.state).toBe("queued");
    expect(waiting.queuedReason).toContain(`Waiting for a fleetd update on ${P.machineId}`);
    expect(waiting.queuedReason).toContain("can't run Codex");
    expect(k.ports.launches).toHaveLength(0);
    expect(slots(k.hub).placeOf(waiting.taskId)).toBeUndefined();
    // Mixed: a Claude task on the same old node runs meanwhile.
    const claude = await k.spawn("Claude work", "read");
    expect(claude.state).toBe("running");
    // Reconnect still old: it keeps waiting, never launches, and says so once.
    await k.relink(2);
    expect(k.t.get(waiting.taskId)?.state).toBe("queued");
    expect(k.ports.launches.map((l) => l.request.profile)).toEqual(["high"]);
    expect(k.queuedEvents(waiting.taskId)).toHaveLength(1);
    // A hub restart keeps it waiting.
    const restarted = new Tasks(k.hub, k.ports);
    await restarted.startsRecorded();
    expect(restarted.get(waiting.taskId)?.state).toBe("queued");
    // Updated: the next link starts it exactly once, as its first attempt, however many retries arrive.
    k.node.codex = true;
    await k.relink(3);
    expect(k.t.get(waiting.taskId)).toMatchObject({ state: "running", attempt: 1 });
    expect(k.ports.launches.map((l) => l.request.profile)).toEqual(["high", OPENAI]);
    expect(k.ports.wakes).toHaveLength(0);
  } finally {
    k.hub.shutdown.abort();
    await loop;
  }
});

test("a message to an ended OpenAI task waits for a rolled-back node's update, then goes into its own thread once", async () => {
  const k = kit();
  k.node.codex = true;
  const loop = k.t.run();
  try {
    const task = await k.spawn("Codex work", "read", { model: "gpt-6.3-astra" });
    expect(task.state).toBe("running");
    k.ports.runs.set("s1", "r1");
    k.thread("thread.completed", "s1", { runId: "r1" });
    await until(() => k.t.get(task.taskId)?.state === "done");
    // The node rolls back to a release without Codex: the message waits, and the thread's own model is what is asked.
    k.node.codex = false;
    k.asked.length = 0;
    const held = await k.t.message(k.lead, task.taskId, "one more thing");
    expect(held.state).toBe("queued");
    expect(held.queuedReason).toContain("can't run Codex");
    expect(k.asked).toContainEqual({ profile: OPENAI, thread: "s1" });
    expect(k.ports.sends).toHaveLength(0);
    k.node.codex = true;
    await k.relink(2);
    expect(k.t.get(task.taskId)?.state).toBe("running");
    expect(k.ports.sends.map((s) => [s.thread.threadId, s.message])).toEqual([["s1", "one more thing"]]);
    expect(k.ports.launches).toHaveLength(1);
  } finally {
    k.hub.shutdown.abort();
    await loop;
  }
});

test("a held message refused by a node rolled back mid-send stays held, and goes in with its receipt once updated", async () => {
  const k = kit();
  k.node.codex = true;
  const loop = k.t.run();
  try {
    const task = await k.spawn("Codex work", "read", { model: "gpt-6.3-astra" });
    k.ports.runs.set("s1", "r1");
    k.thread("thread.completed", "s1", { runId: "r1" });
    await until(() => k.t.get(task.taskId)?.state === "done");
    const text = "answer 42";
    const now = k.hub.clock.now();
    const { steer } = steers.insert(k.hub.db, {
      steer: { id: "S1", target: { taskId: task.taskId }, by: { kind: "lead" }, workstreamId: task.workstreamId, text, thread: task.threadRef!, runId: "queued", held: true, stage: "queued", mode: "queue", queuedAt: new Date(now).toISOString() },
      taskId: task.taskId, by: "lead", queuedMs: now, request: "test",
    } as never);
    const sendSteer = k.ports.sendSteer;
    Object.assign(k.ports, {
      takeHeld: (...args: Parameters<typeof takeHeld> extends [unknown, ...infer R] ? R : never) => takeHeld(k.hub, ...args),
      rehold: (id: string, failure?: string) => rehold(k.hub, id, failure),
      sendSteer: async () => {
        k.node.codex = false;
        k.ports.sendSteer = sendSteer;
        throw new PortError(false, "This machine needs a fleetd update to run OpenAI models on Codex.");
      },
    });
    const held = await k.t.message(k.lead, task.taskId, text, () => steers.hold(k.hub.db, steer.id, text));
    expect(held.state).toBe("queued");
    expect(held.queuedReason).toContain("can't run Codex");
    expect(steers.get(k.hub.db, steer.id)?.steer.stage).not.toBe("failed");
    expect(steers.heldForTask(k.hub.db, task.taskId)).toHaveLength(1);
    k.node.codex = true;
    await k.relink();
    expect(k.t.get(task.taskId)?.state).toBe("running");
    expect(k.ports.sends.map((s) => s.message)).toEqual([text]);
    expect(steers.get(k.hub.db, steer.id)?.steer.stage).not.toBe("failed");
    expect(steers.heldForTask(k.hub.db, task.taskId)).toHaveLength(0);
  } finally {
    k.hub.shutdown.abort();
    await loop;
  }
});

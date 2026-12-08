// A task parked on a usage limit that a person wrote to: queued behind the pause, it runs once the usage gate's
// "continue" runs its thread, and the words held for it go to that run.
import { expect, test } from "bun:test";
import { tasksKit, until } from "./tasks-kit.ts";

test("a parked task that words queued behind the pause runs once a continue runs its thread, with those words", async () => {
  const k = tasksKit();
  void k.t.run();
  const resumeAt = new Date(k.clock.ms + 30 * 60_000).toISOString();
  k.ports.parkedOf = () => ({ class: "rate_limit", since: new Date(k.clock.ms).toISOString(), resumeAt });
  const steers: string[] = [];
  k.ports.takeHeld = (taskId) => {
    steers.push(taskId);
    return { id: "S1", riders: [] };
  };
  await k.spawn("Add a cart");
  k.ports.sends = [];

  // Its run ends on a limit: parked, not failed.
  k.thread("thread.usage_limited", "s1", { runId: "r1" });
  await until(() => k.t.get("T1")?.state === "idle");
  expect(k.t.get("T1")?.parked?.resumeAt).toBe(resumeAt);

  // A person's words for it queue it behind the pause, its thread kept.
  k.ports.usagePaused = "usage: paused until 14:00 (rate limit on devbox's login)";
  await k.t.message(k.lead, "T1", "Go on with the cart.");
  expect(k.t.get("T1")).toMatchObject({ state: "queued", queuedReason: "usage: paused until 14:00 (rate limit on devbox's login)" });
  expect(k.t.get("T1")?.parked).toBeDefined();
  expect(k.ports.sends).toEqual([]);

  // The pause lifts and the usage gate's continue runs its thread: the task runs, no longer queued nor parked, and the
  // words held for it go to that run with their steer.
  k.ports.usagePaused = undefined;
  k.threadRow("s1", "running");
  k.thread("thread.started", "s1", { runId: "usage-continue" });
  await until(() => k.t.get("T1")?.state !== "queued");
  const task = k.t.get("T1");
  expect(task?.state).toBe("running");
  expect(task?.queuedReason).toBeUndefined();
  expect(task?.parked).toBeUndefined();
  await until(() => k.ports.sends.length > 0);
  expect(k.ports.sends.map((s) => [s.thread.threadId, s.message])).toEqual([["s1", "Go on with the cart."]]);
  expect(steers).toEqual(["T1"]);
  // The queue's later tries find it running and start nothing more.
  k.t.retrySoon();
  await Bun.sleep(50);
  expect(k.ports.launches.length).toBe(1);
  expect(k.ports.sends.length).toBe(1);
  k.hub.shutdown.abort();
});

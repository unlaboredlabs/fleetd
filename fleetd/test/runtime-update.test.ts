// A task whose model needs a runtime its linked node's release lacks (Codex, on a node from before it): the executor
// refuses that launch or send every time (executor/sessions.ts requireCodex), so the task waits for the node's update,
// holding no slot, and starts once when the node links again with it, rather than fail or be tried again and again.
import { expect, test } from "bun:test";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { PortError } from "../src/hub/tasks/ports.ts";
import { tasksKit, until } from "./tasks-kit.ts";

const REPO = "acme/shop";
/** The executor's own refusal, as the ports pass it on (executor/sessions.ts requireCodex). */
const REFUSED = "fleetd on lab-a refused or failed the launch request: This machine needs a fleetd update to run OpenAI models on Codex.";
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
    expect(waiting.queuedReason).toContain("Waiting for a fleetd update on lab-a");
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

test("a required OpenAI reviewer on a node with exact reviews but no Codex waits instead of failing its slot", async () => {
  const k = kit();
  Object.assign(k.ports, { exactReview: () => true });
  const loop = k.t.run();
  try {
    // Before: the launch went out and the node refused it, so the reviewer failed to start, and each retry the
    // lead asked for went to the same node and failed the same way. The ports would still refuse it now.
    k.ports.launchErrors.push(new PortError(false, REFUSED));
    const review = await k.spawn("Assigned", "review", {
      pr: `https://github.com/${REPO}/pull/7`,
      reviewProfile: OPENAI,
      onReviewCreated: (id: string) => {
        k.hub.db.conn.query("INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES (?, 'X1', 'reviewer', 'p')").run(id);
      },
    });
    expect(review.state).toBe("queued");
    expect(review.queuedReason).toContain("can't run Codex");
    expect(k.ports.launches).toHaveLength(0);
    k.ports.launchErrors.length = 0;
    k.node.codex = true;
    await k.relink(2);
    expect(k.t.get(review.taskId)).toMatchObject({ state: "running", profile: OPENAI, attempt: 1 });
    expect(k.ports.launches).toHaveLength(1);
  } finally {
    k.hub.shutdown.abort();
    await loop;
  }
});

test("a node rolled back to a release without Codex mid-launch leaves the task waiting, not failed", async () => {
  const k = kit();
  k.node.codex = true;
  const loop = k.t.run();
  try {
    // Checked with Codex, then the node relinks older before the launch reaches it: refused, as the executor does.
    const launch = k.ports.launch;
    k.ports.launch = async (m, request) => {
      k.node.codex = false;
      k.ports.launch = launch;
      k.ports.launches.push({ machineId: m, request });
      throw new PortError(false, REFUSED);
    };
    const task = await k.spawn("Codex work", "write", { model: "gpt-6.3-astra" });
    expect(task.state).toBe("queued");
    expect(task.queuedReason).toContain("can't run Codex");
    expect(slots(k.hub).placeOf(task.taskId)).toBeUndefined();
    k.node.codex = true;
    await k.relink(2);
    expect(k.t.get(task.taskId)).toMatchObject({ state: "running", attempt: 1 });
    expect(k.ports.launches).toHaveLength(2);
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

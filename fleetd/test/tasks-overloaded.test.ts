// A provider that doesn't answer (at capacity, failing, unreachable, silent) parks its agents instead of failing them: they retry on a backoff, use none of their
// recoveries, and go on by themselves, sooner once another agent's turn gets through that provider.
import { describe, expect, test } from "bun:test";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { failureClass } from "../src/hub/executor/shell_mapper.ts";
import { parseMs } from "../src/hub/store/time.ts";
import {
  type Action,
  death,
  decide,
  OVERLOADED_ANSWERED_MS,
  OVERLOADED_CEILING_MS,
  OVERLOADED_TELL_MS,
  parkedOn,
  queuedReason,
} from "../src/hub/tasks/recovery.ts";
import { codexFailure } from "../src/node/runner/host/codex_usage.ts";
import { classify, evidence } from "../src/node/runner/host/failure.ts";
import type { Task, TaskRecovery } from "../src/shared/contracts.ts";
import { MANAGED_STEP } from "../src/shared/sessions.ts";
import { tasksKit, until } from "./tasks-kit.ts";

const NOW = 1_792_000_000_000;
const MODEL = "gpt-6.3-astra";
// What Codex said on Dec 21, as its node classes it.
const OVERLOADED = codexFailure(
  { message: 'unexpected status 503 Service Unavailable: {"error":{"code":"server_is_overloaded","message":"auth_unavailable: the server is overloaded"}}' },
  false,
  NOW,
);
const AT_CAPACITY = codexFailure({ message: "Selected model is at capacity. Please try a different model.", codexErrorInfo: "serverOverloaded" }, false, NOW);
const failed = (error: unknown, model = MODEL) => death("thread.failed", { endCause: "failed", error, model }, "devbox", undefined);
const resume = (a: Action) => {
  if (a.kind !== "resume") throw new Error(`not resumed: ${JSON.stringify(a)}`);
  return a;
};
const dueIn = (r: TaskRecovery, now: number) => (parseMs(r.nextAt as string) as number) - now;

const step = "unexpected status 502 Bad Gateway: " + MANAGED_STEP;

test("older hosts can retry the driver's 502 and updated hosts recognize a managed failure", () => {
  for (const message of [step, "overloaded: " + step, `unexpected status 502 Bad Gateway: {"error":{"code":502,"message":"${MANAGED_STEP}","status":"UNAVAILABLE"}}`]) {
    const failures = [
      codexFailure({ message, codexErrorInfo: "serverOverloaded" }, false, NOW),
      classify(evidence({ isError: true, text: message, apiErrorStatus: 502 }))!,
    ];
    for (const failure of failures) {
      expect(failure).toMatchObject({ class: "overloaded", apiStatus: 502 });
      expect(failure.message).toContain(MANAGED_STEP);
      expect(failureClass(failure.class, failure.message)).toBe("managed");
    }
  }
  const provider = codexFailure({ message: "unexpected status 502 Bad Gateway" }, false, NOW);
  expect(failureClass(provider.class, provider.message)).toBe("overloaded");
});

test("old and new managed failures share a backoff, separate from OpenAI's in either order", () => {
  const wait = (error: unknown, prior?: TaskRecovery) => resume(decide(failed(error), prior, false, NOW, 0.5, 3)).recovery;
  const legacy = { class: "overloaded", message: "overloaded: " + step };
  const managed = { class: "managed", message: "" };
  const first = wait(legacy);
  expect(first).toMatchObject({ signature: "Managed", count: 0, streak: 1, lastCauseText: "fleetd couldn't save the step or reach the model" });
  expect(dueIn(first, NOW)).toBe(60_000);
  expect(queuedReason(first)).not.toContain("OpenAI");
  const oldRow = { ...first, signature: "Overloaded: OpenAI" };
  for (const prior of [first, oldRow]) {
    expect(parkedOn(prior)).toBeUndefined();
    expect(dueIn(wait(managed, prior), NOW)).toBe(120_000);
    const provider = wait(OVERLOADED, prior);
    expect([provider.streak, parkedOn(provider)]).toEqual([1, "OpenAI"]);
    expect(wait(managed, provider)).toMatchObject({ signature: "Managed", streak: 1 });
  }
});

describe("a provider that doesn't answer", () => {
  test("whatever way it doesn't answer, the agent parks on it, with what happened in words", () => {
    for (const error of [OVERLOADED, AT_CAPACITY, { class: "overloaded", message: "API Error: 529 Overloaded" }, { class: "other", message: "Selected model is at capacity" }]) {
      const d = failed(error);
      expect([d.kind, d.signature, d.text]).toEqual(["Overloaded", "Overloaded: OpenAI", "OpenAI was overloaded"]);
    }
    const silent = { reason: "stalled", inTool: false, model: MODEL, error: { class: "stalled", message: "no progress for 10 min outside a tool, so fleetd interrupted it" } };
    for (const [d, text] of [
      [failed({ class: "overloaded", message: "API Error: 500 Internal server error" }), "OpenAI's API failed"],
      [failed({ class: "network", message: "stream disconnected before completion: Transport error" }), "OpenAI couldn't be reached"],
      [death("thread.failed", silent, "devbox", undefined), "no answer came from OpenAI"],
    ] as const) expect([d.kind, d.signature, d.text]).toEqual(["Overloaded", "Overloaded: OpenAI", text]);
  });

  test("a stall inside a tool, or as its computer started, isn't its provider's", () => {
    for (const inTool of [true, false])
      expect(death("thread.failed", { reason: "stalled", inTool, error: { class: "stalled", message: "no progress" } }, "devbox", undefined).kind).toBe("Stalled");
  });

  test("it backs off to a ceiling, uses no recoveries, never escalates, and tells its lead once after an hour", () => {
    const d = failed(OVERLOADED);
    let now = NOW;
    let prior: TaskRecovery | undefined;
    const delays: number[] = [];
    const told: number[] = [];
    const ages: number[] = [];
    for (let i = 1; i <= 12; i++) {
      ages.push(now - NOW);
      const a = resume(decide(d, prior, false, now, 0.5, 3));
      expect([a.recovery.count, a.recovery.streak, a.recovery.mode, a.recovery.parkedSince]).toEqual([0, i, "resume", new Date(NOW).toISOString()]);
      delays.push(dueIn(a.recovery, now));
      if (a.tell) told.push(i);
      // Its retry goes out on time and dies at once, overloaded again.
      now += dueIn(a.recovery, now);
      prior = { ...a.recovery, resumedAt: new Date(now).toISOString() };
      delete prior.nextAt;
      now += 2_000;
    }
    expect(delays.slice(0, 6)).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    expect(Math.max(...delays)).toBe(OVERLOADED_CEILING_MS);
    expect(told).toHaveLength(1);
    expect(queuedReason(resume(decide(d, prior, false, now, 0.5, 3)).recovery)).toMatch(
      /^parked: OpenAI was overloaded; tries again at \d\d:\d\d:\d\d UTC, or once OpenAI answers another agent \(uses no recoveries\)$/,
    );
    // The note goes with the first death an hour or more into the spell.
    expect(told[0]).toBe(ages.findIndex((age) => age >= OVERLOADED_TELL_MS) + 1);
  });

  test("a retry that did a step before it was overloaded again starts a new spell; one that only took long doesn't", () => {
    const d = failed(OVERLOADED);
    const first = resume(decide(d, undefined, false, NOW, 0.5, 3)).recovery;
    const ran: TaskRecovery = { ...first, resumedAt: new Date(NOW + 60_000).toISOString() };
    delete ran.nextAt;
    const later = NOW + 60_000 + 20 * 60_000;
    const again = resume(decide(d, ran, false, later, 0.5, 3, new Date(later - 60_000).toISOString())).recovery;
    expect([again.streak, again.parkedSince, dueIn(again, later)]).toEqual([1, new Date(later).toISOString(), 60_000]);
    // The node's own retries take an hour to give up: the outage goes on, and the lead hears of it.
    const stuck = resume(decide(d, ran, false, NOW + 61 * 60_000, 0.5, 3, new Date(NOW - 60_000).toISOString()));
    expect([stuck.recovery.streak, stuck.recovery.parkedSince, stuck.tell]).toEqual([2, new Date(NOW).toISOString(), true]);
    // Where the caller doesn't look for steps, the time it ran tells: hours of work are no hours of outage.
    const unseen = resume(decide(d, ran, false, NOW + 61 * 60_000, 0.5, 3));
    expect([unseen.recovery.streak, unseen.tell]).toEqual([1, undefined]);
    expect(resume(decide(d, ran, false, NOW + 2 * 60_000, 0.5, 3)).recovery.streak).toBe(2);
  });
});

test("a failed managed step leaves agents parked on OpenAI alone and OpenAI answering leaves that step alone", async () => {
  const k = tasksKit();
  void k.t.run();
  try {
    const task = await k.spawn("Dark mode");
    const parked = await overload(k, task.taskId, "r1");
    const other = await k.spawn("Light mode");
    const thread = other.threadRef!.threadId;
    k.ports.runs.set(thread, "r2");
    k.thread("thread.failed", thread, { runId: "r2", endCause: "failed", error: { class: "managed", message: step }, model: MODEL });
    await until(() => k.t.get(other.taskId)?.recovery?.nextAt !== undefined);
    const due = k.t.get(other.taskId)!.recovery!.nextAt;
    expect(k.t.get(task.taskId)?.recovery?.nextAt).toBe(parked.recovery!.nextAt);
    k.thread("thread.completed", "lead-thread", { runId: "answer", endCause: "completed", model: MODEL });
    await until(() => k.t.get(task.taskId)?.recovery?.nextAt !== parked.recovery!.nextAt);
    expect(k.t.get(other.taskId)?.recovery?.nextAt).toBe(due);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("an agent stopped for its silence waits its backoff out, whatever gets through its provider meanwhile", async () => {
  const k = tasksKit();
  void k.t.run();
  try {
    const task = await k.spawn("Dark mode");
    k.ports.runs.set("s1", "r1");
    k.thread("thread.failed", "s1", { runId: "r1", reason: "stalled", inTool: false, model: MODEL, error: { class: "stalled", message: "no progress for 10 min outside a tool" } });
    await until(() => k.t.get(task.taskId)?.state === "queued" && k.t.get(task.taskId)?.recovery?.nextAt !== undefined);
    const parked = k.t.get(task.taskId) as Task;
    expect(parked.queuedReason).toMatch(/^parked: no answer came from OpenAI; tries again at \d\d:\d\d:\d\d UTC \(uses no recoveries\)$/);
    const other = await k.spawn("Light mode");
    const otherThread = k.t.get(other.taskId)!.threadRef!.threadId;
    k.ports.runs.set(otherThread, "r2");
    k.thread("thread.failed", otherThread, { runId: "r2", endCause: "failed", error: OVERLOADED, model: MODEL });
    await until(() => k.t.get(other.taskId)?.recovery?.nextAt !== undefined);
    const was = k.t.get(other.taskId)!.recovery!.nextAt;
    // Another thread's turn gets through: it ends the wait of the one its provider refused, never the silent one's.
    k.thread("thread.completed", "lead-thread", { runId: "x1", endCause: "completed", model: MODEL });
    await until(() => k.t.get(other.taskId)?.recovery?.nextAt !== was);
    expect(k.t.get(task.taskId)?.recovery?.nextAt).toBe(parked.recovery!.nextAt);
  } finally {
    k.hub.shutdown.abort();
  }
});

/** Fails the task's current run in thread `s1` as overloaded, and waits for it to park. */
async function overload(k: ReturnType<typeof tasksKit>, taskId: string, runId: string) {
  k.ports.runs.set("s1", runId);
  k.thread("thread.failed", "s1", { runId, endCause: "failed", error: OVERLOADED, model: MODEL });
  // Failed for good, as before parking: what the caller's state check then shows.
  await until(() => k.t.get(taskId)?.state === "failed" || (k.t.get(taskId)?.state === "queued" && k.t.get(taskId)?.recovery?.nextAt !== undefined));
  return k.t.get(taskId) as Task;
}

/** Lets its parked retry go out, and returns the run it went out as. */
async function retry(k: ReturnType<typeof tasksKit>, taskId: string, parked: Task) {
  const sent = k.ports.sends.length;
  k.clock.ms = parseMs(parked.recovery!.nextAt!)! + 1;
  k.t.retrySoon();
  await until(() => k.t.get(taskId)?.state === "running" && k.ports.sends.length > sent);
  const last = k.ports.sends.at(-1)!;
  return sendRunId(last.thread, last.id);
}

test("an agent overloaded four times in a row stays parked and goes on in its own thread once OpenAI answers", async () => {
  const k = tasksKit();
  void k.t.run();
  try {
    const task = await k.spawn("Dark mode");
    let run = "r1";
    const parks: Task[] = [];
    for (let i = 1; i <= 4; i++) {
      const parked = await overload(k, task.taskId, run);
      expect([i, parked.state, parked.result?.tail]).toEqual([i, "queued", undefined]);
      parks.push(parked);
      run = await retry(k, task.taskId, parked);
    }
    parks.forEach((parked, i) => {
      expect(parked.recovery).toMatchObject({ count: 0, streak: i + 1, signature: "Overloaded: OpenAI", lastCauseText: "OpenAI was overloaded" });
      expect(parked.queuedReason).toStartWith("parked: OpenAI was overloaded; tries again at ");
    });
    // Each retry was a note in its own thread: its worktree and conversation, so its work, are kept.
    expect(k.ports.launches).toHaveLength(1);
    expect(k.ports.sends.every((s) => s.thread.threadId === "s1")).toBe(true);
    expect(k.ports.sends.at(-1)?.message).toContain("OpenAI was overloaded");
    // No wake to its lead for any park or resume.
    expect(k.ports.wakes.filter((w) => w.kind === "recovery" || w.kind === "task_result")).toEqual([]);
    // OpenAI answers: its turn completes and it is done, never failed.
    k.ports.runs.set("s1", run);
    k.threadRow("s1", "completed", "Dark mode is in.");
    k.thread("thread.completed", "s1", { runId: run, endCause: "completed", model: MODEL });
    await until(() => k.t.get(task.taskId)?.state === "done");
  } finally {
    k.hub.shutdown.abort();
  }
});

test("one agent's turn through OpenAI resumes the others parked on it within a minute; other providers' stay parked", async () => {
  const k = tasksKit();
  void k.t.run();
  try {
    const task = await k.spawn("Dark mode");
    // Parked long: its next retry is the ceiling away.
    let run = "r1";
    let parked = await overload(k, task.taskId, run);
    for (let i = 0; i < 5; i++) {
      run = await retry(k, task.taskId, parked);
      parked = await overload(k, task.taskId, run);
    }
    expect(parked.recovery?.streak).toBe(6);
    expect(dueIn(parked.recovery!, k.clock.ms)).toBeGreaterThan(10 * 60_000);
    // A turn on a Claude thread says nothing of OpenAI.
    k.thread("thread.completed", "lead-thread", { runId: "x1", endCause: "completed", model: "claude-opus-5-5" });
    await Bun.sleep(20);
    expect(k.t.get(task.taskId)?.recovery?.nextAt).toBe(parked.recovery?.nextAt);
    // Another thread's turn gets through OpenAI: this one goes on within a minute.
    k.thread("thread.completed", "lead-thread", { runId: "x2", endCause: "completed", model: MODEL });
    await until(() => k.t.get(task.taskId)?.recovery?.nextAt !== parked.recovery?.nextAt);
    const sooner = k.t.get(task.taskId) as Task;
    expect(dueIn(sooner.recovery!, k.clock.ms)).toBeLessThanOrEqual(OVERLOADED_ANSWERED_MS);
    expect(sooner.state).toBe("queued");
    const sent = k.ports.sends.length;
    k.clock.ms += 60_000;
    k.t.retrySoon();
    await until(() => k.t.get(task.taskId)?.state === "running" && k.ports.sends.length > sent);
    expect(k.ports.sends.at(-1)?.thread.threadId).toBe("s1");
  } finally {
    k.hub.shutdown.abort();
  }
});

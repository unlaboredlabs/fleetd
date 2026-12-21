// A provider at capacity parks its agents instead of failing them: they retry on a backoff, use none of their
// recoveries, and go on by themselves, sooner once another agent's turn gets through that provider.
import { describe, expect, test } from "bun:test";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { parseMs } from "../src/hub/store/time.ts";
import {
  type Action,
  death,
  decide,
  OVERLOADED_ANSWERED_MS,
  OVERLOADED_CEILING_MS,
  OVERLOADED_TELL_MS,
  queuedReason,
} from "../src/hub/tasks/recovery.ts";
import { codexFailure } from "../src/node/runner/host/codex_usage.ts";
import type { Task, TaskRecovery } from "../src/shared/contracts.ts";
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

describe("an overloaded provider", () => {
  test("its capacity errors park the agent; a plain server error keeps the cap", () => {
    for (const error of [OVERLOADED, AT_CAPACITY, { class: "overloaded", message: "API Error: 529 Overloaded" }, { class: "other", message: "Selected model is at capacity" }]) {
      const d = failed(error);
      expect([d.kind, d.signature, d.text]).toEqual(["Overloaded", "Overloaded: OpenAI", "OpenAI was overloaded"]);
    }
    const internal = failed({ class: "overloaded", message: "API Error: 500 Internal server error" });
    expect(internal.kind).toBe("Unreachable");
    let prior = resume(decide(internal, undefined, false, NOW, 0.5, 3)).recovery;
    prior = resume(decide(internal, prior, false, NOW, 0.5, 3)).recovery;
    expect(decide(internal, prior, false, NOW, 0.5, 3).kind).toBe("escalate");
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

  test("a retry that got work done before it was overloaded again starts a new spell", () => {
    const d = failed(OVERLOADED);
    const first = resume(decide(d, undefined, false, NOW, 0.5, 3)).recovery;
    const ran: TaskRecovery = { ...first, resumedAt: new Date(NOW + 60_000).toISOString() };
    delete ran.nextAt;
    const later = NOW + 60_000 + 20 * 60_000;
    const again = resume(decide(d, ran, false, later, 0.5, 3)).recovery;
    expect([again.streak, again.parkedSince, dueIn(again, later)]).toEqual([1, new Date(later).toISOString(), 60_000]);
  });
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

// The tasks area's pure parts (crates/fleetd/src/hub/tasks/{recovery,breaker,base,pr,render,duplicates,resolve,
// ci_wait}.rs tests).
import { describe, expect, test } from "bun:test";
import { Breakers, QUIET_MS } from "../src/hub/tasks/breaker.ts";
import { headRead, SETTLE_MS } from "../src/hub/tasks/ci_wait.ts";
import { forWriter, judge } from "../src/hub/tasks/duplicates.ts";
import { death, decide, machineMoveNotice, queuedReason, refused, staleThreadsOn, type Action } from "../src/hub/tasks/recovery.ts";
import { parseMs } from "../src/hub/store/time.ts";
import { codexFailure } from "../src/node/runner/host/codex_usage.ts";
import type { TaskRecovery, WorkMatch } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";

const NOW = 1_792_000_000_000;
const failed = (data: Record<string, unknown>, tool?: string) => death("thread.failed", data, "devbox", tool);
const resume = (a: Action): TaskRecovery => {
  if (a.kind !== "resume") throw new Error(`not resumed: ${JSON.stringify(a)}`);
  return a.recovery;
};
const dueIn = (r: TaskRecovery) => (parseMs(r.nextAt as string) as number) - NOW;

describe("recovery", () => {
  test("Codex stream disconnects use bounded network recovery", () => {
    for (const message of [
      "[other] stream disconnected before completion: request_timeout: stream error: stream disconnected before completion: stream closed before response.completed",
      "stream disconnected before completion",
      "request_timeout",
      "stream closed before response.completed",
    ]) {
      const error = codexFailure({ message, codexErrorInfo: "other" }, false, NOW);
      const disconnected = failed({ error, endCause: "failed" });
      const first = resume(decide(disconnected, undefined, false, NOW, 0, 1));
      expect(error.class).toBe("network");
      expect(decide(disconnected, first, false, NOW, 0, 1).kind).toBe("escalate");
    }
  });

  test("a Codex stream wrapper alone does not make permanent failures recoverable", () => {
    for (const reason of ["invalid_api_key", "insufficient_quota", "usage_limit_reached", "invalid_request_error"]) {
      const error = codexFailure({ message: `stream disconnected before completion: ${reason}` }, false, NOW);
      expect(decide(failed({ error }), undefined, false, NOW, 0, 3).kind).toBe("escalate");
    }
  });

  test("a provider's Request blocked restarts fresh at once, once; blocked again it escalates in plain words", () => {
    const message = "stream disconnected before completion: invalid_request_error: Request blocked.";
    const carried = "Last request: 2 tool results: Bash 41 chars, key-like: github_token at 22; mcp__fleetd__agents 4 chars.";
    for (const [error, said] of [
      [codexFailure({ message, codexErrorInfo: "other" }, false, NOW), 'OpenAI blocked its request ("Request blocked", nothing spent)'],
      // A node that records what the request carried: its line goes with the recovery, kinds and positions only.
      [{ class: "invalid_request", message: `${message}\n${carried}` }, `OpenAI blocked its request ("Request blocked", nothing spent). ${carried}`],
    ] as const) {
      const d = failed({ error, endCause: "failed", model: "gpt-6.3-astra" }, "Ran rg -n token");
      expect([d.kind, d.signature, d.text]).toEqual(["Blocked", "Blocked", said]);
      const first = resume(decide(d, undefined, false, NOW, 0.5, 3));
      expect([first.mode, dueIn(first), first.count, first.streak]).toEqual(["fresh", 0, 1, 1]);
      expect(first.lastCauseText).toBe(said);
      expect(queuedReason(first)).toContain("restarts in a fresh thread");
      expect(decide(d, first, false, NOW, 0.5, 3)).toEqual({ kind: "escalate", why: `blocked again after its one restart in a fresh thread: ${said}` });
    }
    // Interrupted with those words, or a class that recovers its own way, it is not a block.
    expect(death("thread.interrupted", { error: { message } }, "devbox", undefined).kind).toBe("NotDead");
    expect(failed({ endCause: "failed", error: { class: "network", message } }).kind).toBe("Unreachable");
  });

  test("an exit resumes after a minute, the same exit twice escalates, and a stall's signature is where it is stuck", () => {
    const d = failed({ endCause: "exited", error: { class: "process_exited", message: "killed by signal 9" } }, "Ran cargo test");
    expect(d.signature).toBe("Exited: killed by signal 9 while: Ran cargo test");
    const r = resume(decide(d, undefined, false, NOW, 0.5, 3));
    expect([dueIn(r), r.count, r.streak, r.mode]).toEqual([60_000, 1, 1, "resume"]);
    expect(queuedReason(r)).toBe("recovering: killed by signal 9; resumes at 17:47:40 UTC (1 of 3 recoveries used)");
    expect(decide(d, r, false, NOW, 0.5, 3)).toEqual({ kind: "escalate", why: "it died the same way twice: killed by signal 9" });
    const stall = failed({ reason: "stalled", inTool: true, error: { message: "no output for 31 min" } });
    expect([stall.kind, stall.reported, stall.signature]).toEqual(["Stalled", "stalled", "Stalled: inside a tool"]);
  });

  test("a resumed run that dies within five minutes counts twice, past the max it escalates", () => {
    const d = failed({ error: { class: "network", message: "API unreachable" } });
    const prior: TaskRecovery = { count: 2, max: 3, nodeLost: 0, lastCause: "failed", lastCauseText: "x", streak: 1, resumedAt: new Date(NOW - 60_000).toISOString(), mode: "resume" };
    expect(decide(d, prior, false, NOW, 0, 3)).toEqual({
      kind: "escalate",
      why: "it died again (Claude couldn't be reached) after 2 automatic recoveries of at most 3",
    });
  });

  test("a model's API failing names who serves the run's model: Gemini, OpenAI or Claude", () => {
    const text = (model: string | undefined, error: Record<string, unknown>) => failed({ endCause: "failed", error, ...(model ? { model } : {}) }).text;
    const network = { class: "network", message: "There was a network issue connecting to the server, please try again." };
    expect(text("gemini-4-neon", network)).toBe("Gemini couldn't be reached");
    expect(text("gpt-6.1-sol", network)).toBe("OpenAI couldn't be reached");
    expect(text("claude-opus-5-5", network)).toBe("Claude couldn't be reached");
    expect(text(undefined, network)).toBe("Claude couldn't be reached");
    const refused = { class: "overloaded", message: "agent executor error: generating and executing: Error 503, Message: The model is overloaded., Status: UNAVAILABLE" };
    expect(text("gemini-4-neon", refused)).toBe("Gemini's API failed");
    expect(text("gemini-4-neon", { class: "rate_limit", message: "Error 429" })).toBe("Gemini's rate limit was reached");
    expect(text("claude-opus-5-5", { class: "overloaded", message: "API Error: 529 Overloaded" })).toBe("Claude was overloaded");
  });

  test("a full context compacts, then restarts fresh; a refused resume restarts fresh once", () => {
    const full = failed({ endCause: "context_full" });
    const first = resume(decide(full, undefined, false, NOW, 0, 3));
    expect(first.mode).toBe("compact");
    expect(resume(decide(full, first, false, NOW, 0, 3)).mode).toBe("fresh");
    const r = refused("the session can't resume: its conversation is gone");
    const fresh = resume(decide(r, undefined, false, NOW, 0, 3));
    expect([fresh.mode, dueIn(fresh)]).toEqual(["fresh", 0]);
    expect(decide(r, fresh, false, NOW, 0, 3).kind).toBe("escalate");
  });

  test("a removed sign-in restarts fresh at once without using the budget; signed out again twice in a row escalates", () => {
    const d = failed({ endCause: "failed", error: { class: "signed_out", message: "The Google sign-in this agent ran on was removed." } });
    expect([d.kind, d.signature]).toEqual(["SignedOut", "SignedOut"]);
    const first = resume(decide(d, undefined, false, NOW, 0.5, 3));
    expect([first.mode, dueIn(first), first.count]).toEqual(["fresh", 0, 0]);
    const second = resume(decide(d, first, false, NOW, 0.5, 3));
    expect([second.count, second.streak]).toEqual([0, 2]);
    expect(decide(d, second, false, NOW, 0.5, 3)).toEqual({ kind: "escalate", why: "The Google sign-in this agent ran on was removed, again in a fresh thread" });
  });

  test("machineMoveNotice names lost machine-local tools/files and whether unpushed commits came along", () => {
    const unknown = machineMoveNotice("devbox", "hosted-runner", "fleetd/task-art", "unknown");
    expect(unknown).toContain("devbox");
    expect(unknown).toContain("hosted-runner");
    expect(unknown).toContain("devbox-only");
    expect(unknown).toContain("unpushed commits");
    expect(unknown).toContain("fleetd/task-art");

    const pushed = machineMoveNotice("devbox", "hosted-runner", "fleetd/task-art", "pushed");
    expect(pushed).toContain("were pushed to the remote and came along");
    expect(pushed).toContain("uncommitted files");

    const lost = machineMoveNotice("devbox", "hosted-runner", "fleetd/task-art", "unpushed_lost");
    expect(lost).toContain("Unpushed commits and uncommitted changes on devbox did not come along");

    const reader = machineMoveNotice("devbox", "hosted-runner", undefined, "unknown");
    expect(reader).toContain("Local scratch files");
  });

  test("staleThreadsOn finds only previous threads on the reconnecting machine that are no longer current", () => {
    const tasks = [
      // Moved from devbox to hosted-runner: old devbox thread must be stopped on reconnect.
      {
        threadRef: { machineId: "hosted-runner", threadId: "new-1" },
        previousThreads: [{ machineId: "devbox", threadId: "old-1" }],
      },
      // Still running on devbox (no move): must not be stopped.
      {
        threadRef: { machineId: "devbox", threadId: "live-2" },
        previousThreads: [],
      },
      // Moved from another machine: ignored when devbox reconnects.
      {
        threadRef: { machineId: "hosted-runner", threadId: "new-3" },
        previousThreads: [{ machineId: "other-box", threadId: "old-3" }],
      },
    ];
    expect(staleThreadsOn(tasks, "devbox")).toEqual([{ machineId: "devbox", threadId: "old-1" }]);
  });
});

describe("breaker", () => {
  test("three different agents dying within ten minutes open it; a quiet spell or a completion closes it", () => {
    const b = new Breakers();
    expect(b.death("m", "T1", 0)).toBeUndefined();
    expect(b.death("m", "T1", 1000)).toBeUndefined();
    expect(b.death("m", "T2", 2000)).toBeUndefined();
    expect(b.death("m", "T3", 3000)).toEqual({ taskIds: ["T1", "T2", "T3"], untilMs: 3000 + QUIET_MS });
    expect(b.hold("m", "T9")).toBe(true);
    expect(b.holds("m", "T9")).toBe(true);
    expect(b.quiet(3000 + QUIET_MS - 1)).toEqual([]);
    expect(b.quiet(3000 + QUIET_MS)).toEqual(["m"]);
    expect(b.close("m")).toEqual(["T9"]);
    expect(b.close("m")).toBeUndefined();
    expect(b.hold("m", "T9")).toBe(false);
  });
});

describe("duplicates", () => {
  const match = (id: string, strength: WorkMatch["strength"], extra: Partial<WorkMatch["item"]> = {}): WorkMatch => ({
    item: { id, title: "dark mode", kind: "task", keys: [], paths: [], since: "2026-10-17T10:00:00.000Z", state: "running", projectRef: { machineId: "lab-a", projectId: "shop" }, ...extra },
    strength,
    why: "3 shared words",
  });
  const refusal = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return e instanceof ToolError ? e.message : String(e);
    }
    return "passed";
  };

  test("exact and strong matches are refused until named; a person's claim never passes; weak ones are listed", () => {
    expect(refusal(() => judge([match("T3", "strong")], undefined, new Set()))).toBe(
      'Possible duplicate: T3 "dark mode" (running, bot shop): 3 shared words.',
    );
    expect(judge([match("T3", "strong")], ["T3"], new Set())).toEqual({ elsewhere: ['T3 "dark mode" (running, bot shop): 3 shared words'], overridden: ["T3"] });
    expect(refusal(() => judge([match("T3", "exact")], undefined, new Set(["T3"])))).toBe('Taken: T3 "dark mode" (running, bot shop): 3 shared words.');
    const human = match("C1", "exact", { kind: "claim", owner: { kind: "human_session", keyId: "k", label: "laptop" } });
    expect(refusal(() => judge([human], ["C1"], new Set()))).toBe(
      'Taken by a person: C1 "dark mode" (running, a person\'s session, laptop): 3 shared words. A person\'s claim can\'t be passed over with notDuplicateOf.',
    );
    expect(judge([match("T3", "weak", { taskId: "T3" })], undefined, new Set(["T3"])).elsewhere).toEqual([
      'T3 "dark mode" (running, bot shop, changes unknown): 3 shared words',
    ]);
    expect(forWriter([match("T3", "weak", { taskId: "T3" }), match("T4", "weak", { taskId: "T4" })], "T3")).toEqual([
      'T4 "dark mode" (running, bot shop): 3 shared words',
    ]);
  });
});

describe("ci waits", () => {

  test("a PR head is finished only once every check completed a while ago", () => {
    const checks = [{ name: "a", status: "completed", conclusion: "success", completedMs: 1000 }];
    expect(headRead("abcdef12", [], checks, 1000 + SETTLE_MS - 1)).toEqual({ kind: "running" });
    expect(headRead("abcdef12", ["in_progress"], checks, 1000 + SETTLE_MS)).toEqual({ kind: "running" });
    expect(headRead("abcdef12", ["completed"], [...checks, { name: "b", status: "completed", conclusion: "failure", completedMs: 900 }], 1000 + SETTLE_MS)).toEqual({
      kind: "finished",
      label: "abcdef1",
      failing: ["b"],
      total: 2,
    });
  });
});

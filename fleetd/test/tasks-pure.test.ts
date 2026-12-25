import { describe, expect, test } from "bun:test";
import { Breakers, QUIET_MS } from "../src/hub/tasks/breaker.ts";
import { headRead, SETTLE_MS } from "../src/hub/tasks/ci_wait.ts";
import { death, decide, refused, type Action } from "../src/hub/tasks/recovery.ts";
import { parseMs } from "../src/hub/store/time.ts";
import { codexFailure } from "../src/node/runner/host/codex_usage.ts";
import type { TaskRecovery } from "../src/shared/contracts.ts";

const NOW = 1_792_000_000_000;
const failed = (data: Record<string, unknown>, tool?: string) => death("thread.failed", data, "devbox", tool);
const resume = (a: Action): TaskRecovery => {
  if (a.kind !== "resume") throw new Error(`not resumed: ${JSON.stringify(a)}`);
  return a.recovery;
};
const dueIn = (r: TaskRecovery) => (parseMs(r.nextAt as string) as number) - NOW;

describe("recovery", () => {
  test("Codex stream disconnects wait for OpenAI, using no recoveries", () => {
    for (const message of [
      "[other] stream disconnected before completion: request_timeout: stream error: stream disconnected before completion: stream closed before response.completed",
      "stream disconnected before completion",
      "request_timeout",
      "stream closed before response.completed",
      "stream disconnected before completion: idle timeout waiting for SSE",
    ]) {
      const error = codexFailure({ message, codexErrorInfo: "other" }, false, NOW);
      const disconnected = failed({ error, endCause: "failed" });
      expect(error.class).toBe("network");
      expect(resume(decide(disconnected, undefined, false, NOW, 0, 1))).toMatchObject({ count: 0, streak: 1 });
    }
  });

  test("a Codex stream wrapper alone does not make permanent failures recoverable", () => {
    for (const reason of ["invalid_api_key", "insufficient_quota", "usage_limit_reached", "invalid_request_error"]) {
      const error = codexFailure({ message: `stream disconnected before completion: ${reason}` }, false, NOW);
      expect(decide(failed({ error }), undefined, false, NOW, 0, 3).kind).toBe("escalate");
    }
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

describe("ci waits", () => {

  test("a PR head is finished only once every check completed a while ago", () => {
    const checks = [{ name: "a", status: "completed", conclusion: "success", completedMs: 1000 }];
    expect(headRead("abcdef12", [], checks, 1000 + SETTLE_MS - 1)).toEqual({ kind: "running", done: 1, total: 1 });
    expect(headRead("abcdef12", ["in_progress"], checks, 1000 + SETTLE_MS)).toEqual({ kind: "running", done: 1, total: 1 });
    // While they run: how many of its checks are done, for the apps; none yet, nothing to count.
    expect(headRead("abcdef12", ["in_progress"], [...checks, { name: "b", status: "in_progress" }], 1000)).toEqual({ kind: "running", done: 1, total: 2 });
    expect(headRead("abcdef12", ["queued"], [], 1000)).toEqual({ kind: "running" });
    expect(headRead("abcdef12", ["completed"], [...checks, { name: "b", status: "completed", conclusion: "failure", completedMs: 900 }], 1000 + SETTLE_MS)).toEqual({
      kind: "finished",
      label: "abcdef1",
      failing: ["b"],
      total: 2,
    });
  });
});

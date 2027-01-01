// The session host's failure classification (crates/fleetd/src/node/runner/claude/failure.rs tests) and its time spans
// (spans.rs tests): recorded runs land in their class with claude's words, resets come from the structured event first
// and the texts second, and a run's spans tile its wall time.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, evidence as make, gatewayLimit, timestamp, type FailureEvidence } from "../../src/node/runner/host/failure.ts";
import { START_TIMEOUT_MS } from "../../src/node/runner/host.ts";
import { LIST_MS } from "../../src/node/runner/host/gemini_relay.ts";
import { failureEnd, isModelRefused } from "../../src/node/sessions/state.ts";
import { decode } from "../../src/node/runner/host/protocol.ts";

/** 2026-10-18T10:00:00Z, before every reset in the fixtures. */
const NOW = 1_792_317_600_000;
const MIN = 60_000;
const iso = timestamp;

/** The evidence a runner collects from one recorded run, as the mapper does: the synthetic assistant error, the
 * session's latest rate_limit_event, the result (or the exit without one), and stderr. */
function evidence(fixture: string): FailureEvidence {
  const file = fixture.endsWith(".jsonl") ? fixture : `claude-2.1.302-${fixture}.jsonl`;
  const e = make({ nowMs: NOW });
  let result = false;
  let assistantText = "";
  let exit: FailureEvidence["exit"];
  for (const raw of readFileSync(join(import.meta.dir, "../fixtures/runner", file), "utf8").split("\n").filter(Boolean)) {
    const rec = JSON.parse(raw);
    if (rec.dir === "stderr") e.stderr += rec.raw;
    else if (rec.dir === "meta" && rec.msg.exit !== undefined) {
      if (rec.msg.signal !== undefined && rec.msg.signal !== null && rec.msg.signal !== "SIGKILL") throw new Error(`signal ${rec.msg.signal}`);
      exit = { code: typeof rec.msg.exit === "number" ? rec.msg.exit : null, signal: rec.msg.signal === "SIGKILL" ? 9 : null, stderr_tail: "" };
    } else if (rec.dir === "out") {
      const line = decode(rec.msg)!;
      if (line.type === "assistant" && line.error !== undefined) {
        e.assistantError = line.error;
        e.apiErrorStatus = line.api_error_status;
        for (const b of line.message.content) if (b.type === "text") assistantText += b.text;
      } else if (line.type === "rate_limit_event") {
        const i = line.rate_limit_info;
        e.rateLimit = { status: i.status, resets_at: i.resetsAt ?? null, limit_type: i.rateLimitType ?? null, utilization: i.utilization ?? null };
      } else if (line.type === "result") {
        result = true;
        e.isError = line.is_error;
        e.text = line.result ?? "";
        e.terminalReason = line.terminal_reason;
        e.startupFailureReason = line.startup_failure_reason;
        e.apiErrorStatus = line.api_error_status ?? e.apiErrorStatus;
      }
    }
  }
  if (!e.text) e.text = assistantText;
  if (!result) e.exit = exit;
  return e;
}

/** A real pause, 2026-10-25 22:40 UTC: every agent behind a CLIProxyAPI gateway failed with this one text. It names no
 * reset; it is the proxy resting its credentials after a 429, so the hub checks again from a minute on. */

/** 2026-11-12 00:17 UTC: the gateway named the reset, and claude tagged the gateway's model as one it doesn't know.
 * Classed invalid_request then, so 3 writers and 16 reviewers failed for good instead of parking. */
test("a proxy cooldown that names its reset is a rate limit until then, whatever claude says of the model", () => {
  const e = evidence("claude-2.1.310-proxy-cooldown-429.jsonl");
  e.text =
    "API Error: Request rejected (429) · All credentials for model claude-fable-5-2 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 4m15s)";
  e.stderr = '[claude-code:unrecognized_model] {"model":"claude-fable-5-2","query_source":"sdk"}\n';
  const f = classify(e)!;
  expect([f.class, f.resetAt, f.model]).toEqual(["rate_limit", iso(NOW + 4 * MIN + 15_000), "claude-fable-5-2"]);
  // The same without status or assistant error, as only the text says it.
  const bare = classify(make({ isError: true, text: e.text, stderr: e.stderr, nowMs: NOW }))!;
  expect([bare.class, bare.resetAt]).toEqual(["rate_limit", iso(NOW + 4 * MIN + 15_000)]);
});

test("auth_unavailable distinguishes the provider's failure from the gateway's own 503", () => {
  const failure = (cause: string) => classify(make({
    isError: true,
    text: `503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5; last upstream error: ${cause})`,
  }))!;
  expect(failure("read: connection reset by peer").class).toBe("network");
  expect(failure("dial tcp: i/o timeout").class).toBe("network");
  expect(failure("HTTP 502 Bad Gateway").class).toBe("overloaded");
  expect(failure("504 Gateway Timeout").class).toBe("overloaded");
  expect(failure("HTTP 503: rate_limit_error").class).toBe("rate_limit");
  expect(failure("401 invalid credentials").class).toBe("pool_exhausted");
});

test("auth_unavailable with an upstream rate or usage limit classifies as that limit, not pool_exhausted", () => {
  const rateText =
    "503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5; last upstream error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.)";
  expect(gatewayLimit(rateText, NOW)).toEqual({ class: "rate_limit", model: "claude-opus-5-5" });
  const rateFailure = classify(
    make({
      isError: true,
      apiErrorStatus: 503,
      text: rateText,
      stderr: '[claude-code:unrecognized_model] {"model":"claude-opus-5-5","query_source":"sdk"}\n',
      nowMs: NOW,
    }),
  )!;
  expect([rateFailure.class, rateFailure.resetAt, rateFailure.model]).toEqual(["rate_limit", undefined, "claude-opus-5-5"]);

  const usageText =
    "503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5; last upstream error: You've hit your usage limit · resets 4pm (UTC))";
  expect(gatewayLimit(usageText, NOW)).toEqual({
    class: "usage_limit",
    resetMs: Date.parse("2026-10-18T16:00:00.000Z"),
    model: "claude-opus-5-5",
  });
  const usageFailure = classify(make({ isError: true, apiErrorStatus: 503, text: usageText, nowMs: NOW }))!;
  expect([usageFailure.class, usageFailure.resetAt, usageFailure.model]).toEqual([
    "usage_limit",
    "2026-10-18T16:00:00.000Z",
    "claude-opus-5-5",
  ]);

  const cooldownText =
    "503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5; last upstream error: All credentials for model claude-opus-5-5 are cooling down (reset after 4m15s))";
  expect(gatewayLimit(cooldownText, NOW)).toEqual({
    class: "rate_limit",
    resetMs: NOW + 4 * MIN + 15_000,
    model: "claude-opus-5-5",
  });

  const http429Text =
    "503 auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5; last upstream error: HTTP 429 Too Many Requests)";
  expect(gatewayLimit(http429Text, NOW)).toEqual({ class: "rate_limit", model: "claude-opus-5-5" });

  // Without an upstream error, auth_unavailable stays pool_exhausted with no refused model,
  // even when claude tags the model unknown, so it parks/rechecks instead of falling back and flagging profiles refused.
  const poolText = "503 auth_unavailable: no auth available (providers=claude, model=claude-sonnet-5-5)";
  expect(gatewayLimit(poolText, NOW)).toEqual({ class: "pool_exhausted" });
  const poolFailure = classify(
    make({
      isError: true,
      apiErrorStatus: 503,
      text: poolText,
      stderr: '[claude-code:unrecognized_model] {"model":"claude-sonnet-5-5","query_source":"sdk"}\n',
      nowMs: NOW,
    }),
  )!;
  expect([poolFailure.class, poolFailure.resetAt, poolFailure.model]).toEqual(["pool_exhausted", undefined, undefined]);
  expect(isModelRefused(poolFailure, "claude-sonnet-5-5")).toBe(false);
  // Even if a pool_exhausted auth_unavailable carried a model, isModelRefused only counts unknown-provider refusals.
  expect(isModelRefused({ ...poolFailure, model: "claude-sonnet-5-5" }, "claude-sonnet-5-5")).toBe(false);

  const poolResetText = "503 auth_unavailable: no auth available (providers=claude, model=claude-sonnet-5-5) (reset after 5m)";
  expect(gatewayLimit(poolResetText, NOW)).toEqual({
    class: "pool_exhausted",
    resetMs: NOW + 5 * MIN,
  });

  // unknown provider + claude's unrecognized_model tag still turns into invalid_request, and both forms trigger model refusal.
  const unknownProvider = classify(
    make({
      isError: true,
      text: "unknown provider for model claude-nope-1",
      stderr: '[claude-code:unrecognized_model] {"model":"claude-nope-1","query_source":"sdk"}\n',
      nowMs: NOW,
    }),
  )!;
  expect([unknownProvider.class, unknownProvider.model]).toEqual(["invalid_request", "claude-nope-1"]);
  expect(isModelRefused(unknownProvider, "claude-nope-1")).toBe(true);

  const unknownProviderPool = classify(
    make({
      isError: true,
      text: "API Error: 400 unknown provider for model claude-nope-1",
      nowMs: NOW,
    }),
  )!;
  expect([unknownProviderPool.class, unknownProviderPool.model]).toEqual(["pool_exhausted", "claude-nope-1"]);
  expect(isModelRefused(unknownProviderPool, "claude-nope-1")).toBe(true);
});

/** The hub's limit table (gateway texts, cooldown, the CLI's epoch suffix); a text with no reset names none. */

test("a process killed by SIGKILL says it may have run out of memory, and any other signal doesn't", () => {
  const e = evidence("sigkill-mid-tool");
  expect(e.exit?.signal).toBe(9);
  expect(classify(e)!.message).toContain("was killed by SIGKILL before the run finished, as the kernel does when its computer runs out of memory");
  expect(classify({ ...e, exit: { code: null, signal: 15, stderr_tail: "" } })!.message).toMatch(/was killed by SIGTERM before the run finished(?!, as)/);
});

// The two command-line tools' own words, as they gave up on a stand-in that closed every answer halfway (24 Dec 2026):
// classed `other`, each ended the agent's task at once.
test("an answer that stops halfway each time is the network's, in claude's words and in Grok's", () => {
  for (const text of [
    "API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request. Response: content-type event-stream, body is an event stream",
    "Internal error: Agent stopped retrying: Agent turn stopped after repeated resume attempts made no progress",
    // Grok's for one that went silent partway each time.
    "Internal error: terminated",
  ])
    expect(classify(make({ isError: true, text, nowMs: NOW }))?.class).toBe("network");
});

test("a Gemini endpoint that hangs while asked for its models is given up on well before the node gives up on the launch", () => {
  expect(LIST_MS).toBeLessThanOrEqual(START_TIMEOUT_MS / 2);
});

test("a context that refills right after each compaction is a full context, not a rate limit", () => {
  // 2026-12-26 16:58 UTC: the agent was parked as at a limit, and its model counted as limited.
  const text =
    "Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. A file being read or a tool output is likely too large for the context window. Try reading in smaller chunks, or use /clear to start fresh.";
  const failure = classify(make({ isError: true, assistantError: "invalid_request", terminalReason: "rapid_refill_breaker", text, nowMs: NOW }))!;
  expect(failure.class).toBe("invalid_request");
  expect(failureEnd(failure)).toBe("context_full");
});

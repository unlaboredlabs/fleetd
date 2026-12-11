import { describe, expect, test } from "bun:test";
import { idleReapLimitMs, LEAD_IDLE_REAP_MS, shouldAsyncHostedStart } from "../src/node/sessions/state.ts";

describe("lead cold start optimizations", () => {
  test("hosted sessions without a live process always start asynchronously (including sleeping boxes)", () => {
    expect(shouldAsyncHostedStart(false, true)).toBe(true);
    expect(shouldAsyncHostedStart(true, true)).toBe(false);
    expect(shouldAsyncHostedStart(false, false)).toBe(false);
  });

  test("local lead and assistant processes stay warm for 1h while hosted and worker sessions keep the default", () => {
    const defaultMs = 600_000;
    expect(idleReapLimitMs(undefined, defaultMs, false, "lead")).toBe(LEAD_IDLE_REAP_MS);
    expect(idleReapLimitMs(undefined, defaultMs, false, "assistant")).toBe(LEAD_IDLE_REAP_MS);
    expect(idleReapLimitMs(undefined, defaultMs, false, "worker")).toBe(defaultMs);
    expect(idleReapLimitMs(undefined, defaultMs, true, "lead")).toBe(defaultMs);
    expect(idleReapLimitMs(30_000, defaultMs, false, "lead")).toBe(30_000);
  });
});

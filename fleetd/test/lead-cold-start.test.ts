import { describe, expect, test } from "bun:test";
import { configFor } from "../src/node/sessions/index.ts";
import { idleReapLimitMs, LEAD_IDLE_REAP_MS } from "../src/node/sessions/state.ts";

describe("lead cold start optimizations", () => {
  test("production configFor() gives local leads and assistants a 1h idle reap limit while workers and hosted sessions keep 10m", () => {
    const cfg = configFor("/tmp/x", "/tmp/x", ["fleetd"]);
    const defaultMs = cfg.idleReapMs ?? 600_000;
    expect(idleReapLimitMs(cfg.idleReapMs, defaultMs, false, "lead")).toBe(LEAD_IDLE_REAP_MS);
    expect(idleReapLimitMs(cfg.idleReapMs, defaultMs, false, "assistant")).toBe(LEAD_IDLE_REAP_MS);
    expect(idleReapLimitMs(cfg.idleReapMs, defaultMs, false, "worker")).toBe(defaultMs);
    expect(idleReapLimitMs(cfg.idleReapMs, defaultMs, true, "lead")).toBe(defaultMs);
    expect(idleReapLimitMs(undefined, 600_000, false, "lead")).toBe(LEAD_IDLE_REAP_MS);
    expect(idleReapLimitMs(30_000, 600_000, false, "lead")).toBe(30_000);
  });
});

import { describe, expect, it } from "vitest";
import type { UsageStatus } from "../../../shared/contracts/contracts";
import { accountPauses } from "./claudeModel";

const now = Date.parse("2026-12-24T12:00:00Z");
const on = (breaker: UsageStatus["breaker"]): UsageStatus[] => [
  { machineId: "devbox", login: "subscription", breaker: { state: "closed" }, parked: { leads: 0, tasks: 0 }, lastEvents: [], accounts: [{ account: { kind: "hub" }, breaker, parked: { leads: 1, tasks: 0 } }] },
];

describe("accountPauses", () => {
  it("says a key's limit that resets, and leaves a key only a person can fix to its failed test", () => {
    expect(accountPauses({ kind: "hub" }, on({ state: "open", message: "usage limit reached" }), now)).toHaveLength(1);
    expect(accountPauses({ kind: "hub" }, on({ state: "open", message: "Claude key is out of credit", stop: { why: "credit", provider: "claude", line: "Claude key is out of credit" } }), now)).toEqual([]);
  });
});

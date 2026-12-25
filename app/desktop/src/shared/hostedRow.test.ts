import { describe, expect, it } from "vitest";
import { hostedRow } from "./hostedRow";

const NOW = Date.UTC(2031, 4, 6, 9, 0);
const row = (freeAt?: string) =>
  hostedRow(
    { provider: "boat", connected: true, limit: 25, running: 0, trouble: { what: "start", reason: "limit", message: "at capacity", ...(freeAt === undefined ? {} : { freeAt }) } },
    undefined,
    undefined,
    "UTC",
    NOW,
  );

describe("fleetd's computers out of starts", () => {
  it("names the earliest they start more, not a time they start", () => {
    expect(row("2031-05-06T09:35:00.000Z").line).toMatch(/^fleetd's computers can't start more before 0?9:35(\sAM)?$/u);
  });
  it("names no time once it has gone by, or when none is known", () => {
    expect(row("2031-05-06T08:58:00.000Z").line).toBe("fleetd's computers can't start more right now");
    expect(row().line).toBe("fleetd's computers can't start more right now");
  });
});

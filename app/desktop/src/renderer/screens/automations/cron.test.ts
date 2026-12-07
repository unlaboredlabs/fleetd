import { describe, expect, it } from "vitest";
import { describeCron } from "./cron";

const text = (cron: string, tz = "") => {
  const r = describeCron(cron, tz);
  return r.ok ? r.text : `error: ${r.error}`;
};

describe("describeCron", () => {
  it("reads both day fields as either one, as cron runs them", () => {
    expect(text("0 9 1 * 1")).toBe("At 09:00, on day 1 of the month or on Monday");
  });

  it("takes 7 as Sunday", () => {
    expect(text("0 9 * * 7")).toBe("At 09:00, on Sunday");
  });
});

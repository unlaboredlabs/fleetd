import { expect, it } from "vitest";
import type { Automation } from "../../../shared/contracts";
import { usageWord, watchLine } from "./watchModel";

const day = (lastDay: Automation["lastDay"]) => usageWord({ lastDay } as Automation);

it("never makes up a cost for looks whose endpoint publishes no price", () => {
  expect(day({ runs: 3, spoke: 0, costUsd: 0.42 })).toBe("$0.42 in 24 h");
  expect(day({ runs: 3, spoke: 0, costUsd: 0, noPrice: true })).toBe("No price");
  expect(day({ runs: 3, spoke: 0, costUsd: 0.42, noPrice: true })).toBe("$0.42+ in 24 h");
});

it("shows a daily watcher's time zone only when it differs from this device's zone", () => {
  const daily = { watch: { kind: "other", every: "day" }, schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" } } as Automation;
  expect(watchLine(daily, "Europe/Amsterdam")).toBe("Daily at 09:00 · Not looked yet");
  expect(watchLine(daily, "UTC")).toBe("Daily at 09:00 (Europe/Amsterdam) · Not looked yet");
  const hourly = { watch: { kind: "other", every: "hour" }, schedule: { cron: "0 * * * *", tz: "Europe/Amsterdam" } } as Automation;
  expect(watchLine(hourly, "UTC")).toBe("Hourly · Not looked yet");
});

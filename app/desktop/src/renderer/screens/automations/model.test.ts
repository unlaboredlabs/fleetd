import { expect, it } from "vitest";
import type { Automation } from "../../../shared/contracts";
import { describeCron } from "./cron";
import { onceLine, triggersLine } from "./model";

const automation = (schedule: Automation["schedule"], webhook = false): Automation =>
  ({ automationId: "a1", name: "Reminder", prompt: "p", schedule, webhook, paused: false }) as Automation;

it("shows the schedule's time zone only when it differs from the device's zone", () => {
  expect(describeCron("0 9 * * 1-5", "Europe/Amsterdam", "Europe/Amsterdam")).toEqual({
    ok: true,
    text: "At 09:00, Monday to Friday",
  });
  expect(describeCron("0 9 * * 1-5", "Europe/Amsterdam", "UTC")).toEqual({
    ok: true,
    text: "At 09:00, Monday to Friday (Europe/Amsterdam)",
  });

  expect(onceLine("2026-11-03T18:00", "Europe/Amsterdam", "Europe/Amsterdam")).toBe("Once, Tue 3 Nov 2026 at 18:00");
  expect(onceLine("2026-11-03T18:00", "Europe/Amsterdam", "UTC")).toBe("Once, Tue 3 Nov 2026 at 18:00 (Europe/Amsterdam)");

  const recurring = automation({ cron: "0 9 * * 1", tz: "Europe/Amsterdam" });
  expect(triggersLine(recurring, "Europe/Amsterdam")).toBe("At 09:00, on Monday");
  expect(triggersLine(recurring, "UTC")).toBe("At 09:00, on Monday (Europe/Amsterdam)");

  const once = automation({ at: "2026-11-03T18:00", tz: "America/New_York" });
  expect(triggersLine(once, "America/New_York")).toBe("Once, Tue 3 Nov 2026 at 18:00");
  expect(triggersLine(once, "Europe/Amsterdam")).toBe("Once, Tue 3 Nov 2026 at 18:00 (America/New_York)");
});

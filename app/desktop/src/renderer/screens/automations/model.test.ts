import { describe, expect, it } from "vitest";
import type { Automation } from "../../../shared/contracts";
import {
  draftOf,
  problems,
  updateInput,
} from "./model";
import { watchLine } from "./watchModel";

const project = { machineId: "devbox", projectId: "storefront" };
const nightly: Automation = {
  automationId: "au_k3Jd8sQp2xYz",
  projectRef: project,
  name: "Dependency check",
  prompt: "Check the dependencies for updates.",
  schedule: { cron: "0 9 * * 1-5", tz: "Europe/Berlin" },
  webhook: false,
  paused: false,
  nextRunAt: "2026-10-19T07:00:00.000Z",
  createdBy: "human",
  createdAt: "2026-10-17T10:00:00.000Z",
  updatedAt: "2026-10-17T10:00:00.000Z",
};

describe("the automation editor", () => {
  it("sends an edit's changes only, and taking the schedule off as removeSchedule", () => {
    const d = draftOf(nightly, "UTC");
    expect(updateInput(nightly, d)).toBeNull();
    expect(updateInput(nightly, { ...d, cron: "0 10 * * 1-5" })).toEqual({
      automationId: nightly.automationId,
      schedule: { cron: "0 10 * * 1-5", tz: "Europe/Berlin" },
    });
    expect(updateInput(nightly, { ...d, scheduled: false, webhook: true })).toEqual({
      automationId: nightly.automationId,
      removeSchedule: true,
      webhook: true,
    });
  });
});

describe("a one-time automation (a reminder)", () => {
  const reminder: Automation = {
    ...nightly,
    automationId: "au_r3m1nd3rXyz",
    name: "Call mom",
    schedule: { at: "2026-11-03T18:00", tz: "Europe/Berlin" },
    nextRunAt: "2026-11-03T17:00:00.000Z",
  };

  it("edits its time, not a cron, and sends a new one only when it changed", () => {
    const d = draftOf(reminder, "UTC");
    expect(d.at).toBe("2026-11-03T18:00");
    expect(problems(d)).toEqual({});
    expect(updateInput(reminder, d)).toBeNull();
    expect(updateInput(reminder, { ...d, at: "2026-11-04T09:30" })).toEqual({
      automationId: reminder.automationId,
      schedule: { at: "2026-11-04T09:30", tz: "Europe/Berlin" },
    });
    expect(problems({ ...d, at: "tomorrow" }).cron).toBe("Give a date and time.");
  });
});

describe("a watcher's row", () => {
  it("says how often and its last day's cost, never a profile an older app saved on it", () => {
    const sentry: Automation = { ...nightly, watch: { kind: "other", every: "hour", profile: "medium" }, lastDay: { runs: 24, spoke: 0, costUsd: 0.86 } };
    expect(watchLine(sentry)).toBe("Hourly · $0.86 in 24 h");
  });
});

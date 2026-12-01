// The workspace picker's words (WorkspaceRow.tsx, from shared/workspaces.ts), the same as the cloud's web picker.
import { expect, it } from "vitest";
import { ago, workspaceFacts } from "./WorkspaceRow";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const MIN = 60_000;

it("ago: minutes, hours, yesterday, days, weeks, months", () => {
  expect([0, 5 * MIN, 60 * MIN, 3 * 60 * MIN, 30 * 60 * MIN, 3 * 1440 * MIN, 15 * 1440 * MIN, 65 * 1440 * MIN].map((d) => ago(NOW - d, NOW))).toEqual([
    "just now",
    "5 min ago",
    "1 hour ago",
    "3 hours ago",
    "yesterday",
    "3 days ago",
    "2 weeks ago",
    "2 months ago",
  ]);
});

it("facts: what's in it, who's in it, then when used, else when made or joined", () => {
  expect(workspaceFacts({ bots: 0, people: 1, joinedMs: NOW - 2 * 60 * MIN, made: true }, NOW)).toBe("New, empty · Just you · Made 2 hours ago");
  expect(workspaceFacts({ bots: 1, people: 3, usedMs: NOW - 10 * MIN, joinedMs: 0 }, NOW)).toBe("1 bot · 3 people · Used 10 min ago");
  expect(workspaceFacts({ bots: 5, joinedMs: NOW - 1440 * MIN }, NOW)).toBe("5 bots · Joined yesterday");
  expect(workspaceFacts({}, NOW)).toBe("");
});

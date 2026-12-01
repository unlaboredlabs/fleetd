// The workspace pickers' words (workspaces.ts): the same as fleetd cloud's web picker (src/web/pick.ts `ago`, `facts`,
// `ordered`), the one preselected, and GET /accounts/v1/team's answer read leniently.
import { describe, expect, it } from "vitest";
import { ago, orderedWorkspaces, preselected, readTeamInfo, workspaceFacts } from "./workspaces";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const MIN = 60_000;
const DAY = 1440 * MIN;

describe("workspace pickers", () => {
  it("ago: as the web picker says it, up to years", () => {
    const at = [0, 90_000, 5 * MIN, 60 * MIN, 3 * 60 * MIN, 30 * 60 * MIN, 3 * DAY, 8 * DAY, 13 * DAY, 14 * DAY, 59 * DAY, 65 * DAY, 364 * DAY, 365 * DAY, 800 * DAY];
    expect(at.map((d) => ago(NOW - d, NOW))).toEqual([
      "just now",
      "just now",
      "5 min ago",
      "1 hour ago",
      "3 hours ago",
      "yesterday",
      "3 days ago",
      "8 days ago",
      "13 days ago",
      "2 weeks ago",
      "8 weeks ago",
      "2 months ago",
      "12 months ago",
      "1 year ago",
      "2 years ago",
    ]);
    // A clock behind the cloud's never says "in".
    expect(ago(NOW + 5 * MIN, NOW)).toBe("just now");
  });

  it("facts: what's in it, who's in it, then when used, else when made or joined", () => {
    expect(workspaceFacts({ bots: 0, people: 1, joinedMs: NOW - 2 * 60 * MIN, made: true }, NOW)).toBe("New, empty · Just you · Made 2 hours ago");
    expect(workspaceFacts({ bots: 1, people: 3, usedMs: NOW - 10 * MIN, joinedMs: 0 }, NOW)).toBe("1 bot · 3 people · Used 10 min ago");
    expect(workspaceFacts({ bots: 5, people: 0, joinedMs: NOW - DAY }, NOW)).toBe("5 bots · Just you · Joined yesterday");
    expect(workspaceFacts({}, NOW)).toBe("");
  });

  it("the order: used last first, then never used with bots before empty, the one joined first, then by name", () => {
    const list = [
      { name: "empty", bots: 0, joinedMs: 1 },
      { name: "b", bots: 2, joinedMs: 5 },
      { name: "a", bots: 2, joinedMs: 5 },
      { name: "used long ago", bots: 0, usedMs: 10 },
      { name: "old", bots: 1, joinedMs: 2 },
      { name: "used now", bots: 3, usedMs: 99 },
    ];
    const sorted = orderedWorkspaces(list);
    expect(sorted.map((w) => w.name)).toEqual(["used now", "used long ago", "old", "a", "b", "empty"]);
    // A copy: the list given stays as it was.
    expect(list[0]?.name).toBe("empty");
    expect(preselected(sorted, (w) => w.name === "old")?.name).toBe("old");
    expect(preselected(sorted, () => false)?.name).toBe("used now");
    expect(preselected([], () => true)).toBeUndefined();
  });

  it("reads the team's answer, leaving out what's odd or missing", () => {
    expect(readTeamInfo({ name: "weishang", address: "weishang.fleetd.dev", canRename: true, bots: 4, people: 1, usedMs: 5, joinedMs: 1, made: true })).toEqual({
      name: "weishang",
      address: "weishang.fleetd.dev",
      bots: 4,
      people: 1,
      usedMs: 5,
      joinedMs: 1,
      made: true,
    });
    // An older cloud: the name alone.
    expect(readTeamInfo({ name: "acme" })).toEqual({ name: "acme" });
    expect(readTeamInfo({ name: "acme", bots: -1, people: 1.5, usedMs: "x", made: "yes", address: "" })).toEqual({ name: "acme" });
    expect(readTeamInfo({ name: "" })).toBeNull();
    expect(readTeamInfo(null)).toBeNull();
    expect(readTeamInfo("acme")).toBeNull();
  });
});

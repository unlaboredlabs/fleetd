// The page's first script (first.ts): which first load a session's answer picks, the team whose socket it opens, and
// the names it shares with the rest of the page without importing them.
import { describe, expect, it } from "vitest";
import { opensApp } from "./first";

describe("the page's first script", () => {
  it("opens the app for a signed-in person with a team and nothing to answer first, the gate otherwise", () => {
    const team = { id: "t1", name: "acme", url: "https://acme.fleetd.dev" };
    expect(opensApp(200, { email: "a@b.c", teams: [team] })).toBe(true);
    expect(opensApp(200, { email: "a@b.c", teams: [team], invitations: [] })).toBe(true);
    expect(opensApp(200, { email: "a@b.c", teams: [team], invitations: [{ name: "side" }] })).toBe(false);
    expect(opensApp(200, { email: "a@b.c", teams: [] })).toBe(false);
    expect(opensApp(401, null)).toBe(false);
    expect(opensApp(500, { teams: [team] })).toBe(false);
  });
});

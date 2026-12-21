// The page's first script (first.ts): which first load a session's answer picks, the team whose socket it opens, and
// the names it shares with the rest of the page without importing them.
import { describe, expect, it } from "vitest";
import { CACHE_DB_NAME, CACHE_INDEX_KEY, CACHE_STORE_NAME } from "./cache";
import { CACHE_DB_NAME as FIRST_DB, CACHE_INDEX_KEY as FIRST_INDEX, CACHE_STORE_NAME as FIRST_STORE, opensApp } from "./first";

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

  it("matches cache.ts's IndexedDB and storage names without importing it", () => {
    expect(FIRST_INDEX).toBe(CACHE_INDEX_KEY);
    expect(FIRST_DB).toBe(CACHE_DB_NAME);
    expect(FIRST_STORE).toBe(CACHE_STORE_NAME);
  });
});

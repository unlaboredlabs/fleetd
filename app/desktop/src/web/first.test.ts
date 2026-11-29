// The page's first script (first.ts): which first load a session's answer picks, the team whose socket it opens, and
// the names it shares with the rest of the page without importing them.
import { describe, expect, it } from "vitest";
import { keepSession, webCache } from "./cache";
import { earlySocketUrl, firstTeam, KEPT_SESSION_KEY, opensApp } from "./first";
import { socketUrl } from "./shell";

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

  it("opens the first team's socket where the app's hub dials it", () => {
    expect(firstTeam({ teams: [{ id: "3f2b9c1e-0000-4000-8000-000000000001" }, { id: "t2" }] })).toBe("3f2b9c1e-0000-4000-8000-000000000001");
    expect(firstTeam({ teams: [] })).toBeNull();
    expect(firstTeam(null)).toBeNull();
    for (const id of ["3f2b9c1e-0000-4000-8000-000000000001", "a b/c"]) expect(earlySocketUrl("https://app.fleetd.dev", id)).toBe(socketUrl("https://app.fleetd.dev", id));
  });

  it("reads the account where cache.ts keeps it", () => {
    const stored = new Map<string, string>();
    const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k), key: (i: number) => [...stored.keys()][i] ?? null, get length() { return stored.size; } };
    webCache(storage, "a@b.c", ["t1"]);
    keepSession(storage, { email: "a@b.c", teams: [{ id: "t1", name: "acme", url: "https://acme.fleetd.dev" }] });
    expect(firstTeam(JSON.parse(stored.get(KEPT_SESSION_KEY) ?? "null"))).toBe("t1");
  });
});

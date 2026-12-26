// The page's first script (first.ts): which first load a session's answer picks, the team whose socket it opens, and
// the names it shares with the rest of the page without importing them.
import { describe, expect, it } from "vitest";
import { CACHE_DB_NAME, CACHE_INDEX_KEY, CACHE_STORE_NAME, keepSession, keptSession, webCache } from "./cache";
import { CACHE_DB_NAME as FIRST_DB, CACHE_INDEX_KEY as FIRST_INDEX, CACHE_STORE_NAME as FIRST_STORE, carriedMark, KEPT_SESSION_KEY, keptUnder, opensApp } from "./first";
import { markOf } from "./session";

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

  it("starts from the kept account only under the sign-in the browser still carries, as the page does", () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k), key: (i: number) => [...kept.keys()][i] ?? null, length: 0 };
    const lea = { email: "lea@example.com", teams: [{ id: "t1", name: "acme", url: "https://acme.fleetd.dev" }] };
    const jar = ["", "theme=dark", "__Host-fleetd_web_mark=word-a", "theme=dark; __Host-fleetd_web_mark=word-a; x=1", "fleetd_web_mark=word-a", "theme=dark; __Host-fleetd_web_mark=", " __Host-fleetd_web_mark = word-b ", "not_fleetd_web_mark=word-a"];
    for (const cookies of jar) expect(carriedMark(cookies)).toBe(markOf(cookies));
    // Kept under a sign-in's word, then by a cloud that sets none: this script takes the kept account exactly when
    // main.tsx starts from it, so it opens no socket, reads no kept chats and loads no app for a sign-in that is gone
    // or another's.
    webCache(storage, lea.email, ["t1"]);
    for (const account of [{ ...lea, mark: "word-a" }, lea]) {
      keepSession(storage, account);
      for (const cookies of jar) expect(keptUnder(storage.getItem(KEPT_SESSION_KEY), cookies) !== null).toBe(keptSession(storage, markOf(cookies)) !== null);
    }
    expect(keptUnder(JSON.stringify({ ...lea, mark: "word-a" }), "__Host-fleetd_web_mark=word-a")).toEqual({ ...lea, mark: "word-a" });
    expect(keptUnder(JSON.stringify({ ...lea, mark: "word-a" }), "__Host-fleetd_web_mark=word-b")).toBeNull();
    expect(keptUnder(JSON.stringify({ ...lea, mark: "word-a" }), "")).toBeNull();
    expect(keptUnder(null, "")).toBeNull();
    expect(keptUnder("{", "")).toBeNull();
  });
});

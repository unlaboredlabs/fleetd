// Where Move to the cloud can go (destinations.ts), read with the keys the app already holds: each workspace's facts
// and whether it takes a move now, from the cloud's answers; a key it no longer takes said as signed out; an older
// cloud without the check judged by its bot count, else by the move sign-in's list.
import { describe, expect, it } from "vitest";
import { moveTarget, moveTargets, workspaceChoices } from "./destinations";
import type { KeyedTeam } from "./invites";

type Route = { status: number; body?: unknown } | "cut";
const fetchOf =
  (routes: Record<string, Record<string, Route>>) =>
  (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const auth = (init.headers as Record<string, string>).authorization;
    const r = routes[u.host]?.[u.pathname] ?? { status: 404, body: { code: "not_found", message: "No such route." } };
    if (auth !== `Bearer key-${u.host}`) throw new Error(`wrong key for ${u.host}`);
    if (r === "cut") return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } }));
  };
const team = (host: string): KeyedTeam => ({ origin: `https://${host}`, key: `key-${host}`, name: host.split(".")[0] ?? host });
const info = (body: Record<string, unknown>) => ({ status: 200, body });
const check = (body: Record<string, unknown>) => ({ status: 200, body });

describe("Move to the cloud's destinations", () => {
  it("an empty workspace takes the move, with its room; one with data, another move or another owner's says which", async () => {
    const fetch = fetchOf({
      "a.fleetd.dev": { "/accounts/v1/team": info({ name: "Ada's", address: "a.fleetd.dev", canRename: true, bots: 0, people: 1, joinedMs: 5, made: true }), "/transfer/v1/imports/check": check({ empty: true, maxBytes: 1e9 }) },
      "b.fleetd.dev": { "/accounts/v1/team": info({ name: "Shop", bots: 3, people: 2, usedMs: 900 }), "/transfer/v1/imports/check": check({ empty: false, why: "not_empty" }) },
      "c.fleetd.dev": { "/accounts/v1/team": info({ name: "Busy" }), "/transfer/v1/imports/check": check({ empty: false, why: "busy" }) },
      "d.fleetd.dev": { "/accounts/v1/team": info({ name: "Theirs" }), "/transfer/v1/imports/check": check({ empty: false, why: "forbidden" }) },
    });
    const all = await moveTargets(fetch, ["b", "c", "d", "a"].map((h) => ({ hub: h, team: team(`${h}.fleetd.dev`), emptyAtSignIn: false })));
    expect(all).toEqual([
      { hub: "a", name: "Ada's", address: "a.fleetd.dev", bots: 0, people: 1, joinedMs: 5, made: true, takes: "yes", maxBytes: 1e9 },
      { hub: "b", name: "Shop", address: "b.fleetd.dev", bots: 3, people: 2, usedMs: 900, takes: "has_data" },
      { hub: "c", name: "Busy", address: "c.fleetd.dev", takes: "busy" },
      { hub: "d", name: "Theirs", address: "d.fleetd.dev", takes: "not_owner" },
    ]);
  });

  it("a key the workspace no longer takes is signed out; one not reached is offline", async () => {
    const gone = { status: 401, body: { code: "unauthorized", message: "This key isn't valid any more." } };
    const fetch = fetchOf({ "a.fleetd.dev": { "/accounts/v1/team": gone, "/transfer/v1/imports/check": gone }, "b.fleetd.dev": { "/accounts/v1/team": "cut", "/transfer/v1/imports/check": "cut" } });
    expect(await moveTarget(fetch, "a", team("a.fleetd.dev"), true)).toEqual({ hub: "a", name: "a", address: "a.fleetd.dev", takes: "signed_out" });
    expect((await moveTarget(fetch, "b", team("b.fleetd.dev"), true)).takes).toBe("offline");
  });

  it("an older cloud without the check: its bot count says, else the move sign-in's list of empty teams", async () => {
    const fetch = fetchOf({
      "a.fleetd.dev": { "/accounts/v1/team": info({ name: "a", bots: 0 }) },
      "b.fleetd.dev": { "/accounts/v1/team": info({ name: "b", bots: 2 }) },
      "c.fleetd.dev": { "/accounts/v1/team": info({ name: "c" }) },
    });
    expect((await moveTarget(fetch, "a", team("a.fleetd.dev"), false)).takes).toBe("yes");
    expect((await moveTarget(fetch, "b", team("b.fleetd.dev"), true)).takes).toBe("has_data");
    expect((await moveTarget(fetch, "c", team("c.fleetd.dev"), true)).takes).toBe("yes");
    expect((await moveTarget(fetch, "c", team("c.fleetd.dev"), false)).takes).toBe("has_data");
  });

  it("the picker after sign-in: each workspace read with its key, used last first; one unread lists by what the app has", async () => {
    const fetch = fetchOf({
      "weishang.fleetd.dev": { "/accounts/v1/team": info({ name: "weishang", address: "weishang.fleetd.dev", canRename: true, bots: 4, people: 1, usedMs: 900, joinedMs: 5, made: true }) },
      "weishang-2.fleetd.dev": { "/accounts/v1/team": info({ name: "Weishang Lu's workspace", address: "weishang-2.fleetd.dev", canRename: true, bots: 0, people: 1, joinedMs: 800, made: true }) },
      "gone.fleetd.dev": { "/accounts/v1/team": "cut" },
    });
    const list = await workspaceChoices(fetch, ["weishang-2", "gone", "weishang"].map((h) => ({ hub: h, team: team(`${h}.fleetd.dev`) })));
    expect(list).toEqual([
      { hub: "weishang", name: "weishang", address: "weishang.fleetd.dev", bots: 4, people: 1, usedMs: 900, joinedMs: 5, made: true },
      { hub: "weishang-2", name: "Weishang Lu's workspace", address: "weishang-2.fleetd.dev", bots: 0, people: 1, joinedMs: 800, made: true },
      { hub: "gone", name: "gone", address: "gone.fleetd.dev" },
    ]);
  });
});

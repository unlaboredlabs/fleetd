// The web app's service worker (public/sw.js), run in a sandbox with a fake Cache API and network: what it serves, what
// it leaves alone, and what it keeps.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

interface Sw {
  kindOf: (r: Request, origin: string) => string | null;
  asset: (c: FakeCaches, f: typeof fetch, r: Request) => Promise<Response>;
}
const ORIGIN = "https://app.fleetd.dev";
const load = (): Sw => {
  const box: { fleetdSw?: Sw } = {};
  const context = vm.createContext({ globalThis: box, URL, Request, Response, Set, Promise });
  (context as { globalThis: unknown }).globalThis = context;
  vm.runInContext(fs.readFileSync(path.join(import.meta.dirname, "public/sw.js"), "utf8"), context);
  return (context as unknown as { fleetdSw: Sw }).fleetdSw;
};
const sw = load();

class FakeCache {
  readonly kept = new Map<string, Response>();
  key(r: Request | string) {
    return new URL(typeof r === "string" ? r : r.url, ORIGIN).pathname;
  }
  match(r: Request | string) {
    return Promise.resolve(this.kept.get(this.key(r))?.clone());
  }
  put(r: Request | string, res: Response) {
    this.kept.set(this.key(r), res);
    return Promise.resolve();
  }
}
class FakeCaches {
  readonly all = new Map<string, FakeCache>();
  open(name: string) {
    const cache = this.all.get(name) ?? new FakeCache();
    this.all.set(name, cache);
    return Promise.resolve(cache);
  }
}
// A navigation (Node can't build a Request in "navigate" mode): what the worker reads of one.
const nav = (p: string) => ({ method: "GET", url: `${ORIGIN}${p}`, mode: "navigate" }) as unknown as Request;

describe("the web app's service worker", () => {
  it("keeps only the app's own files: never the sign-in's way back, the session, a team's paths, another origin or a write", () => {
    expect(sw.kindOf(new Request(`${ORIGIN}/assets/main-abc.js`), ORIGIN)).toBe("asset");
    expect(sw.kindOf(nav("/"), ORIGIN)).toBe("page");
    expect(sw.kindOf(nav("/?team=t1#/project/a/b"), ORIGIN)).toBe("page");
    expect(sw.kindOf(nav("/index.html"), ORIGIN)).toBe("page");
    // The cloud's sign-in comes back here (WorkOS's redirect): it must reach the cloud, which sets the session.
    expect(sw.kindOf(nav("/signin/callback?code=x&state=y"), ORIGIN)).toBeNull();
    expect(sw.kindOf(nav("/web/github/callback?code=x"), ORIGIN)).toBeNull();
    expect(sw.kindOf(nav("/some/route"), ORIGIN)).toBeNull();
    // A page asked for fresh, after a chunk of an older build failed to load: the network's, the current build.
    expect(sw.kindOf(nav("/?fresh=1"), ORIGIN)).toBeNull();
    expect(sw.kindOf(nav("/web/sign-in"), ORIGIN)).toBeNull();
    expect(sw.kindOf(new Request(`${ORIGIN}/web/session`), ORIGIN)).toBeNull();
    expect(sw.kindOf(nav("/t/team/web/frames"), ORIGIN)).toBeNull();
    expect(sw.kindOf(new Request(`${ORIGIN}/t/team/app`), ORIGIN)).toBeNull();
    expect(sw.kindOf(new Request("https://other.invalid/assets/x.js"), ORIGIN)).toBeNull();
    expect(sw.kindOf(new Request(`${ORIGIN}/assets/x.js`, { method: "POST", body: "x" }), ORIGIN)).toBeNull();
  });

  it("never keeps a failed answer", async () => {
    const caches = new FakeCaches();
    const res = await sw.asset(caches, () => Promise.resolve(new Response("", { status: 404 })), new Request(`${ORIGIN}/assets/missing.js`));
    expect(res.status).toBe(404);
    expect((await caches.open("fleetd-assets-v1")).kept.size).toBe(0);
  });
});

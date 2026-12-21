// The web app's service worker (public/sw.js), run in a sandbox with a fake Cache API and network: what it serves, what
// it leaves alone, and what it keeps.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

interface SwClient {
  postMessage: (msg: unknown) => void;
}
interface SwClients {
  matchAll: (opts?: { type?: string }) => Promise<SwClient[]>;
}
interface Sw {
  kindOf: (r: Request, origin: string) => string | null;
  asset: (c: FakeCaches, f: typeof fetch, r: Request) => Promise<Response>;
  page: (c: FakeCaches, f: typeof fetch, r: Request, waitUntil: (p: Promise<unknown>) => void, waitMs?: number, clients?: SwClients) => Promise<Response>;
  refresh: (c: FakeCaches, f: typeof fetch, answer?: Response) => Promise<string | null>;
  keptWhole: (c: FakeCaches) => Promise<Response | null>;
  NETWORK_FIRST_MS: number;
  SHELL: string;
  ASSETS: string;
  INDEX: string;
}
const ORIGIN = "https://app.fleetd.dev";
const load = (): Sw => {
  const box: { fleetdSw?: Sw } = {};
  const context = vm.createContext({ globalThis: box, URL, Request, Response, Set, Promise, setTimeout });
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
  keys() {
    return Promise.resolve([...this.kept.keys()].map((p) => new Request(`${ORIGIN}${p}`)));
  }
  delete(r: Request | string) {
    return Promise.resolve(this.kept.delete(this.key(r)));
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
const nav = (p: string, cache: RequestCache = "default") => ({ method: "GET", url: `${ORIGIN}${p}`, mode: "navigate", cache }) as unknown as Request;
const htmlWith = (...assets: string[]) => `<!doctype html><html><head>${assets.map((a) => `<script src="${a}"></script>`).join("")}</head></html>`;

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

  it("serves the kept shell immediately on normal opens (even on a hung network) and notifies clients when a newer build finishes refreshing", async () => {
    const caches = new FakeCaches();
    const v1 = htmlWith("/assets/app-1.js");
    const v2 = htmlWith("/assets/app-2.js");
    const shell = await caches.open(sw.SHELL);
    const assets = await caches.open(sw.ASSETS);
    await shell.put(sw.INDEX, new Response(v1));
    await assets.put("/assets/app-1.js", new Response("v1"));

    let resolveIndex!: (r: Response) => void;
    const networkFetch = ((input: string | URL | Request) => {
      const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN).pathname;
      if (p === sw.INDEX) return new Promise<Response>((r) => (resolveIndex = r));
      if (p === "/assets/app-2.js") return Promise.resolve(new Response("v2"));
      return Promise.resolve(new Response("", { status: 404 }));
    }) as typeof fetch;

    const bg: Promise<unknown>[] = [];
    const posted: unknown[] = [];
    const clients: SwClients = { matchAll: () => Promise.resolve([{ postMessage: (m) => void posted.push(m) }]) };

    // Normal navigation resolves immediately from cache without waiting for the hung /index.html fetch.
    const res = await sw.page(caches, networkFetch, nav("/"), (p) => void bg.push(p), 5_000, clients);
    expect(await res.text()).toBe(v1);
    expect(posted).toEqual([]);

    // Once the background fetch returns v2, refresh caches app-2.js, updates the shell, and notifies open pages.
    resolveIndex(new Response(v2));
    await Promise.all(bg);
    expect(await (await shell.match(sw.INDEX))?.text()).toBe(v2);
    expect(assets.kept.has("/assets/app-2.js")).toBe(true);
    expect(posted).toEqual([{ t: "fleetd-new-build", html: v2 }]);
  });

  it("prefers the network on explicit browser reload and falls back to kept when the link hangs or is offline", async () => {
    const caches = new FakeCaches();
    const v1 = htmlWith("/assets/app-1.js");
    const v2 = htmlWith("/assets/app-2.js");
    await (await caches.open(sw.SHELL)).put(sw.INDEX, new Response(v1));
    await (await caches.open(sw.ASSETS)).put("/assets/app-1.js", new Response("v1"));

    // Fast network on reload returns v2 directly and refreshes the cache in waitUntil.
    const fastFetch = ((input: string | URL | Request) => {
      const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN).pathname;
      return Promise.resolve(new Response(p === sw.INDEX ? v2 : "v2"));
    }) as typeof fetch;
    const bg: Promise<unknown>[] = [];
    const fresh = await sw.page(caches, fastFetch, nav("/", "no-cache"), (p) => void bg.push(p), 50);
    expect(await fresh.text()).toBe(v2);
    await Promise.all(bg);

    // Hung network on reload falls back to kept (now v2) after waitMs instead of stalling forever.
    const hungFetch = (() => new Promise<Response>(() => undefined)) as typeof fetch;
    const fallback = await sw.page(caches, hungFetch, nav("/", "no-cache"), () => undefined, 5);
    expect(await fallback.text()).toBe(v2);
  });

  it("refreshes missing assets in parallel, never promotes an incomplete build, and evicts stale assets", async () => {
    const caches = new FakeCaches();
    const v1 = htmlWith("/assets/a-1.js", "/assets/b-1.js");
    const v2 = htmlWith("/assets/a-2.js", "/assets/b-2.js", "/assets/c-2.js");
    const v3 = htmlWith("/assets/a-3.js");

    let inFlight = 0;
    let maxInFlight = 0;
    const gates: Array<() => void> = [];
    const parallelFetch = ((input: string | URL | Request) => {
      const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN).pathname;
      if (p === sw.INDEX) return Promise.resolve(new Response(v2));
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<Response>((resolve) => {
        gates.push(() => {
          inFlight--;
          resolve(new Response(`code:${p}`));
        });
        if (gates.length === 3) for (const g of gates) g();
      });
    }) as typeof fetch;

    // Seed v1
    await (await caches.open(sw.SHELL)).put(sw.INDEX, new Response(v1));
    const assets = await caches.open(sw.ASSETS);
    await assets.put("/assets/a-1.js", new Response("a1"));
    await assets.put("/assets/b-1.js", new Response("b1"));
    await assets.put("/assets/orphan-0.js", new Response("old"));

    // Refresh to v2: all 3 assets fetched concurrently, orphan-0 evicted, v1 kept alongside v2 for open tabs.
    expect(await sw.refresh(caches, parallelFetch)).toBe(v2);
    expect(maxInFlight).toBe(3);
    expect(assets.kept.has("/assets/orphan-0.js")).toBe(false);
    expect(assets.kept.has("/assets/a-1.js")).toBe(true);
    expect(assets.kept.has("/assets/a-2.js")).toBe(true);

    // Failed asset fetch on v3 must NOT replace the cached v2 index.
    const partialFail = ((input: string | URL | Request) => {
      const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN).pathname;
      if (p === sw.INDEX) return Promise.resolve(new Response(v3));
      return Promise.resolve(new Response("", { status: 500 }));
    }) as typeof fetch;
    expect(await sw.refresh(caches, partialFail)).toBeNull();
    expect(await (await (await caches.open(sw.SHELL)).match(sw.INDEX))?.text()).toBe(v2);
  });
});

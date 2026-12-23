// A page opened again starts from the account this browser kept (cache.ts), and its session read decides whether it
// goes on (session.ts afterKeptStart).
import { describe, expect, it, vi } from "vitest";
import { clearWebCache, keepSession, keptSession, webCache, type CacheStorage } from "./cache";

const memory = (): CacheStorage => {
  const kept = new Map<string, string>();
  return {
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => void kept.set(k, v),
    removeItem: (k) => void kept.delete(k),
    key: (i) => [...kept.keys()][i] ?? null,
    get length() {
      return kept.size;
    },
  };
};

/** Minimal in-memory IDBFactory matching the subset cache.ts uses (open, get, put, delete, deleteDatabase). */
const fakeIdb = () => {
  const dbs = new Map<string, Map<string, string>>();
  const deleted: string[] = [];
  let getCount = 0;
  let putCount = 0;
  let failPut = false;
  let gate: (() => void) | null = null;
  const factory = {
    open: (name: string) => {
      const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void } = {};
      queueMicrotask(() => {
        let store = dbs.get(name);
        const created = store === undefined;
        if (store === undefined) {
          store = new Map();
          dbs.set(name, store);
        }
        const active = store;
        const db = {
          objectStoreNames: { contains: () => !created },
          createObjectStore: () => ({}),
          close: () => undefined,
          transaction: () => {
            const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: () => unknown } = {
              objectStore: () => ({
                get: (key: string) => {
                  getCount++;
                  const gReq: { result?: unknown; onsuccess?: () => void } = {};
                  const finish = () => {
                    gReq.result = active.get(key);
                    gReq.onsuccess?.();
                  };
                  if (gate !== null) {
                    const prev = gate;
                    gate = () => {
                      prev();
                      finish();
                    };
                  } else queueMicrotask(finish);
                  return gReq;
                },
                put: (val: string, key: string) => {
                  putCount++;
                  if (failPut) throw new Error("quota");
                  active.set(key, val);
                  queueMicrotask(() => tx.oncomplete?.());
                },
                delete: (key: string) => {
                  active.delete(key);
                  queueMicrotask(() => tx.oncomplete?.());
                },
              }),
            };
            return tx;
          },
        };
        req.result = db;
        if (created) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase: vi.fn((name: string) => {
      deleted.push(name);
      dbs.delete(name);
      return {} as IDBOpenDBRequest;
    }),
  } as unknown as IDBFactory;
  return {
    factory,
    dbs,
    deleted,
    counts: () => ({ getCount, putCount }),
    setFailPut: (v: boolean) => {
      failPut = v;
    },
    holdNextGet: () => {
      gate = () => undefined;
      return () => {
        const fn = gate;
        gate = null;
        fn?.();
      };
    },
  };
};
const LEA = { email: "lea@example.com", teams: [{ id: "t1", name: "acme", url: "https://acme.fleetd.dev" }] };

describe("the kept account", () => {
  it("goes with the cache: at sign-out, and when another account signs in here", () => {
    const storage = memory();
    webCache(storage, LEA.email, ["t1"]);
    keepSession(storage, LEA);
    webCache(storage, "sam@example.com", ["t2"]);
    expect(keptSession(storage)).toBeNull();
    webCache(storage, LEA.email, ["t1"]);
    keepSession(storage, LEA);
    clearWebCache(storage);
    expect(keptSession(storage)).toBeNull();
  });

  it("keeps the teams' names and addresses, never more", () => {
    const storage = memory();
    webCache(storage, LEA.email, ["t1"]);
    keepSession(storage, { ...LEA, teams: LEA.teams.map((t) => ({ ...t, secret: "x" })) });
    expect(JSON.stringify(keptSession(storage))).not.toContain("secret");
  });

  it("stores team payloads in IndexedDB (not localStorage), deduplicates writes, and cleans legacy localStorage", async () => {
    const storage = memory();
    const idb = fakeIdb();
    // Seed a legacy localStorage entry from an older version.
    storage.setItem("fleetd.web.cache", JSON.stringify({ owner: LEA.email, teams: ["t1"] }));
    storage.setItem("fleetd.web.cache.t1", "legacy-payload");

    const c = webCache(storage, LEA.email, ["t1", "t2"], idb.factory);
    expect(await c.read("t1")).toBe("legacy-payload");

    await c.write("t1", "new-big-payload");
    expect(storage.getItem("fleetd.web.cache.t1")).toBeNull();
    expect(idb.dbs.get("fleetd-web-cache")?.get("t1")).toBe("new-big-payload");

    // Writing the identical payload again is a no-op.
    const before = idb.counts().putCount;
    await c.write("t1", "new-big-payload");
    expect(idb.counts().putCount).toBe(before);

    // Next tab prefetches t1 and reads from IndexedDB cleanly.
    const next = webCache(storage, LEA.email, ["t1", "t2"], idb.factory);
    expect(await next.read("t1")).toBe("new-big-payload");

    // Leaving team t2 drops it from IndexedDB.
    await next.write("t2", "team-two");
    webCache(storage, LEA.email, ["t1"], idb.factory);
    await new Promise((r) => setTimeout(r, 0));
    expect(idb.dbs.get("fleetd-web-cache")?.has("t2")).toBe(false);
    expect(idb.dbs.get("fleetd-web-cache")?.has("t1")).toBe(true);
  });

  it("never returns a stale IndexedDB read if another tab signed out mid-read, and deletes both DBs on clear", async () => {
    const storage = memory();
    const idb = fakeIdb();
    const tabA = webCache(storage, LEA.email, ["t1"], idb.factory);
    await tabA.write("t1", "lea-secret-chat");

    const release = idb.holdNextGet();
    const tabB = webCache(storage, LEA.email, ["t1"], idb.factory);
    const pendingRead = tabB.read("t1");
    // Tab A signs out while Tab B's IndexedDB read is in flight.
    tabA.clear();
    release();

    expect(await pendingRead).toBeNull();
    expect(idb.deleted).toContain("fleetd-web-cache");
    expect(idb.deleted).toContain("fleetd-previews");
  });

  it("keeps what each person saw in their chats as one signs out, and drops what is nobody's", () => {
    const storage = memory();
    storage.setItem("fleetd.seenChats", JSON.stringify({ "devbox/shop": 4, "h2:devbox/shop": 5, "p_ada devbox/shop": 6 }));
    clearWebCache(storage, fakeIdb().factory);
    expect(JSON.parse(storage.getItem("fleetd.seenChats") ?? "")).toEqual({ "p_ada devbox/shop": 6 });
  });

  it("adopts first.ts's early prefetch for the matching owner and rejects mismatched owners", async () => {
    const storage = memory();
    const idb = fakeIdb();
    storage.setItem("fleetd.web.cache", JSON.stringify({ owner: LEA.email, teams: ["t1"] }));

    const holder = globalThis as { fleetdCachePrefetch?: { email: string; teamId: string; promise: Promise<string | null> } | null };
    holder.fleetdCachePrefetch = { email: LEA.email, teamId: "t1", promise: Promise.resolve("early-payload") };
    const matched = webCache(storage, LEA.email, ["t1"], idb.factory);
    expect(await matched.read("t1")).toBe("early-payload");
    expect(idb.counts().getCount).toBe(0);

    // A prefetch belonging to another email is discarded and never returned.
    holder.fleetdCachePrefetch = { email: "other@example.com", teamId: "t1", promise: Promise.resolve("other-secret") };
    const other = webCache(storage, LEA.email, ["t1"], idb.factory);
    expect(await other.read("t1")).toBeNull();
    holder.fleetdCachePrefetch = null;
  });

  it("prefers a newer localStorage fallback over an older IndexedDB snapshot after an IndexedDB write fails", async () => {
    const storage = memory();
    const idb = fakeIdb();
    const tabA = webCache(storage, LEA.email, ["t1"], idb.factory);
    await tabA.write("t1", "first");
    expect(idb.dbs.get("fleetd-web-cache")?.get("t1")).toBe("first");

    // Next write fails in IndexedDB and falls back to localStorage.
    idb.setFailPut(true);
    await tabA.write("t1", "second");
    expect(storage.getItem("fleetd.web.cache.t1")).toBe("second");

    // Reopening the tab must return the newer fallback payload, even if an early IDB prefetch resolved to the older one.
    const holder = globalThis as { fleetdCachePrefetch?: { email: string; teamId: string; promise: Promise<string | null> } | null };
    holder.fleetdCachePrefetch = { email: LEA.email, teamId: "t1", promise: Promise.resolve("first") };
    const tabB = webCache(storage, LEA.email, ["t1"], idb.factory);
    expect(await tabB.read("t1")).toBe("second");
    holder.fleetdCachePrefetch = null;

    // Once IndexedDB accepts writes again, the fallback is removed and the fresh IndexedDB snapshot wins.
    idb.setFailPut(false);
    await tabB.write("t1", "third");
    expect(storage.getItem("fleetd.web.cache.t1")).toBeNull();
    expect(await webCache(storage, LEA.email, ["t1"], idb.factory).read("t1")).toBe("third");
  });

  it("preserves the last committed IndexedDB snapshot when both IndexedDB and localStorage reject a larger write", async () => {
    let failStorage = false;
    const base = memory();
    const storage: CacheStorage = {
      getItem: (k) => base.getItem(k),
      setItem: (k, v) => {
        if (failStorage) throw new Error("quota");
        base.setItem(k, v);
      },
      removeItem: (k) => base.removeItem(k),
      key: (i) => base.key(i),
      get length() {
        return base.length;
      },
    };
    const idb = fakeIdb();
    const cache = webCache(storage, LEA.email, ["t1"], idb.factory);
    const first = JSON.stringify({ sends: ["one"] });
    await cache.write("t1", first);
    expect(idb.dbs.get("fleetd-web-cache")?.get("t1")).toBe(first);

    // Double quota failure: neither store accepts the larger snapshot, so the committed IndexedDB queue must survive.
    idb.setFailPut(true);
    failStorage = true;
    await cache.write("t1", JSON.stringify({ sends: ["one", "two"] }));

    // Even if storage recovers and the previous value is written again, reopening still returns the committed queue.
    idb.setFailPut(false);
    failStorage = false;
    await cache.write("t1", first);
    expect(await webCache(storage, LEA.email, ["t1"], idb.factory).read("t1")).toBe(first);
  });
});

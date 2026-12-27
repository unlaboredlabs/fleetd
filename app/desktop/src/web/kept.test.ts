// A page opened again starts from the account this browser kept (cache.ts), and its session read decides whether it
// goes on (session.ts afterKeptStart).
import { describe, expect, it, vi } from "vitest";
import { claimKept, clearAccount, clearSignedOut, clearWebCache, keepSession, keptSession, setAside, webCache, type CacheStorage, type KeptSession } from "./cache";
import { markOf, readSession } from "./session";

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

  it("is started from only while the browser carries the sign-in it was kept under", async () => {
    const storage = memory();
    const page = (session: KeptSession) => {
      webCache(storage, session.email, ["t1"]);
      keepSession(storage, session);
    };
    const cookies = (word: string) => `theme=dark; __Host-fleetd_web_mark=${word}`;
    // The cloud said the sign-in's word with the session, as the browser's cookie has it.
    const read = await readSession(() => Promise.resolve(Response.json({ ...LEA, mark: "word-of-leas-sign-in" })));
    if (!read.ok) throw new Error("the session wasn't read");
    page(read.session);
    // Opened again, the same sign-in: at once from what was kept, and so every time after.
    expect(keptSession(storage, markOf(cookies("word-of-leas-sign-in")))).toEqual({ ...LEA, mark: "word-of-leas-sign-in" });
    expect(keptSession(storage, markOf("fleetd_web_mark=word-of-leas-sign-in"))).not.toBeNull();
    // The sign-in ran out or was signed out of with no page open (its cookies went, on a computer online or off), or
    // someone signed in since through the cloud's own page, Lea again or anyone: the session is read first.
    expect(keptSession(storage, markOf("theme=dark"))).toBeNull();
    expect(keptSession(storage, markOf(cookies("")))).toBeNull();
    expect(keptSession(storage, markOf(cookies("word-of-sams-sign-in")))).toBeNull();
    // Lea signed in again: the session read says the new word, the page keeps it, and the next start is at once again.
    page({ ...LEA, mark: "word-of-leas-next-sign-in" });
    expect(keptSession(storage, markOf(cookies("word-of-leas-next-sign-in")))).not.toBeNull();
    expect(keptSession(storage, markOf(cookies("word-of-leas-sign-in")))).toBeNull();
  });

  it("starts as before with a cloud that sets no word, and reads the session first once when words begin", () => {
    const storage = memory();
    webCache(storage, LEA.email, ["t1"]);
    keepSession(storage, LEA);
    expect(keptSession(storage, markOf(""))).toEqual(LEA);
    // Kept before there were words, and the browser has one now: once from the session, which keeps the word.
    expect(keptSession(storage, markOf("__Host-fleetd_web_mark=first-word"))).toBeNull();
    keepSession(storage, { ...LEA, mark: "first-word" });
    expect(keptSession(storage, markOf("__Host-fleetd_web_mark=first-word"))).toEqual({ ...LEA, mark: "first-word" });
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

    // Leaving team t2 clears what was kept, t1's too.
    await next.write("t2", "team-two");
    const left = webCache(storage, LEA.email, ["t1"], idb.factory);
    expect(idb.dbs.has("fleetd-web-cache")).toBe(false);
    expect(await left.read("t1")).toBeNull();
  });

  it("found signed out, keeps a person's own words under their name and no chat; with no name on them, they go too", () => {
    const storage = memory();
    const tab = memory();
    const idb = fakeIdb();
    const fill = () => {
      storage.setItem("fleetd.drafts.v1", "lea's unsent words");
      storage.setItem("fleetd.sidebarLatest", "the last line of lea's chat");
      storage.setItem("fleetd.start.3f2b", "{}");
      storage.setItem("fleetd.replays.stopped.3f2b", "1");
      storage.setItem("fleetd.theme", "dark");
      storage.setItem("fleetd.kept.by.a.later.build", "lea's too");
      tab.setItem("fleetd.route.hub", "3f2b");
      tab.setItem("fleetd.kept.by.a.later.build", "lea's too");
    };
    const keys = (s: CacheStorage) => Array.from({ length: s.length }, (_, i) => s.key(i)).sort();
    webCache(storage, LEA.email, ["t1"], idb.factory);
    keepSession(storage, LEA);
    fill();
    clearSignedOut(storage, idb.factory, tab);
    expect(keys(storage)).toEqual(["fleetd.drafts.v1", "fleetd.replays.stopped.3f2b", "fleetd.start.3f2b", "fleetd.theme", "fleetd.web.waits"]);
    // Found again by the next page, or by another tab: the same.
    clearSignedOut(storage, idb.factory, tab);
    expect(storage.getItem("fleetd.drafts.v1")).toBe("lea's unsent words");
    expect(keys(tab)).toEqual(["fleetd.route.hub"]);
    expect(idb.deleted).toEqual(expect.arrayContaining(["fleetd-web-cache", "fleetd-previews"]));
    // No page starts from the account it kept, and the same account's next sign-in clears nothing more.
    expect(keptSession(storage)).toBeNull();
    expect(claimKept(storage, LEA.email, ["t1"], idb.factory, tab)).toEqual([]);
    expect(storage.getItem("fleetd.drafts.v1")).toBe("lea's unsent words");
    // Signed out on purpose, and the page wrote on its way out: the next page finds it nobody's.
    clearAccount(storage, idb.factory, tab);
    fill();
    clearSignedOut(storage, idb.factory, tab);
    expect(keys(storage)).toEqual(["fleetd.replays.stopped.3f2b", "fleetd.theme"]);
    expect(keys(tab)).toEqual([]);
  });

  it("clears what was kept for anyone but the account signed in, or with a team it no longer has", () => {
    const storage = memory();
    const idb = fakeIdb();
    const kept = () => storage.getItem("fleetd.drafts.v1");
    const lea = () => {
      storage.setItem("fleetd.web.cache", JSON.stringify({ owner: LEA.email, teams: ["t1"] }));
      storage.setItem("fleetd.drafts.v1", "lea's unsent words");
    };
    lea();
    expect(claimKept(storage, LEA.email, ["t1", "t2"], idb.factory)).toEqual(["t1"]);
    expect(kept()).not.toBeNull();
    expect(claimKept(storage, "sam@example.com", ["t1"], idb.factory)).toEqual([]);
    expect(kept()).toBeNull();
    lea();
    expect(claimKept(storage, LEA.email, ["t2"], idb.factory)).toEqual([]);
    expect(kept()).toBeNull();
    // After a session that ended, the account it waits for keeps it; anyone else's sign-in clears it.
    lea();
    clearSignedOut(storage, idb.factory);
    claimKept(storage, "sam@example.com", [], idb.factory);
    expect(kept()).toBeNull();
  });

  it("while one workspace's company sign-in is due, keeps the messages waiting to go in each and no chat of that one", async () => {
    const storage = memory();
    const idb = fakeIdb();
    const text = (team: string) => JSON.stringify({ version: 1, hub: team, asOf: "", projects: [{ title: "Bot" }], chatStates: [], chats: [{ key: "m1/inbox", messages: [`a chat of ${team}`] }], sends: { "m1/inbox": [{ text: `unsent in ${team}` }] } });
    const before = webCache(storage, LEA.email, ["due", "other"], idb.factory);
    for (const team of ["due", "other"]) await before.write(team, text(team));
    storage.setItem("fleetd.drafts.v1", "lea's draft");
    storage.setItem("fleetd.sidebarLatest", "the last line of lea's chat");
    // Read again by the next page, as every page does while it is due.
    for (let i = 0; i < 2; i++) {
      await setAside(storage, LEA.email, ["due"], idb.factory);
      expect(claimKept(storage, LEA.email, ["other"], idb.factory)).toEqual(["other"]);
    }
    expect(keptSession(storage)).toBeNull();
    expect(storage.getItem("fleetd.sidebarLatest")).toBeNull();
    expect(storage.getItem("fleetd.drafts.v1")).toBe("lea's draft");
    const waits = idb.dbs.get("fleetd-web-cache")?.get("due") ?? "";
    expect(waits).toContain("unsent in due");
    expect(waits).not.toContain("a chat of due");
    // Not now: the other workspace opens as it was.
    expect(await webCache(storage, LEA.email, ["other"], idb.factory).read("other")).toBe(text("other"));
    // Signed in again: what waited is there, and the workspace is kept as before.
    const renewed = webCache(storage, LEA.email, ["due", "other"], idb.factory);
    const back = (await renewed.read("due")) ?? "";
    expect(back).toContain("unsent in due");
    expect(back).not.toContain("a chat of due");
    await renewed.write("due", text("due"));
    expect(await webCache(storage, LEA.email, ["due", "other"], idb.factory).read("due")).toBe(text("due"));
    // Another account's sign-in finds none of it.
    await setAside(storage, LEA.email, ["due"], idb.factory);
    await webCache(storage, "sam@example.com", ["due"], idb.factory).read("due");
    expect(idb.dbs.get("fleetd-web-cache")?.get("due")).toBeUndefined();
  });

  it("a tab open since before a workspace's sign-in was due writes nothing over what waits, then or later", async () => {
    const storage = memory();
    const idb = fakeIdb();
    const text = (team: string, words: string) => JSON.stringify({ projects: [], chats: [], sends: { "m1/inbox": [{ text: words }] }, hub: team });
    const old = webCache(storage, LEA.email, ["due", "other"], idb.factory);
    for (const team of ["due", "other"]) await old.write(team, text(team, `unsent in ${team}`));
    await setAside(storage, LEA.email, ["due"], idb.factory);
    webCache(storage, LEA.email, ["other"], idb.factory);
    keepSession(storage, { email: LEA.email, teams: [{ id: "other", name: "Other", url: "https://other.example.com" }] });
    await old.write("due", text("due", "from the old tab"));
    // The next page starts from the other workspace alone, and clears nothing.
    expect(await webCache(storage, LEA.email, (keptSession(storage)?.teams ?? []).map((t) => t.id), idb.factory).read("other")).toContain("unsent in other");
    const renewed = webCache(storage, LEA.email, ["due", "other"], idb.factory);
    expect(await renewed.read("due")).toContain("unsent in due");
    expect(await renewed.read("other")).toContain("unsent in other");
    await renewed.write("due", text("due", "written since"));
    await old.write("due", text("due", "from the old tab, again"));
    expect(await renewed.read("due")).toContain("written since");
  });

  it("keeps what waits when the browser has no room for a second copy of it", async () => {
    const storage = memory();
    const text = (team: string) => JSON.stringify({ projects: [], chats: ["x".repeat(1_200_000)], sends: { "m1/inbox": [{ text: `unsent in ${team} ${"a".repeat(90_000)}` }] } });
    const teams = ["due", "b", "c", "d"];
    const cache = webCache(storage, LEA.email, teams);
    for (const team of teams) await cache.write(team, text(team));
    const size = (except: string) => Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").reduce((n, k) => n + (k === except ? 0 : k.length + (storage.getItem(k)?.length ?? 0)), 0);
    const full = size("") + 100;
    const set = storage.setItem;
    storage.setItem = (k, v) => {
      if (size(k) + k.length + v.length > full) throw new Error("quota");
      set(k, v);
    };
    await setAside(storage, LEA.email, ["due"]);
    expect(await webCache(storage, LEA.email, teams).read("due")).toContain("unsent in due");
    expect(await webCache(storage, LEA.email, teams).read("b")).toBe(text("b"));
  });

  it("stops a tab still open from keeping its cache once another found the session ended", async () => {
    const storage = memory();
    const idb = fakeIdb();
    const open = webCache(storage, LEA.email, ["t1"], idb.factory);
    webCache(storage, LEA.email, ["t1"], idb.factory).clear(true);
    await open.write("t1", "lea's chats, on the way out");
    expect(idb.dbs.has("fleetd-web-cache")).toBe(false);
    expect(keptSession(storage)).toBeNull();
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

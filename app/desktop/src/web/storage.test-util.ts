import { vi } from "vitest";
import type { CacheStorage } from "./cache";

/** A browser's localStorage. */
export const memory = (): CacheStorage => {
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

/** `storage` takes no more than what it has now and `spare` characters. */
export const fill = (storage: CacheStorage, spare = 0): void => {
  const size = (but?: string) => Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").reduce((sum, k) => (k === but ? sum : sum + k.length + (storage.getItem(k)?.length ?? 0)), 0);
  const [set, limit] = [storage.setItem, size() + spare];
  storage.setItem = (k, v) => {
    if (size(k) + k.length + v.length > limit) throw new Error("quota");
    set(k, v);
  };
};

/**
 * What the released build before unsent.ts leaves in a browser: a message queued in `team` with no connection. Taken
 * from a run of that build (its webCache and data layer), not written by the code of today, which leaves more. It
 * keeps the team's text in IndexedDB, or in localStorage where there is none.
 */
export const released = (storage: CacheStorage, dbs: Map<string, Map<string, string>> | null, team: string, text: string, teams: readonly string[] = [team]): void => {
  storage.setItem("fleetd.web.cache", JSON.stringify({ owner: "lea@example.com", teams }));
  const kept = `{"version":1,"hub":"https://${team}.example.com","asOf":"2026-12-27T14:55:09.288Z","projects":[{"machineId":"devbox","projectId":"storefront","title":"storefront","workspaceRoot":"/srv/storefront","lastActivityAt":"2026-10-19T10:00:00.000Z","threads":{"running":0,"waiting":0,"idle":0,"failed":0}}],"chatStates":[],"chats":[],"sends":{"devbox/storefront":[{"clientRequestId":"id of ${text}","text":"${text}","attachments":[],"at":"2026-12-27T14:55:09.289Z","state":{"t":"queued"}}]}}`;
  if (dbs === null) return storage.setItem(`fleetd.web.cache.${team}`, kept);
  dbs.set("fleetd-web-cache", (dbs.get("fleetd-web-cache") ?? new Map<string, string>()).set(team, kept));
};

/** Minimal in-memory IDBFactory matching the subset cache.ts uses (open, get, getAll, put, delete, deleteDatabase). */
export const fakeIdb = () => {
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
                getAll: () => {
                  // Its keys were asked for first; both are there once the transaction completes.
                  queueMicrotask(() => tx.oncomplete?.());
                  return { result: [...active.values()] };
                },
                getAllKeys: () => ({ result: [...active.keys()] }),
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

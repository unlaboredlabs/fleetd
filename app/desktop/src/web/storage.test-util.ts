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

/** Minimal in-memory IDBFactory matching the subset cache.ts uses (open, get, put, delete, deleteDatabase). */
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

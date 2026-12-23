// Each team's offline cache in this browser: the text the renderer keeps (renderer/src/data/cache.ts, the desktop's
// own: the bot list, the recent chats, messages waiting to go; never a secret or a vault value), so a page opened
// again shows the bot list at once, marked offline as of when it was current, while the team's socket connects.
// One account's only: kept under the email signed in, and gone at sign-out, when the page finds itself signed out,
// and when another account signs in here. Several tabs share it, so each read and write first checks that the index
// still names this page's account: a tab whose account was signed out in another, or replaced by another account,
// keeps nothing from then on.
//
// Large per-team payloads (up to 2 MB each) live in IndexedDB (`fleetd-web-cache`) so reading or autosaving never
// blocks the main thread or blows the 5 MB localStorage origin quota; only the tiny ownership index and kept session
// stay in localStorage (under 1 KB) for synchronous boot and cross-tab ownership checks. When IndexedDB isn't
// available (tests or restricted browsers), team payloads fall back to `storage`.
import { SEEN_KEY, withoutUnowned } from "../shared/seenChats";

const PREFIX = "fleetd.web.cache";
export const CACHE_INDEX_KEY = PREFIX;
const itemKey = (teamId: string) => `${PREFIX}.${teamId}`;

export const CACHE_DB_NAME = "fleetd-web-cache";
const PREVIEWS_DB_NAME = "fleetd-previews";
export const CACHE_STORE_NAME = "teams";

export type CacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

interface Index {
  readonly owner: string;
  readonly teams: readonly string[];
}

const readIndex = (storage: CacheStorage): Index | null => {
  try {
    const raw: unknown = JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? "null");
    if (raw === null || typeof raw !== "object") return null;
    const { owner, teams } = raw as { owner?: unknown; teams?: unknown };
    if (typeof owner !== "string" || !Array.isArray(teams)) return null;
    return { owner, teams: teams.filter((t): t is string => typeof t === "string") };
  } catch {
    return null;
  }
};

const runtimeIdb = (): IDBFactory | undefined => (globalThis as { indexedDB?: IDBFactory }).indexedDB;

const hasIdbOpen = (idb: IDBFactory | undefined): idb is IDBFactory => idb !== undefined && typeof idb.open === "function";

interface CacheDb {
  get(teamId: string): Promise<string | null>;
  put(teamId: string, text: string): Promise<void>;
  remove(teamIds: readonly string[]): Promise<void>;
  close(): void;
}

const openCacheDb = (idb: IDBFactory): CacheDb => {
  let db: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase> | null = null;
  const connect = (): Promise<IDBDatabase> => {
    if (db !== null) return Promise.resolve(db);
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(CACHE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(CACHE_STORE_NAME)) req.result.createObjectStore(CACHE_STORE_NAME);
      };
      req.onsuccess = () => {
        const opened = req.result;
        db = opened;
        // Another tab deleting the database (sign-out or account switch) closes this handle cleanly.
        opened.onversionchange = () => {
          opened.close();
          if (db === opened) db = null;
          opening = null;
        };
        resolve(opened);
      };
      req.onerror = () => {
        opening = null;
        reject(req.error ?? new Error("IndexedDB failed"));
      };
    });
    return opening;
  };
  const putOn = (opened: IDBDatabase, teamId: string, text: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const tx = opened.transaction(CACHE_STORE_NAME, "readwrite");
      tx.objectStore(CACHE_STORE_NAME).put(text, teamId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
    });
  return {
    get: async (teamId) => {
      const opened = await connect();
      return new Promise<string | null>((resolve, reject) => {
        const tx = opened.transaction(CACHE_STORE_NAME, "readonly");
        const req = tx.objectStore(CACHE_STORE_NAME).get(teamId);
        req.onsuccess = () => resolve(typeof req.result === "string" ? req.result : null);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
      });
    },
    // When already connected, begin the readwrite transaction synchronously so pagehide flushes commit before unload.
    put: (teamId, text) => (db !== null ? putOn(db, teamId, text) : connect().then((opened) => putOn(opened, teamId, text))),
    remove: async (teamIds) => {
      if (teamIds.length === 0) return;
      const opened = await connect();
      await new Promise<void>((resolve, reject) => {
        const tx = opened.transaction(CACHE_STORE_NAME, "readwrite");
        const store = tx.objectStore(CACHE_STORE_NAME);
        for (const id of teamIds) store.delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB delete aborted"));
      });
    },
    close: () => {
      db?.close();
      db = null;
      opening = null;
    },
  };
};

interface EarlyCachePrefetch {
  readonly email: string;
  readonly teamId: string;
  readonly promise: Promise<string | null>;
}

const takeEarlyPrefetch = (email: string, kept: readonly string[]): { readonly teamId: string; readonly promise: Promise<string | null> } | null => {
  const holder = globalThis as { fleetdCachePrefetch?: EarlyCachePrefetch | null };
  const early = holder.fleetdCachePrefetch;
  holder.fleetdCachePrefetch = null;
  if (early === undefined || early === null) return null;
  return early.email === email && kept.includes(early.teamId) ? { teamId: early.teamId, promise: early.promise } : null;
};

const deleteIdb = (name: string, idb: IDBFactory | undefined = runtimeIdb()): void => {
  if (idb === undefined || typeof idb.deleteDatabase !== "function") return;
  try {
    idb.deleteDatabase(name);
  } catch {
    // A browser that keeps no IndexedDB kept nothing there.
  }
};

/**
 * Every team's cache in this browser, whoever it was kept for: each key of the cache's, listed or not, the IndexedDB
 * team store, and the chat pictures' previews kept beside it (renderer/src/data/previews.ts).
 */
export const clearWebCache = (storage: CacheStorage, idb: IDBFactory | undefined = runtimeIdb()): void => {
  (globalThis as { fleetdCachePrefetch?: EarlyCachePrefetch | null }).fleetdCachePrefetch = null;
  deleteIdb(PREVIEWS_DB_NAME, idb);
  deleteIdb(CACHE_DB_NAME, idb);
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key !== null && (key === CACHE_INDEX_KEY || key.startsWith(`${PREFIX}.`))) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
  // What each person saw in their chats stays theirs; what is nobody's yet would be the next person's.
  const seen = withoutUnowned(storage.getItem(SEEN_KEY));
  if (seen !== undefined) storage.setItem(SEEN_KEY, seen);
};

export interface WebCache {
  read(teamId: string): Promise<string | null>;
  write(teamId: string, text: string): Promise<void>;
  /** Clears it, and keeps it clear for the rest of this page: a write on the way out (pagehide) is dropped. */
  clear(): void;
}

/** The cache of `email`'s `teams`: another account's, and a team the account has left, are dropped first. */
export const webCache = (
  storage: CacheStorage,
  email: string,
  teams: readonly string[],
  idb: IDBFactory | undefined = runtimeIdb(),
): WebCache => {
  const found = readIndex(storage);
  const dropped = found?.owner === email ? found.teams.filter((t) => !teams.includes(t)) : [];
  if (found === null || found.owner !== email) clearWebCache(storage, idb);
  else for (const team of dropped) storage.removeItem(itemKey(team));
  const kept = (found?.owner === email ? found.teams : []).filter((t) => teams.includes(t));
  let cleared = false;
  const nextIndex = JSON.stringify({ owner: email, teams: kept });
  if (storage.getItem(CACHE_INDEX_KEY) !== nextIndex) {
    try {
      storage.setItem(CACHE_INDEX_KEY, nextIndex);
    } catch {
      // The browser's storage is full: this page keeps no cache, and the page itself goes on.
      clearWebCache(storage, idb);
      cleared = true;
    }
  }
  const db = !cleared && hasIdbOpen(idb) ? openCacheDb(idb) : null;
  if (db !== null && dropped.length > 0) void db.remove(dropped).catch(() => undefined);

  /** This page's account still owns the cache; once it doesn't (signed out, or another account here), never again. */
  const own = (): Index | null => {
    const index = cleared ? null : readIndex(storage);
    if (index?.owner === email) return index;
    cleared = true;
    db?.close();
    return null;
  };

  // Adopt any early IndexedDB read started by first.ts on warm boot, else prefetch the first team off-thread now.
  const prefetched = new Map<string, Promise<string | null>>();
  const early = cleared ? null : takeEarlyPrefetch(email, kept);
  if (early !== null) prefetched.set(early.teamId, early.promise);
  const firstTeam = teams[0];
  if (db !== null && firstTeam !== undefined && kept.includes(firstTeam) && !prefetched.has(firstTeam)) {
    prefetched.set(
      firstTeam,
      db.get(firstTeam).catch(() => null),
    );
  }
  // Skip redundant writes when the serialized cache hasn't changed since the last write.
  const lastWritten = new Map<string, string>();

  return {
    read: async (teamId) => {
      if (own()?.teams.includes(teamId) !== true) return null;
      // A localStorage entry exists only for legacy data or a newer fallback written after IndexedDB failed
      // (every successful IndexedDB write removes it), so it outranks any older IndexedDB snapshot.
      const fallback = storage.getItem(itemKey(teamId));
      if (fallback !== null) return fallback;
      if (db !== null) {
        const pending = prefetched.get(teamId);
        prefetched.delete(teamId);
        try {
          const fromDb = pending !== undefined ? await pending : await db.get(teamId);
          // Re-verify ownership after the async read in case another tab signed out while reading.
          if (own()?.teams.includes(teamId) !== true) return null;
          if (fromDb !== null) return fromDb;
        } catch {
          // Fall through to localStorage entry if IndexedDB errored.
        }
      }
      return own()?.teams.includes(teamId) === true ? storage.getItem(itemKey(teamId)) : null;
    },
    write: async (teamId, text) => {
      const index = own();
      if (index === null || !teams.includes(teamId)) return;
      if (lastWritten.get(teamId) === text) return;
      prefetched.delete(teamId);
      if (!index.teams.includes(teamId)) {
        try {
          storage.setItem(CACHE_INDEX_KEY, JSON.stringify({ owner: email, teams: [...index.teams, teamId] }));
        } catch {
          return;
        }
      }
      if (db !== null) {
        try {
          await db.put(teamId, text);
          lastWritten.set(teamId, text);
          // Drop any legacy localStorage payload so origin localStorage stays tiny.
          try {
            storage.removeItem(itemKey(teamId));
          } catch {
            // Ignore cleanup failure.
          }
          return;
        } catch {
          // Fall back to storage below if IndexedDB refuses the write.
        }
      }
      if (own() === null) return;
      try {
        storage.setItem(itemKey(teamId), text);
        lastWritten.set(teamId, text);
      } catch {
        // Over the browser's quota: preserve the last committed snapshot rather than deleting it, and throw nothing.
      }
    },
    clear: () => {
      cleared = true;
      prefetched.clear();
      lastWritten.clear();
      db?.close();
      clearWebCache(storage, idb);
    },
  };
};

/**
 * The account a page opened again starts from, before its session is read (main.tsx): the email and the teams' ids,
 * names and addresses, nothing more. Kept with the cache, under its owner, and gone with it at sign-out.
 */
export interface KeptSession {
  readonly email: string;
  readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string; readonly url: string }>;
}
const SESSION_KEY = `${PREFIX}.session`;

export const keepSession = (storage: CacheStorage, session: KeptSession): void => {
  const index = readIndex(storage);
  // Only for the account the cache is kept for (webCache wrote the index as the app started).
  if (index?.owner !== session.email) return;
  const next = JSON.stringify({ email: session.email, teams: session.teams.map(({ id, name, url }) => ({ id, name, url })) });
  if (storage.getItem(SESSION_KEY) === next) return;
  try {
    storage.setItem(SESSION_KEY, next);
  } catch {
    // Over the quota: the next page reads its session first, as before.
  }
};

/** The kept account, while the cache is still its own; null otherwise (none, another account's, unreadable). */
export const keptSession = (storage: CacheStorage): KeptSession | null => {
  try {
    const raw: unknown = JSON.parse(storage.getItem(SESSION_KEY) ?? "null");
    if (raw === null || typeof raw !== "object") return null;
    const { email, teams } = raw as { email?: unknown; teams?: unknown };
    if (typeof email !== "string" || !Array.isArray(teams) || teams.length === 0 || readIndex(storage)?.owner !== email) return null;
    const ok = teams.every((t: unknown) => typeof t === "object" && t !== null && ["id", "name", "url"].every((k) => typeof (t as Record<string, unknown>)[k] === "string"));
    return ok ? { email, teams: teams as KeptSession["teams"] } : null;
  } catch {
    return null;
  }
};

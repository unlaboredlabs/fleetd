// Each team's offline cache in this browser: the text the renderer keeps (renderer/src/data/cache.ts, the desktop's
// own: the bot list, the recent chats; never a secret or a vault value), so a page opened again shows the bot list at
// once, marked offline as of when it was current, while the team's socket connects. The person's messages waiting to go
// are kept apart from it (unsent.ts).
// One account's only: kept under the email signed in, and gone at sign-out, when the page finds itself signed out,
// and when another account signs in here. Several tabs share it, so each read and write first checks that the index
// still names this page's account: a tab whose account was signed out in another, or replaced by another account,
// keeps nothing from then on.
//
// The same moments clear the rest of what the app keeps in this browser (clearAccount, clearSignedOut below): what
// stays is named here, and every other key goes.
//
// Large per-team payloads (up to 2 MB each) live in IndexedDB (`fleetd-web-cache`) so reading or autosaving never
// blocks the main thread or blows the 5 MB localStorage origin quota; only the tiny ownership index and kept session
// stay in localStorage (under 1 KB) for synchronous boot and cross-tab ownership checks. When IndexedDB isn't
// available (tests or restricted browsers), team payloads fall back to `storage`.
import { SEEN_KEY, withoutUnowned } from "../shared/seenChats";
import type { UnsentIo } from "../shared/cache";
import { ownUnsent, UNSENT_DB_NAME, UNSENT_KEYS, unsentOf, unsentOwner } from "./unsent";

export const PREFIX = "fleetd.web.cache";
export const CACHE_INDEX_KEY = PREFIX;
export const itemKey = (teamId: string) => `${PREFIX}.${teamId}`;

export const CACHE_DB_NAME = "fleetd-web-cache";
export const PREVIEWS_DB_NAME = "fleetd-previews";
export const CACHE_STORE_NAME = "teams";

export type CacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export interface Index {
  readonly owner: string;
  readonly teams: readonly string[];
  /** The teams whose company sign-in is due (setAside): nothing is kept of them, by a tab open since before it was either. */
  readonly due: readonly string[];
}

export const indexText = ({ owner, teams, due }: Index): string => JSON.stringify({ owner, teams, ...(due.length === 0 ? {} : { due }) });
const ids = (list: readonly unknown[]): readonly string[] => list.filter((t): t is string => typeof t === "string");

export const readIndex = (storage: CacheStorage): Index | null => {
  try {
    const raw: unknown = JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? "null");
    if (raw === null || typeof raw !== "object") return null;
    const { owner, teams, due } = raw as { owner?: unknown; teams?: unknown; due?: unknown };
    if (typeof owner !== "string" || !Array.isArray(teams)) return null;
    return { owner, teams: ids(teams), due: Array.isArray(due) ? ids(due) : [] };
  } catch {
    return null;
  }
};

export const runtimeIdb = (): IDBFactory | undefined => (globalThis as { indexedDB?: IDBFactory }).indexedDB;

export const hasIdbOpen = (idb: IDBFactory | undefined): idb is IDBFactory => idb !== undefined && typeof idb.open === "function";

/** Texts by key, in a database of this browser's. */
export interface TextDb {
  get(teamId: string): Promise<string | null>;
  /** Every text whose key starts with `prefix`. */
  all(prefix: string): Promise<readonly string[]>;
  put(teamId: string, text: string): Promise<void>;
  delete(teamId: string): Promise<void>;
  close(): void;
}

export const openCacheDb = (idb: IDBFactory, name: string = CACHE_DB_NAME): TextDb => {
  let db: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase> | null = null;
  const connect = (): Promise<IDBDatabase> => {
    if (db !== null) return Promise.resolve(db);
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(name, 1);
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
  const writeOn = (opened: IDBDatabase, write: (store: IDBObjectStore) => void): Promise<void> =>
    new Promise((resolve, reject) => {
      const tx = opened.transaction(CACHE_STORE_NAME, "readwrite");
      write(tx.objectStore(CACHE_STORE_NAME));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
    });
  const putOn = (opened: IDBDatabase, teamId: string, text: string): Promise<void> => writeOn(opened, (store) => void store.put(text, teamId));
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
    all: async (prefix) => {
      const opened = await connect();
      return new Promise<readonly string[]>((resolve, reject) => {
        const tx = opened.transaction(CACHE_STORE_NAME, "readonly");
        const store = tx.objectStore(CACHE_STORE_NAME);
        const keys = store.getAllKeys();
        const texts = store.getAll();
        tx.oncomplete = () => resolve((texts.result as readonly string[]).filter((_, i) => (keys.result[i] as string).startsWith(prefix)));
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB read failed"));
      });
    },
    // When already connected, begin the readwrite transaction synchronously so pagehide flushes commit before unload.
    put: (teamId, text) => (db !== null ? putOn(db, teamId, text) : connect().then((opened) => putOn(opened, teamId, text))),
    delete: async (teamId) => writeOn(await connect(), (store) => void store.delete(teamId)),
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

export const deleteIdb = (name: string, idb: IDBFactory | undefined = runtimeIdb()): void => {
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

/**
 * What a sign-out leaves in this browser, by name (one ending in a dot names every key that starts with it): how the
 * app looks on this computer and what it may send from it, nothing of an account or its chats. Every other key of
 * localStorage and of the tab's sessionStorage goes, one added later too unless it is named here.
 */
export const STAYS: readonly string[] = [
  "fleetd.theme",
  "fleetd.sidebar",
  "fleetd.sidebar.width",
  "fleetd.sidebarList",
  "fleetd.panel",
  "fleetd.panel.width",
  "fleetd.notifications",
  "fleetd.screens.view",
  "fleetd.screenPerf",
  // No to analytics and to replays: a no outlasts whoever said it.
  "fleetd.analytics.off",
  "fleetd.replays.stopped.",
  // Whose chats were seen: owned marks only, ids, each person's own (shared/seenChats.ts).
  SEEN_KEY,
  // The page's own guard against loading a new build twice (fresh.ts).
  "fleetd.web.freshLoad",
];

/**
 * What waits for the same account while its session has ended (it lasts a week, and the page can't tell one that ran
 * out from one ended elsewhere): the person's own words, choices and marks, never a chat. Shown to nobody else:
 * another account's sign-in clears them before the app starts. WAITING_KEY names the account they wait for; the
 * cache's index goes, as at a sign-out, so a tab still open stops keeping at once.
 */
export const WAITING_KEY = "fleetd.web.waits";
export const WAITS: readonly string[] = [
  WAITING_KEY,
  ...UNSENT_KEYS,
  "fleetd.drafts.v1",
  "fleetd.sidebarPins",
  "fleetd.sidebarSections",
  "fleetd.foldedSections",
  "fleetd.web.teams",
  "fleetd.web.ended",
  "fleetd.lastChats",
  "fleetd.lastProject",
  "fleetd.seenActivity",
  "fleetd.hiddenWaits",
  "fleetd.checklistRemovals",
  "fleetd.start.",
  "fleetd.palette.use",
  "fleetd.settings.kept",
  "fleetd.factory.filters",
  "fleetd.time.filters",
  "fleetd.usage.days",
  "fleetd.route.hub",
  "fleetd.billing.paid.",
];

const named = (key: string, names: readonly string[]): boolean => names.some((name) => (name.endsWith(".") ? key.startsWith(name) : key === name));

export const runtimeTab = (): CacheStorage | undefined => {
  try {
    return (globalThis as { sessionStorage?: CacheStorage }).sessionStorage;
  } catch {
    return undefined;
  }
};

/** The service worker's caches (public/sw.js): the app's own files, which name no one. */
const APP_FILES = /^fleetd-(shell|assets)-v\d+$/u;

/** Both storages' keys but those `names` lists. */
export const clearKeysBut = (names: readonly string[], storage: CacheStorage, tab: CacheStorage | undefined): void => {
  for (const kept of tab === undefined ? [storage] : [storage, tab]) {
    try {
      const keys = Array.from({ length: kept.length }, (_, i) => kept.key(i));
      for (const key of keys) if (key !== null && !named(key, names)) kept.removeItem(key);
    } catch {
      // A storage that can't be read kept nothing.
    }
  }
};

/**
 * Everything the app kept in this browser but what `names` lists: both storages, and behind them (they answer later,
 * so the databases of today are deleted at once) any other database and any cache but the app's files.
 */
const clearBut = (names: readonly string[], storage: CacheStorage, idb: IDBFactory | undefined, tab: CacheStorage | undefined): void => {
  clearWebCache(storage, idb);
  if (!names.includes(UNSENT_KEYS[0])) deleteIdb(UNSENT_DB_NAME, idb);
  clearKeysBut(names, storage, tab);
  const others = idb as { databases?: () => Promise<ReadonlyArray<{ readonly name?: string }>> } | undefined;
  const files = (globalThis as { caches?: { keys(): Promise<readonly string[]>; delete(name: string): Promise<boolean> } }).caches;
  try {
    void others?.databases?.().then(
      (all) => {
        for (const { name } of all) if (name !== undefined && name !== CACHE_DB_NAME && name !== PREVIEWS_DB_NAME && name !== UNSENT_DB_NAME) deleteIdb(name, idb);
      },
      () => undefined,
    );
    void files?.keys().then(
      (all) => {
        for (const name of all) if (!APP_FILES.test(name)) void files.delete(name).catch(() => undefined);
      },
      () => undefined,
    );
  } catch {
    // A browser without either kept nothing there.
  }
};

/**
 * Signed out here, the account or a workspace deleted, another account signed in, or a workspace the account no
 * longer has: nothing of the account stays in this browser but what STAYS names.
 */
export const clearAccount = (storage: CacheStorage, idb: IDBFactory | undefined = runtimeIdb(), tab: CacheStorage | undefined = runtimeTab()): void =>
  clearBut(STAYS, storage, idb, tab);

/**
 * The page found itself signed out, with no sign-out here: every kept chat goes, and what WAITS names stays under the
 * account it was kept for. With no such account (signed out on purpose before, so anything left was written on the
 * way out), all of it goes.
 */
export const clearSignedOut = (storage: CacheStorage, idb: IDBFactory | undefined = runtimeIdb(), tab: CacheStorage | undefined = runtimeTab()): void => {
  const owner = readIndex(storage)?.owner ?? storage.getItem(WAITING_KEY) ?? unsentOwner(storage);
  if (owner === null) return clearAccount(storage, idb, tab);
  clearBut([...STAYS, ...WAITS], storage, idb, tab);
  try {
    storage.setItem(WAITING_KEY, owner);
  } catch {
    clearAccount(storage, idb, tab);
  }
};

/** Whether the cache holds a team the account no longer has: one gone from `teams`, but for its company sign-in being due. */
export const lost = ({ teams: kept, due }: Index, teams: readonly string[]): boolean => kept.some((t) => !teams.includes(t) && !due.includes(t));

/**
 * The teams whose cache this browser kept for `email`, once a session says who is signed in and before anything kept
 * is shown: kept for anyone else, for no one, or with a team the account no longer has, everything is cleared first,
 * but the account's own messages waiting to go.
 */
export const claimKept = (
  storage: CacheStorage,
  email: string,
  teams: readonly string[],
  idb: IDBFactory | undefined = runtimeIdb(),
  tab: CacheStorage | undefined = runtimeTab(),
): readonly string[] => {
  const found = readIndex(storage);
  if (found?.owner === email && !lost(found, teams)) return found.teams;
  // Back after a session that ended: what waited is theirs again.
  if (found === null && storage.getItem(WAITING_KEY) === email) return [];
  clearBut(unsentOwner(storage) === email ? [...STAYS, ...UNSENT_KEYS] : STAYS, storage, idb, tab);
  return [];
};

/** The caches kept in localStorage go, to make room; not one an older build kept, with messages waiting in it. */
export const dropCaches = (storage: CacheStorage): void => {
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
  for (const key of keys) if (key?.startsWith(`${PREFIX}.`) && storage.getItem(key)?.includes('"sends":{}')) storage.removeItem(key);
};

export interface WebCache {
  read(teamId: string): Promise<string | null>;
  write(teamId: string, text: string): Promise<void>;
  /** The person's messages waiting to go to the team (unsent.ts). */
  unsent(teamId: string): UnsentIo;
  /**
   * Clears what the account kept here (clearAccount; `ended`: clearSignedOut), and keeps the cache clear for the rest
   * of this page: a write on the way out (pagehide) is dropped.
   */
  clear(ended?: boolean): void;
}

/** The cache of `email`'s `teams`: what another account kept here, or this one with a team it has left, is cleared first. */
export const webCache = (
  storage: CacheStorage,
  email: string,
  teams: readonly string[],
  idb: IDBFactory | undefined = runtimeIdb(),
): WebCache => {
  const kept = claimKept(storage, email, teams, idb);
  const makeRoom = () => dropCaches(storage);
  ownUnsent(storage, email, makeRoom);
  const unsentDb = hasIdbOpen(idb) ? openCacheDb(idb, UNSENT_DB_NAME) : null;
  let cleared = false;
  const nextIndex = indexText({ owner: email, teams: kept, due: (readIndex(storage)?.due ?? []).filter((t) => !teams.includes(t)) });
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

  /** This page's account still owns the cache; once it doesn't (signed out, or another account here), never again. */
  const own = (): Index | null => {
    const index = cleared ? null : readIndex(storage);
    if (index?.owner === email) return index;
    cleared = true;
    db?.close();
    return null;
  };

  const has = (teamId: string): boolean => own()?.teams.includes(teamId) === true;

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
      if (!has(teamId)) return null;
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
          if (!has(teamId)) return null;
          if (fromDb !== null) return fromDb;
        } catch {
          // Fall through to localStorage entry if IndexedDB errored.
        }
      }
      return has(teamId) ? storage.getItem(itemKey(teamId)) : null;
    },
    write: async (teamId, text) => {
      const index = own();
      if (index === null || index.due.includes(teamId) || !teams.includes(teamId)) return;
      if (lastWritten.get(teamId) === text) return;
      prefetched.delete(teamId);
      if (!index.teams.includes(teamId)) {
        try {
          storage.setItem(CACHE_INDEX_KEY, indexText({ ...index, teams: [...index.teams, teamId] }));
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
      if (!has(teamId)) return;
      try {
        storage.setItem(itemKey(teamId), text);
        lastWritten.set(teamId, text);
      } catch {
        // Over the browser's quota: preserve the last committed snapshot rather than deleting it, and throw nothing.
      }
    },
    unsent: (teamId) => unsentOf(storage, email, teamId, unsentDb, makeRoom),
    clear: (ended = false) => {
      cleared = true;
      prefetched.clear();
      lastWritten.clear();
      db?.close();
      unsentDb?.close();
      (ended ? clearSignedOut : clearAccount)(storage, idb);
    },
  };
};

/**
 * The account a page opened again starts from, before its session is read (main.tsx): the email and the teams' ids,
 * names and addresses, and the word of the sign-in it was read under (session.ts markOf), nothing more. Kept with the
 * cache, under its owner, and gone with it at sign-out.
 */
export interface KeptSession {
  readonly email: string;
  readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string; readonly url: string }>;
  readonly mark?: string | undefined;
}
export const SESSION_KEY = `${PREFIX}.session`;

export const keepSession = (storage: CacheStorage, session: KeptSession): void => {
  const index = readIndex(storage);
  // Only for the account the cache is kept for (webCache wrote the index as the app started).
  if (index?.owner !== session.email) return;
  const next = JSON.stringify({ email: session.email, teams: session.teams.map(({ id, name, url }) => ({ id, name, url })), ...(session.mark === undefined ? {} : { mark: session.mark }) });
  if (storage.getItem(SESSION_KEY) === next) return;
  try {
    storage.setItem(SESSION_KEY, next);
  } catch {
    // Over the quota: the next page reads its session first, as before.
  }
};

/**
 * The kept account, while the cache is still its own and this browser still carries the sign-in it was read under
 * (`carried`, its cookie's word): null otherwise (none, another account's, unreadable; the sign-in run out or signed
 * out of, or another one since, whoever's). With no word on either side, a cloud that sets none, the cache's owner
 * alone decides.
 */
export const keptSession = (storage: CacheStorage, carried?: string): KeptSession | null => {
  try {
    const raw: unknown = JSON.parse(storage.getItem(SESSION_KEY) ?? "null");
    if (raw === null || typeof raw !== "object") return null;
    const { email, teams, mark } = raw as { email?: unknown; teams?: unknown; mark?: unknown };
    if (typeof email !== "string" || !Array.isArray(teams) || teams.length === 0 || readIndex(storage)?.owner !== email) return null;
    if ((typeof mark === "string" ? mark : undefined) !== carried) return null;
    const ok = teams.every((t: unknown) => typeof t === "object" && t !== null && ["id", "name", "url"].every((k) => typeof (t as Record<string, unknown>)[k] === "string"));
    return ok ? { email, teams: teams as KeptSession["teams"], ...(carried === undefined ? {} : { mark: carried }) } : null;
  } catch {
    return null;
  }
};

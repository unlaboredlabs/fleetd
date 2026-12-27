// The person's messages waiting to go, in this browser: one key of localStorage each, by workspace, under the account
// that wrote them. Apart from the chats' cache (cache.ts), so clearing or rewriting that never touches them: they stay
// while a workspace's company sign-in is due and when a session ran out, and go once sent, at a sign-out, and when
// another account signs in here. Read and written at once, so a page has them before its workspace's first word, and
// one key each, so no tab writes over another's. One that finds that storage full goes to a database of its own.
import type { UnsentIo } from "../shared/cache";
import type { CacheStorage, TextDb } from "./cache";

/** The account they are of; and each message, by its workspace and its own id. */
export const UNSENT_KEYS = ["fleetd.web.unsent", "fleetd.web.unsent."] as const;
const [OWNER, ITEMS] = UNSENT_KEYS;
export const UNSENT_DB_NAME = "fleetd-web-unsent";
const itemsOf = (teamId: string) => `${ITEMS}${teamId}.`;

/** Whose messages wait here; null: nobody's. */
export const unsentOwner = (storage: CacheStorage): string | null => storage.getItem(OWNER);

/** From here on `email`'s; whatever another account left is gone first (claimKept). */
export const ownUnsent = (storage: CacheStorage, email: string, makeRoom: () => void): void => {
  if (unsentOwner(storage) !== email) set(storage, OWNER, email, makeRoom);
};

/** Whether it was written; `makeRoom` clears what matters less when the storage is full. */
const set = (storage: CacheStorage, key: string, text: string, makeRoom: () => void): boolean => {
  for (const before of [() => undefined, makeRoom]) {
    try {
      before();
      storage.setItem(key, text);
      return true;
    } catch {
      // Full, or it keeps nothing.
    }
  }
  return false;
};

/**
 * One workspace's, for a page of `email`'s: nothing once the browser is nobody's (signed out) or another account's.
 * `db`: UNSENT_DB_NAME's, for what the storage has no room for.
 */
export const unsentOf = (storage: CacheStorage, email: string, teamId: string, db: TextDb | null, makeRoom: () => void): UnsentIo => {
  const prefix = itemsOf(teamId);
  const mine = () => unsentOwner(storage) === email;
  return {
    all: () => {
      if (!mine()) return [];
      const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
      return keys.flatMap((key) => (key?.startsWith(prefix) ? (storage.getItem(key) ?? []) : []));
    },
    rest: async () => {
      const found = mine() ? await db?.all(prefix).catch(() => []) : undefined;
      return mine() ? (found ?? []) : [];
    },
    put: (id, text) => {
      if (!mine()) return false;
      if (set(storage, prefix + id, text, makeRoom)) return true;
      if (db === null) return false;
      return db.put(prefix + id, text).then(
        // Signed out in another tab while it was written: it goes again.
        () => mine() || db.delete(prefix + id).then(() => false),
        () => false,
      );
    },
    delete: (id) => {
      if (!mine()) return;
      storage.removeItem(prefix + id);
      void db?.delete(prefix + id).catch(() => undefined);
    },
  };
};

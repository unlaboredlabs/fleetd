// The person's messages waiting to go, in this browser: one key of localStorage each, by workspace, under the account
// that wrote them. Apart from the chats' cache (cache.ts), so clearing or rewriting that never touches them: they stay
// while a workspace's company sign-in is due and when a session ran out, and go once sent, at a sign-out, and when
// another account signs in here. Read and written at once, so a page has them before its workspace's first word, and
// one key each, so no tab writes over another's.
import type { UnsentIo } from "../shared/cache";
import type { CacheStorage } from "./cache";

/** The account they are of; and each message, by its workspace and its own id. */
export const UNSENT_KEYS = ["fleetd.web.unsent", "fleetd.web.unsent."] as const;
const [OWNER, ITEMS] = UNSENT_KEYS;
const itemsOf = (teamId: string) => `${ITEMS}${teamId}.`;

/** Whose messages wait here; null: nobody's. */
export const unsentOwner = (storage: CacheStorage): string | null => storage.getItem(OWNER);

/** From here on `email`'s; whatever another account left is gone first (claimKept). */
export const ownUnsent = (storage: CacheStorage, email: string): void => {
  try {
    if (unsentOwner(storage) !== email) storage.setItem(OWNER, email);
  } catch {
    // A browser that keeps nothing: what waits goes with the page.
  }
};

/**
 * One workspace's, for a page of `email`'s: nothing once the browser is nobody's (signed out) or another account's.
 * `makeRoom` clears what matters less when the browser's storage is full.
 */
export const unsentOf = (storage: CacheStorage, email: string, teamId: string, makeRoom: () => void): UnsentIo => {
  const prefix = itemsOf(teamId);
  const mine = () => unsentOwner(storage) === email;
  return {
    all: () => {
      if (!mine()) return [];
      const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
      return keys.flatMap((key) => (key?.startsWith(prefix) ? (storage.getItem(key) ?? []) : []));
    },
    put: (id, text) => {
      if (!mine()) return;
      try {
        storage.setItem(prefix + id, text);
      } catch {
        makeRoom();
        try {
          storage.setItem(prefix + id, text);
        } catch {
          // No room even so: it goes with the page.
        }
      }
    },
    delete: (id) => {
      if (mine()) storage.removeItem(prefix + id);
    },
  };
};

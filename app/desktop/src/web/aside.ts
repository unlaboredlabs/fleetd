// A workspace whose company sign-in is due again: what the browser kept of it goes (cache.ts), its messages waiting to
// go stay (unsent.ts). Loaded only while one is due.
import type { UnsentIo } from "../shared/cache";
import { CACHE_INDEX_KEY, clearKeysBut, deleteIdb, dropCaches, hasIdbOpen, indexText, itemKey, openCacheDb, PREFIX, PREVIEWS_DB_NAME, readIndex, runtimeIdb, runtimeTab, SESSION_KEY, STAYS, WAITING_KEY, WAITS, type CacheStorage, type Index } from "./cache";
import { unsentOf } from "./unsent";

/**
 * Before claimKept, the teams whose company sign-in is `due` again: out of reach until then, so what was kept of them
 * goes, and what names chats of any team as when a session ends. The account's other teams keep their caches, and the
 * messages waiting to go wait on where they are. Asked again by every page while one is due, so one cut short is
 * finished.
 */
export const setAside = async (storage: CacheStorage, email: string, due: readonly string[], idb: IDBFactory | undefined = runtimeIdb(), tab: CacheStorage | undefined = runtimeTab()): Promise<void> => {
  const index = readIndex(storage);
  if ((index?.owner ?? storage.getItem(WAITING_KEY)) !== email) return;
  const kept: Index = index ?? { owner: email, teams: [], due: [] };
  const gone = kept.teams.filter((t) => due.includes(t));
  if (gone.length === 0 && due.every((t) => kept.due.includes(t))) return;
  const put = (teams: readonly string[]) => {
    try {
      storage.setItem(CACHE_INDEX_KEY, indexText({ owner: email, teams, due: [...new Set([...kept.due, ...due])] }));
    } catch {
      // The browser's storage is full: said below, once there is room.
    }
  };
  // First, so a tab still open on one of them keeps nothing of it from here on.
  put(kept.teams);
  deleteIdb(PREVIEWS_DB_NAME, idb);
  clearKeysBut([...STAYS, ...WAITS, CACHE_INDEX_KEY, `${PREFIX}.`], storage, tab);
  // The next page reads its session first, which says what is due.
  storage.removeItem(SESSION_KEY);
  const db = hasIdbOpen(idb) ? openCacheDb(idb) : null;
  for (const team of gone) {
    try {
      const fallback = storage.getItem(itemKey(team));
      storage.removeItem(itemKey(team));
      carry(fallback ?? (await db?.get(team)) ?? null, unsentOf(storage, email, team, () => dropCaches(storage)));
      await db?.delete(team);
    } catch {
      // The browser wouldn't: nothing reads it, and the team's next cache is written over it.
    }
  }
  db?.close();
  // Signed out in another tab meanwhile: nothing more is said of the account.
  const now = readIndex(storage);
  if (now?.owner === email) put(now.teams.filter((t) => !gone.includes(t)));
};

/** The messages waiting to go in a cache of an older build, which kept them there, to their own place. */
const carry = (text: string | null, unsent: UnsentIo): void => {
  const { sends = {} } = JSON.parse(text ?? "{}") as { readonly sends?: Readonly<Record<string, readonly { readonly clientRequestId: string }[]>> };
  for (const [key, rows] of Object.entries(sends)) for (const send of rows) unsent.put(send.clientRequestId, JSON.stringify({ key, send }));
};

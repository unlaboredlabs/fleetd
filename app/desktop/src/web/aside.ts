// A workspace whose company sign-in is due again: what the browser kept of it goes (cache.ts), its messages waiting to
// go stay (unsent.ts). And before any cache goes, what an older build still kept in it of those moves there. Loaded only
// when either is to do.
import { CACHE_INDEX_KEY, clearKeysBut, deleteIdb, dropCaches, hasIdbOpen, indexText, itemKey, openCacheDb, PREFIX, PREVIEWS_DB_NAME, readIndex, runtimeIdb, runtimeTab, SESSION_KEY, STAYS, WAITING_KEY, WAITS, type CacheStorage, type Index } from "./cache";
import { ownUnsent, UNSENT_DB_NAME, unsentOf, unsentOwner } from "./unsent";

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
  const moved = await moveSends(storage, email, gone, idb);
  const db = hasIdbOpen(idb) ? openCacheDb(idb) : null;
  for (const team of moved) {
    storage.removeItem(itemKey(team));
    // The browser wouldn't: nothing reads it, and the team's next cache is written over it.
    await db?.delete(team).catch(() => undefined);
  }
  db?.close();
  // Signed out in another tab meanwhile: nothing more is said of the account.
  const now = readIndex(storage);
  if (now?.owner === email) put(now.teams.filter((t) => !moved.includes(t)));
};

/**
 * The messages waiting to go in the caches of `teams`, where builds before unsent.ts kept them, to their own place.
 * Deletes nothing, and writes over none that is there. Returns the teams whose cache may go: each of its messages is kept there now, or it had none.
 */
export const moveSends = async (storage: CacheStorage, email: string, teams: readonly string[], idb: IDBFactory | undefined = runtimeIdb()): Promise<readonly string[]> => {
  const makeRoom = () => dropCaches(storage);
  if (unsentOwner(storage) === null) ownUnsent(storage, email, makeRoom);
  const [db, unsentDb] = hasIdbOpen(idb) ? [openCacheDb(idb), openCacheDb(idb, UNSENT_DB_NAME)] : [null, null];
  const moved: string[] = [];
  for (const team of teams) {
    try {
      const unsent = unsentOf(storage, email, team, unsentDb, makeRoom);
      // One there already is newer than the cache's: it may say an earlier call was cut off.
      const there = new Set([...unsent.all(), ...(await unsent.rest())].map((text) => (JSON.parse(text) as Waiting).send.clientRequestId));
      let all = true;
      for (const { key, send } of sendsIn(storage.getItem(itemKey(team)) ?? (await db?.get(team)) ?? "{}")) if (!there.has(send.clientRequestId)) all = (await unsent.put(send.clientRequestId, JSON.stringify({ key, send }))) && all;
      if (all) moved.push(team);
    } catch {
      // The browser's database didn't answer: what it holds stays.
    }
  }
  db?.close();
  unsentDb?.close();
  return moved;
};

interface Waiting {
  readonly key: string;
  readonly send: { readonly clientRequestId: string };
}

const sendsIn = (cache: string): readonly Waiting[] => {
  try {
    const { sends = {} } = JSON.parse(cache) as { readonly sends?: Readonly<Record<string, readonly Waiting["send"][]>> };
    return Object.entries(sends).flatMap(([key, rows]) => rows.map((send) => ({ key, send })));
  } catch {
    return [];
  }
};

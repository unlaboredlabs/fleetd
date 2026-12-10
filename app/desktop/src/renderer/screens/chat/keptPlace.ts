// Where the reader was in each chat scrolled back from its newest message, kept across a reload (a renderer hot
// update) and a restart (a downloaded build). Neither waits on a chat read far back (held.ts): people leave one
// scrolled back for hours. So the page writes the shown chat's place as it goes (pagehide, as drafts.ts writes its
// words), and the chat opens there again when it comes back (ChatScreen). A place is a message and how far down its row
// the view's top was, so the same line is at the top again however the rows above it measure. Only a place written in
// the last few minutes comes back, and once: a chat opened the next day, or again later, opens at its end. Pure but
// for `window`'s events, so tested (keptPlace.test.ts).

/** The message at the view's top, by id, and the view's top's distance below its row's top, px. */
export interface Place {
  readonly id: string;
  readonly top: number;
}

const STORAGE_KEY = "fleetd.chatPlaces.v1";
/** How long a written place comes back: a reload takes a second or two, a restart into an update a few. */
export const PLACE_KEPT_MS = 10 * 60_000;

/** Each chat's place by key, with when its window wrote it: every window of the app shares the page's storage, and
 * each writes only the chats it shows (a session or menu bar window shows none), leaving the others'. */
type Saved = Readonly<Record<string, Place & { readonly at: number }>>;

const isPlace = (p: unknown): p is Place & { at: number } => {
  if (typeof p !== "object" || p === null) return false;
  const { id, top, at } = p as { id?: unknown; top?: unknown; at?: unknown };
  return typeof id === "string" && id !== "" && typeof top === "number" && Number.isFinite(top) && typeof at === "number";
};

const read = (storage: Pick<Storage, "getItem">): Saved => {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, Place & { at: number }] => isPlace(e[1])));
  } catch {
    return {};
  }
};

const fresh = (at: number, now: number): boolean => now - at >= 0 && now - at <= PLACE_KEPT_MS;

const write = (storage: Pick<Storage, "setItem" | "removeItem">, saved: Saved): void => {
  try {
    if (Object.keys(saved).length === 0) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Storage full or refused: the chat opens at its end, as before.
  }
};

/**
 * A window's chats' places as of `now`: `places` for those of `shown` read back (none for one at its end, whose
 * earlier place goes). Other chats' places stay as another window (or an earlier page) wrote them, while fresh.
 */
export function writePlaces(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  shown: ReadonlySet<string>,
  places: ReadonlyMap<string, Place>,
  now: number,
): void {
  const kept = Object.entries(read(storage)).filter(([k, p]) => !shown.has(k) && !places.has(k) && fresh(p.at, now));
  write(storage, Object.fromEntries([...kept, ...[...places].map(([k, { id, top }]) => [k, { id, top, at: now }] as const)]));
}

/** Chat `key`'s place written less than PLACE_KEPT_MS before `now`, once: it is gone from storage after. */
export function takePlace(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, key: string, now: number): Place | undefined {
  const saved = read(storage);
  const place = saved[key];
  if (place === undefined) return undefined;
  write(storage, Object.fromEntries(Object.entries(saved).filter(([k]) => k !== key)));
  return fresh(place.at, now) ? { id: place.id, top: place.top } : undefined;
}

/** The shown chats' lists (a pooled one registers while it is the active one), each reading its place now: undefined
 * at its end. */
const readers = new Map<object, { readonly key: string; readonly place: () => Place | undefined }>();

/** Chat `key`'s list reads its place with `place` when the page goes; the returned function stops that. */
export function keepPlace(key: string, place: () => Place | undefined): () => void {
  const me = {};
  readers.set(me, { key, place });
  return () => void readers.delete(me);
}

/** The chats this window shows now, by key: those its flush writes or clears. */
export function shownNow(): Set<string> {
  return new Set([...readers.values()].map((r) => r.key));
}

/** Every shown chat's place now, by key (the first list of a key that has one). */
export function placesNow(): Map<string, Place> {
  const out = new Map<string, Place>();
  for (const { key, place } of readers.values()) {
    if (out.has(key)) continue;
    const p = place();
    if (p !== undefined) out.set(key, p);
  }
  return out;
}

/** The page's storage, or none (a sandbox that refuses it). */
export const pageStorage = (): Storage | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
};

const flush = (): void => {
  const storage = pageStorage();
  if (storage !== undefined) writePlaces(storage, shownNow(), placesNow(), Date.now());
};

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
}

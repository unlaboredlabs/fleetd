// This phone's chat prefs (prefs.ts) on disk, as one small JSON file in the app's documents, and the hook the screens
// read them with. Written after each change; a file that can't be read starts from nothing. The muted chats also go to
// the keychain for the Notification Service Extension (vault.ts saveMuted), which reads them once the
// notification-actions change lands; until then Mute only affects the count in the app.
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import type { PinStore } from "./pins";
import { readOwner, type ReadStore } from "./reads";
import type { SectionStore } from "./sections";
import { hubPinStore, hubSectionStore, noPrefs, ownReadStore, parsePrefs, reducePrefs, type HubOrigin, type Prefs, type PrefsAction } from "./prefs";
import { saveMuted } from "./vault";

let prefs: Prefs = noPrefs;
let loaded = false;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const file = (): File => new File(Paths.document, "chats.json");

const ensureLoaded = (): Prefs => {
  if (loaded) return prefs;
  loaded = true;
  try {
    const f = file();
    if (f.exists) prefs = parsePrefs(JSON.parse(f.textSync()) as unknown);
  } catch {
    prefs = noPrefs;
  }
  return prefs;
};

/** Snapshot read without subscribing (for one-shot reads like readAtOpen). */
export const getPrefs = (): Prefs => ensureLoaded();

export const dispatchPrefs = (action: PrefsAction): void => {
  const cur = ensureLoaded();
  const next = reducePrefs(cur, action);
  if (next === cur) return;
  const muted = next.muted !== cur.muted;
  prefs = next;
  for (const l of listeners) l();
  if (muted) void saveMuted(prefs.muted).catch(() => undefined);
  if (writeTimer !== null) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    void file()
      .write(JSON.stringify(prefs))
      .catch(() => undefined);
  }, 150);
};

const subscribe = (l: () => void) => {
  ensureLoaded();
  listeners.add(l);
  return () => listeners.delete(l);
};

export const usePrefs = (): Prefs => useSyncExternalStore(subscribe, ensureLoaded);

/** Each change of the prefs, with them before and after: notifications.ts clears a chat read here. */
export const onPrefs = (listener: (now: Prefs, was: Prefs) => void): (() => void) => {
  let was = ensureLoaded();
  return subscribe(() => {
    const now = prefs;
    listener(now, was);
    was = now;
  });
};

/** A hub's session's copy of its pinned chats (pins.ts): the prefs' own, so the list follows it. */
export const pinStoreFor = (hub: HubOrigin): PinStore => hubPinStore(ensureLoaded, dispatchPrefs, hub);

/** How far each chat was read, for a sign-in's session to keep with the hub's own marks (reads.ts): the prefs' own. */
export const readStoreFor = (hub: HubOrigin, key: string): ReadStore => ownReadStore(ensureLoaded, dispatchPrefs, onPrefs, readOwner(hub, key));

/** The sign-ins saved on this phone, read at launch: each keeps what an older build muted for all of them. */
export const sharePrefs = (saved: readonly { readonly hub: HubOrigin; readonly key: string }[]): void => dispatchPrefs({ t: "share", owners: saved.map((s) => readOwner(s.hub, s.key)) });

/** The sign-in shown, as it changes: the marks and mutes in the prefs are its own from here on. Null: none, and nobody's. */
export const readAs = (shown: { readonly hub: HubOrigin; readonly key: string } | null): void =>
  dispatchPrefs({ t: "readAs", owner: shown === null ? "nobody" : readOwner(shown.hub, shown.key) });

/** A hub's session's copy of the person's sections (sections.ts): the prefs' own, so the list follows it. */
export const sectionStoreFor = (hub: HubOrigin): SectionStore => hubSectionStore(ensureLoaded, dispatchPrefs, hub);

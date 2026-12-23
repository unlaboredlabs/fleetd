// What the person last looked at in each project's chat: the newest message seq it showed. The sidebar sets a
// project bold while its chat has a newer one. This app keeps it in localStorage, across launches, and meets the hub's
// own marks, which your other devices share, in the sidebar (screens/shell/reads.ts). Two people may use one browser,
// so each one's are kept under their id; those from before that, or from before the hub said who you are, are nobody's
// until the next person it names.
import { useSyncExternalStore } from "react";
import { SEEN_KEY, seenOwned } from "../../../shared/seenChats";
import { FIRST_HUB } from "../../../shared/hubs";

export type Seen = Readonly<Record<string, number>>;

const KEY = SEEN_KEY;

const read = (): Seen => {
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number"));
  } catch {
    return {};
  }
};

let seen: Seen | undefined;
const listeners = new Set<() => void>();

const current = (): Seen => (seen ??= read());

/** Where `me`'s mark of a chat is kept, `chat` its key on any hub (react.tsx hubKey); nobody's while `me` isn't known. */
export const seenKey = (me: string | undefined, chat: string): string => (me === undefined ? chat : `${me} ${chat}`);

/** `me`'s mark of a chat; nobody's stands in until it is theirs (`adoptSeen`). */
export const seenIn = (all: Seen, me: string | undefined, chat: string): number | undefined => all[seenKey(me, chat)] ?? all[chat];

/** The marks of `hub`'s chats that are nobody's yet are `me`'s from here on. */
export const adoptSeen = (hub: string, me: string): void => {
  const of = (chat: string) => (hub === FIRST_HUB ? !chat.slice(0, chat.indexOf("/")).includes(":") : chat.startsWith(`${hub}:`));
  const found = Object.entries(current()).filter(([k]) => !seenOwned(k) && of(k));
  if (found.length === 0) return;
  const gone = new Set(found.map(([k]) => k));
  const kept: Record<string, number> = Object.fromEntries(Object.entries(current()).filter(([k]) => !gone.has(k)));
  for (const [chat, seq] of found) kept[seenKey(me, chat)] = Math.max(seq, kept[seenKey(me, chat)] ?? 0);
  save(kept);
};

/**
 * Records `marks` (project key → seq) where they are newer, or the first for a project. Without storage the marks
 * last until the window closes.
 */
export const markSeen = (marks: Readonly<Record<string, number>>): void => {
  const before = current();
  const changed = Object.entries(marks).filter(([k, seq]) => (before[k] ?? -1) < seq);
  if (changed.length === 0) return;
  save({ ...before, ...Object.fromEntries(changed) });
};

const save = (marks: Seen): void => {
  seen = marks;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(seen));
  } catch {
    // Kept in memory only.
  }
  for (const l of listeners) l();
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useSeen = (): Seen => useSyncExternalStore(subscribe, current);

/** The seq `me` last saw in one project's chat, read once (the chat reads it as it opens, before it is marked seen). */
export const seenOf = (me: string | undefined, chat: string): number | undefined => seenIn(current(), me, chat);

/** Forgets what is held in memory: the marks are read from storage again (tests). */
export const resetSeen = (): void => {
  seen = undefined;
};

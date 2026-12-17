// The questions you hid from a chat's top bar (its ×): per chat, the lead message whose questions the bar stops
// saying, until the lead asks in a newer one. This app's own memory, not the hub's, so it lives in localStorage and
// lasts across restarts, as Activity's seen marks do (screens/activity/seen.ts).
import { useMemo, useSyncExternalStore } from "react";

const KEY = "fleetd.hiddenWaits";

type HiddenWait = { message: string; through: number };

const parse = (value: string): Readonly<Record<string, HiddenWait>> => {
  try {
    const raw = JSON.parse(value) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const marks: Record<string, HiddenWait> = {};
    for (const [key, mark] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof mark === "string") marks[key] = { message: mark, through: 0 };
      else if (typeof mark === "object" && mark !== null && "message" in mark && typeof mark.message === "string" && "through" in mark && typeof mark.through === "number") {
        marks[key] = { message: mark.message, through: mark.through };
      }
    }
    return marks;
  } catch {
    return {};
  }
};

/** The marks when storage refused them; storage is read otherwise, so another window's count too. */
let held: string | undefined;
const listeners = new Set<() => void>();
const current = () => {
  try {
    return held ?? window.localStorage.getItem(KEY) ?? "{}";
  } catch {
    return "{}";
  }
};

/** Hides the questions of `message` in `chat` ("<machine>/<project>"). Without storage it lasts the window. */
export const hideWait = (chat: string, message: string, through = 0): void => {
  const next = JSON.stringify({ ...parse(current()), [chat]: { message, through } });
  try {
    window.localStorage.setItem(KEY, next);
    held = undefined;
  } catch {
    held = next;
  }
  for (const l of listeners) l();
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useHiddenWaits = () => {
  const value = useSyncExternalStore(subscribe, current);
  return useMemo(() => parse(value), [value]);
};

export const useHiddenWait = (chat: string): string | undefined => useHiddenWaits()[chat]?.message;

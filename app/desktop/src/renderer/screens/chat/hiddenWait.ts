// The questions you dismissed from a chat's top bar (its ×): per chat, the lead message whose questions the bar and the
// row's dot stop saying at once, offline too, until the hub has dismissed them for each of your devices (shell/HandMarks.tsx)
// and the chat waits on nobody. A hub from before it could leaves them hidden here alone, until the lead asks in a
// newer message.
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
export const hideWait = (chat: string, message: string, through = 0): void => save({ ...parse(current()), [chat]: { message, through } });

/** Forgets what was hidden in `chat`: it waits on nothing any more. */
export const forgetWait = (chat: string): void => save(Object.fromEntries(Object.entries(parse(current())).filter(([key]) => key !== chat)));

const save = (marks: Readonly<Record<string, HiddenWait>>): void => {
  const next = JSON.stringify(marks);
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

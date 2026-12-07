// Settings › General › Compact mode: the Agents panel as a swarm of marks rather than rows (Swarm.tsx). Off by default;
// a choice kept on this device, like the theme, and taken at once by the panel beside Settings.
import { useSyncExternalStore } from "react";

const KEY = "fleetd.compact";

const read = (): boolean => {
  try {
    return window.localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
};

let on: boolean | undefined;
const listeners = new Set<() => void>();

const current = (): boolean => (on ??= read());

export function setCompact(next: boolean): void {
  on = next;
  try {
    if (next) window.localStorage.setItem(KEY, "on");
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage can be unavailable (a locked profile); the choice still holds for this run.
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useCompact = (): boolean => useSyncExternalStore(subscribe, current);

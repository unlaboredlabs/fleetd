// Whether Move to the cloud's sheet is open: one flag for the window, set by the Workspace group's last row and by
// Settings search, whose results replace that row while the search is on.
import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();
const set = (next: boolean) => {
  if (open === next) return;
  open = next;
  for (const l of listeners) l();
};

export const openMove = (): void => set(true);
export const closeMove = (): void => set(false);
export const isMoveOpen = (): boolean => open;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useMoveOpen = (): boolean => useSyncExternalStore(subscribe, isMoveOpen);

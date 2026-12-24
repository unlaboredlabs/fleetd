// Whether Connections is open: one state for the window, set by the sidebar's button, `#/connections`, the palette and
// the links that send people here from what it replaced (a bot's settings, Settings search). A bot's ask for a service
// opens it at that service.
import { useSyncExternalStore } from "react";
import type { Connect } from "../../../shared/contracts/connect";

let open: boolean | Connect = false;
const listeners = new Set<() => void>();
const set = (next: boolean | Connect) => {
  if (open === next) return;
  open = next;
  for (const l of listeners) l();
};

export const openConnections = (): void => set(true);
export const connectService = (service: Connect): void => set(service);
export const closeConnections = (): void => set(false);

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useConnectionsOpen = (): boolean | Connect => useSyncExternalStore(subscribe, () => open);

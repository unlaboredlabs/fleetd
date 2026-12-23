// What each hub's always-mounted watcher (HubWatch in Shell.tsx) found, for what spans every hub: the sidebar's
// groups, the commands that step through projects, `#/`'s last project and the Dock badge. A tiny external store,
// so each hub publishes from inside its own scope and the frame reads them all.
import { replaceEqualDeep } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { HubState } from "../../../shared/hub";
import type { HubId } from "../../../shared/hubs";
import type { SidebarProject } from "./model";

export interface HubRows {
  /** Undefined until that hub's projects loaded. */
  readonly projects: ReadonlyArray<SidebarProject> | undefined;
  /** Its part of the app icon's number (reads.ts); undefined while unknown. */
  readonly count: number | undefined;
  readonly state: HubState;
}

let rows: ReadonlyMap<HubId, HubRows> = new Map();
const listeners = new Set<() => void>();

/**
 * `next`, each row equal to `before`'s row of its key kept as that one's object (replaceEqualDeep), and `before` itself
 * when no row changed: the rows an event didn't change keep their objects wherever they moved to (a chat with a new
 * line goes to the top, and every row it passes moves down one), so the sidebar's memoized rows aren't drawn again.
 */
export const sharedRows = <T extends { readonly key: string }>(before: ReadonlyArray<T> | undefined, next: ReadonlyArray<T> | undefined): ReadonlyArray<T> | undefined => {
  if (before === undefined || next === undefined) return next;
  const byKey = new Map(before.map((r) => [r.key, r]));
  const kept = next.map((r) => {
    const was = byKey.get(r.key);
    return was === undefined ? r : replaceEqualDeep(was, r);
  });
  return kept.length === before.length && kept.every((r, i) => r === before[i]) ? before : kept;
};

export const publishRows = (hub: HubId, given: HubRows): void => {
  const held = rows.get(hub);
  const next = { ...given, projects: sharedRows(held?.projects, given.projects) };
  if (held !== undefined && held.projects === next.projects && held.count === next.count && held.state === next.state) return;
  rows = new Map(rows).set(hub, next);
  for (const l of listeners) l();
};

export const dropRows = (hub: HubId): void => {
  if (!rows.has(hub)) return;
  const next = new Map(rows);
  next.delete(hub);
  rows = next;
  for (const l of listeners) l();
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useHubRows = (): ReadonlyMap<HubId, HubRows> => useSyncExternalStore(subscribe, () => rows);

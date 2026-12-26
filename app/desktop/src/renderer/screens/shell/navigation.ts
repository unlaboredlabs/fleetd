// Navigation is the hash (routes.ts). With several hubs a route names its hub (`?at=<id>`), and one that doesn't is
// on the hub of the screen before it in this tab: a move in place to `#/settings/agents` stays on that screen's hub.
// A link can open in a new tab, which has no screen before it, so every link names its hub (useHref); an old one that
// names none is on the hub that has its bot (botHub.ts). With one hub, no route names it and the hashes are as they
// always were.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { FIRST_HUB, type HubId } from "../../../shared/hubs";
import { useLinkHub } from "../../src/data/react";
import { onHub, parseHash, toHash, type Screen } from "./routes";

/** A screen with its hub known. */
export type Routed = Screen & { readonly at: HubId };

let hubs: readonly HubId[] = [FIRST_HUB];
/** Where this window keeps the hub it is on, so a reload opens the team the person picked, not the first. */
const KEPT_HUB = "fleetd.route.hub";
const keptHub = (): HubId | null => {
  try {
    return typeof window === "undefined" ? null : ((window.sessionStorage.getItem(KEPT_HUB)) ?? null);
  } catch {
    return null;
  }
};

/** The hub of the last route that named one, this window's kept one at its start. */
let current: HubId | null = keptHub();

/** The app's hubs, in sidebar order (the shell sets them as they change). */
export const setRouteHubs = (ids: readonly HubId[]): void => {
  hubs = ids.length === 0 ? [FIRST_HUB] : ids;
};

/** `screen` on its hub: the one it names, else the one before, else the first; a hub since removed is the first. */
export const routed = (screen: Screen): Routed => {
  if (screen.at !== undefined && screen.at !== current) {
    current = screen.at;
    try {
      window.sessionStorage.setItem(KEPT_HUB, current);
    } catch {
      // No storage (a locked-down browser): it holds for this page's life only.
    }
  }
  const at = screen.at ?? current;
  return { ...screen, at: at !== null && hubs.includes(at) ? at : (hubs[0] ?? FIRST_HUB) };
};

const subscribe = (onChange: () => void): (() => void) => {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
};

/** The last hash that names a screen: what New project (`#/projects/add`) or Connections, a modal over it, leaves on screen. */
let behind = "#/";

/** The modals a route opens over the screen before it, which stays mounted as it was. */
const OVER: ReadonlyArray<Screen["id"]> = ["projects.add", "connections"];

/** The hash of the screen on show: a modal's is the one it opened over, so that screen stays mounted as it was. */
export const screenHash = (): string => {
  const hash = window.location.hash;
  if (OVER.includes(parseHash(hash).id)) return behind;
  behind = hash;
  return hash;
};

export const useRoute = (): Routed => {
  const hash = useSyncExternalStore(subscribe, screenHash);
  return useMemo(() => routed(parseHash(hash)), [hash]);
};

export const currentRoute = (): Routed => routed(parseHash(window.location.hash));

/**
 * Whether the screen on show names its hub (`?at=`). Its home is then that hub's own (Get started's Later), while a
 * bare `#/` is the last bot opened on any hub.
 */
export const useNamesHub = (): boolean => useSyncExternalStore(subscribe, () => parseHash(screenHash()).at !== undefined);

/** What says which hub the screen on show is on: its address, the tab (a screen before it named one), or nothing. */
export type HubSaid = "address" | "tab" | null;

/** Read as it renders, after setRouteHubs and useRoute: an address naming a hub since removed says nothing. */
export const useHubSaid = (): HubSaid =>
  useSyncExternalStore(subscribe, () => {
    const at = parseHash(screenHash()).at;
    return at !== undefined && hubs.includes(at) ? "address" : current !== null && hubs.includes(current) ? "tab" : null;
  });

/** The hash for `screen`: on the hub it names or the current one, said only when there are several. */
export const hashFor = (screen: Screen): string => {
  return toHash(onHub(screen, hubs.length > 1 ? (screen.at ?? currentRoute().at) : undefined));
};

/**
 * The address of every link on screen: it names the workspace the link is in, once there are several, so it opens the
 * same bot in a new tab, which remembers no workspace of its own.
 */
export const useHref = (): ((screen: Screen) => string) => {
  const at = useLinkHub();
  return useCallback((screen) => toHash(onHub(screen, at)), [at]);
};

/** This window as it opens, with no workspace of its own yet: what a new tab is, for tests. */
export const resetRouteHub = (): void => {
  window.sessionStorage.removeItem(KEPT_HUB);
  current = null;
};

/**
 * Back to `to`: to the entry of the browser's history that shows it, when there is one behind this with only screens
 * `past` skips between, so the browser's own Back never returns to what was just left; else in this entry's place (a
 * link straight here, a browser without the Navigation API).
 */
export const goBack = (to: Screen, past: (screen: Screen) => boolean = () => true): void => {
  const current = "navigation" in window ? window.navigation.currentEntry : null;
  if (current) {
    const entries = window.navigation.entries();
    for (let index = current.index - 1; index >= 0; index--) {
      const entry = entries[index];
      if (!entry?.sameDocument || !entry.url) break;
      const screen = parseHash(new URL(entry.url).hash);
      if (hashFor(screen) === hashFor(to)) return window.history.go(index - current.index);
      if (!past(screen)) break;
    }
  }
  navigate(to, { replace: true });
};

/** `replace` for moves Back shouldn't return to (resolving home to a project, a redirect). */
export const navigate = (screen: Screen, options?: { replace?: boolean }): void => {
  const hash = hashFor(screen);
  // The hub it goes to is the current one from here, even before the page reads the new hash.
  if (screen.at !== undefined) routed(screen);
  if (hash === window.location.hash) return;
  if (options?.replace === true) window.location.replace(hash);
  else window.location.hash = hash;
};

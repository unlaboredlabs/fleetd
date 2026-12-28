// The desktop app's windows that show no hub's screens. Neither is a page of the web app (a browser has no Mac to set
// up, nor a menu bar), whose build takes src/web/ownWindow.ts in place of this file.
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";

// Set up this Mac for agents has a window of its own (main opens it on `#/mac-setup`), with no hub in it.
const MacSetup = lazy(() => import("../screens/macSetup/MacSetup").then((m) => ({ default: m.MacSetup })));
// The agents' Mac's menu bar popover too (main opens it on `#/menubar`): it picks its own hub.
const MenuBarWindow = lazy(() => import("../screens/menuBar/MenuBar").then((m) => ({ default: m.MenuBarWindow })));
type OwnWindow = "mac-setup" | "menubar";
const ownWindowOf = (hash: string): OwnWindow | null => (hash.startsWith("#/mac-setup") ? "mac-setup" : hash.startsWith("#/menubar") ? "menubar" : null);
// Once on one, the window stays on it, whatever the shell then makes of the route. Heard before the shell's own
// listener is (it registers as it mounts), so its redirect of a route it doesn't know never wins.
let ownWindow = ownWindowOf(window.location.hash);
const ownWindowListeners = new Set<() => void>();
window.addEventListener("hashchange", () => {
  const next = ownWindowOf(window.location.hash);
  if (ownWindow !== null || next === null) return;
  ownWindow = next;
  for (const listener of ownWindowListeners) listener();
});
const onOwnWindowChange = (changed: () => void) => {
  ownWindowListeners.add(changed);
  return () => ownWindowListeners.delete(changed);
};

/** What this window shows in place of the app, if it is one of these. */
export const useOwnWindow = (): ReactNode => {
  const own = useSyncExternalStore(onOwnWindowChange, () => ownWindow);
  return own === null ? null : <Suspense fallback={<div aria-busy="true" />}>{own === "menubar" ? <MenuBarWindow /> : <MacSetup />}</Suspense>;
};

import { lazy, Suspense, useSyncExternalStore } from "react";
import { FIRST_HUB } from "../../shared/hubs";
import { renderRef } from "../screens/refs/RefChip";
import { useBotPlace } from "../screens/shell/botHub";
import { MissingBot } from "../screens/shell/screens";
import { Shell } from "../screens/shell/Shell";
import { parseHash } from "../screens/shell/routes";
import { RefsContext } from "../ui";
import { HubScope, useHubs } from "./data/react";
import { onWeb } from "./web";

// A session's own window (main opens it on `#/session/…`) shows that session alone; every other window is the app.
const SessionWindow = lazy(() => import("../screens/sessions/SessionWindow").then((m) => ({ default: m.SessionWindow })));
// Set up this Mac for agents has a window of its own too (main opens it on `#/mac-setup`), with no hub in it.
const MacSetup = lazy(() => import("../screens/macSetup/MacSetup").then((m) => ({ default: m.MacSetup })));
// The agents' Mac's menu bar popover too (main opens it on `#/menubar`): it picks its own hub.
const MenuBarWindow = lazy(() => import("../screens/menuBar/MenuBar").then((m) => ({ default: m.MenuBarWindow })));
type OwnWindow = "mac-setup" | "menubar";
// Neither is a page of the web app (src/web): a browser has no Mac to set up, nor a menu bar.
const ownWindowOf = (hash: string): OwnWindow | null => (onWeb() ? null : hash.startsWith("#/mac-setup") ? "mac-setup" : hash.startsWith("#/menubar") ? "menubar" : null);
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
const useOwnWindow = () => useSyncExternalStore(onOwnWindowChange, () => ownWindow);
const opened = parseHash(window.location.hash);

// main.tsx wraps this in the hubs' data layers and the design system's providers. Every id in words a person reads
// shows as its chip (screens/refs).
export const App = () => (
  <RefsContext.Provider value={renderRef}>
    <Windows />
  </RefsContext.Provider>
);

const Windows = () => {
  const hubs = useHubs();
  const own = useOwnWindow();
  const named = hubs.find((h) => h.id === opened.at);
  const place = useBotPlace(hubs, opened, hubs[0]?.id ?? FIRST_HUB, opened.id === "session" && named === undefined ? null : "address");
  if (own === "menubar") {
    return (
      <Suspense fallback={<div aria-busy="true" />}>
        <MenuBarWindow />
      </Suspense>
    );
  }
  if (own === "mac-setup") {
    return (
      <Suspense fallback={<div aria-busy="true" />}>
        <MacSetup />
      </Suspense>
    );
  }
  if (opened.id !== "session") return <Shell />;
  if (typeof place === "string") {
    return (
      <Suspense fallback={<div aria-busy="true" />}>
        <MissingBot looking={place === "looking"} alone />
      </Suspense>
    );
  }
  // The session's hub, as its route names it; one that names none (an old link) is on the hub that has its bot.
  const hub = named ?? hubs.find((h) => h.id === place?.at) ?? hubs[0];
  return hub === undefined ? null : (
    <HubScope key={hub.id} hub={hub}>
      <Suspense fallback={<div aria-busy="true" />}>
        <SessionWindow project={opened.project} id={opened.session} />
      </Suspense>
    </HubScope>
  );
};

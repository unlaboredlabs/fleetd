import { lazy, Suspense } from "react";
import { FIRST_HUB } from "../../shared/hubs";
import { renderRef } from "../screens/refs/RefChip";
import { useBotPlace } from "../screens/shell/botHub";
import { MissingBot } from "../screens/shell/screens";
import { Shell } from "../screens/shell/Shell";
import { parseHash } from "../screens/shell/routes";
import { RefsContext } from "../ui";
import { HubScope, useHubs } from "./data/react";
import { useOwnWindow } from "./ownWindow";

// A session's own window (main opens it on `#/session/…`) shows that session alone; every other window is the app.
const SessionWindow = lazy(() => import("../screens/sessions/SessionWindow").then((m) => ({ default: m.SessionWindow })));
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
  if (own !== null) return own;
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

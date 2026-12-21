// Over-the-air updates each time the app comes back from behind (appUpdate.ts says what it does). Nothing in a build
// that takes no updates (no certificate, app.config.ts) or under `expo start`.
import * as Updates from "expo-updates";
import { AppState } from "react-native";
import { AWAY_MS, cameBack } from "./appUpdate";

/** Delay before asking the update host on resume so WS reconnect and chat hydration get the network and JS thread first. */
const DEFER_MS = 2_500;

export const watchUpdates = (): (() => void) => {
  if (!Updates.isEnabled) return () => undefined;
  // Only from behind, as the hub's link (App.tsx): Control Center or Face ID make the app inactive a moment.
  let was = AppState.currentState;
  let leftAt = Date.now();
  let asking = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancelPending = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const runCheck = (awayMs: number) => {
    if (asking) return;
    asking = true;
    void cameBack(
      {
        pending: () => Updates.latestContext.isUpdatePending,
        check: Updates.checkForUpdateAsync,
        fetch: Updates.fetchUpdateAsync,
        reload: () => Updates.reloadAsync(),
      },
      awayMs,
    )
      // Offline or the update host down: the bundle running stays, and the next return asks again.
      .catch(() => undefined)
      .finally(() => (asking = false));
  };
  const sub = AppState.addEventListener("change", (s) => {
    if (s === "background") {
      cancelPending();
      leftAt = Date.now();
    } else if (s !== "active") {
      cancelPending();
    } else if (was === "background" && !asking) {
      const awayMs = Date.now() - leftAt;
      // A downloaded bundle after a long stay away reloads right away; otherwise wait until reconnect settles.
      if (Updates.latestContext.isUpdatePending && awayMs >= AWAY_MS) {
        runCheck(awayMs);
      } else {
        cancelPending();
        timer = setTimeout(() => {
          timer = null;
          if (AppState.currentState === "active") runCheck(Date.now() - leftAt);
        }, DEFER_MS);
      }
    }
    was = s;
  });
  return () => {
    cancelPending();
    sub.remove();
  };
};

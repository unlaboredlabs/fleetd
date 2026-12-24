// Consent belongs to one account and workspace on this device. A remembered yes is
// insufficient by itself: only the current live connection can supply the other half.
import { useLayoutEffect, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { analyticsKey } from "../../shared/analytics";
import { liveGrant } from "../../shared/appMetrics";
import type { Screen } from "../screens/shell/routes";
import type { HubView } from "./data/hubs";

const changed = "fleetd-analytics-choice";
const subscribe = (notify: () => void) => {
  window.addEventListener("storage", notify);
  window.addEventListener(changed, notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(changed, notify);
  };
};

export function useAnalytics(hub: HubView) {
  const state = useStore(hub.layer.store, (s) => s.hub);
  const grant = liveGrant(hub.cloud === true && !hub.codePaired, state);
  const key = grant === undefined ? null : analyticsKey(grant);
  const on = useSyncExternalStore(subscribe, () => {
    try {
      return key !== null && localStorage.getItem(key) === "yes";
    } catch {
      return false;
    }
  });
  const choose = (yes: boolean) => {
    if (key === null) return;
    if (!yes) window.fleetd.app.metrics?.(hub.id, null);
    try {
      if (yes) localStorage.setItem(key, "yes");
      else localStorage.removeItem(key);
      window.dispatchEvent(new Event(changed));
    } catch {
      // Restricted storage: never enable without a saved choice.
    }
  };
  return { available: key !== null, key, on, choose };
}

export function AppAnalytics({ hub, route }: { hub: HubView; route: Screen }) {
  const { key, on } = useAnalytics(hub);
  const screen = route.id === "settings" ? route.tab : route.id === "project" ? (route.panel?.tab ?? "project") : route.id;
  useLayoutEffect(() => {
    if (on && key !== null) window.fleetd.app.metrics?.(hub.id, { key, screen });
  }, [hub.id, key, on, screen]);
  useLayoutEffect(() => {
    if (on) return () => window.fleetd.app.metrics?.(hub.id, null);
    return undefined;
  }, [hub.id, on, key]);
  return null;
}

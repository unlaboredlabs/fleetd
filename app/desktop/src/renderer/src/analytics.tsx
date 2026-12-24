// One refusal for this device, including other tabs and future cloud connections.
// No account or workspace identifier is written to storage.
import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { analyticsKey, liveGrant } from "../../shared/metricsGrant";
import type { Screen } from "../screens/shell/routes";
import { afterFirstPaint } from "../ui/lib/idle";
import type { HubView } from "./data/hubs";

const off = "fleetd.analytics.off";
let refused = false;
const subscribe = (notify: () => void) => {
  window.addEventListener("storage", notify);
  window.addEventListener(off, notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(off, notify);
  };
};
const enabled = () => {
  try {
    return !refused && localStorage.getItem(off) === null;
  } catch {
    return false;
  }
};

export function useAnalytics(hub: HubView) {
  const state = useStore(hub.layer.store, (s) => s.hub);
  const grant = liveGrant(hub.cloud === true && !hub.codePaired, state);
  const key = grant === undefined ? null : analyticsKey(grant);
  const on = useSyncExternalStore(subscribe, () => key !== null && enabled());
  const choose = (yes: boolean) => {
    if (key === null) return;
    if (!yes) window.fleetd.app.metrics?.(hub.id, null);
    try {
      if (yes) localStorage.removeItem(off);
      else localStorage.setItem(off, "1");
      refused = false;
    } catch {
      refused = true;
    }
    window.dispatchEvent(new Event(off));
  };
  return { available: key !== null, key, on, choose };
}

// A root crash unmounts the shell before the boundary logs the error. Keep the
// window's session and opt-out listener until the grant, workspace or choice changes.
let stopSession: (() => void) | undefined;

export function AppAnalytics({ hub, route }: { hub: HubView; route: Screen }) {
  const { key, on } = useAnalytics(hub);
  const screen = route.id === "settings" ? route.tab : route.id === "project" ? (route.panel?.tab ?? "project") : route.id;
  useEffect(() => {
    if (!on || key === null) return;
    let cancelled = false;
    void afterFirstPaint().then(() => {
      if (!cancelled && enabled()) window.fleetd.app.metrics?.(hub.id, { key, screen });
    });
    return () => { cancelled = true; };
  }, [hub.id, key, on, screen]);
  useLayoutEffect(() => {
    stopSession?.();
    if (!on) return;
    const unsubscribe = subscribe(() => {
      if (!enabled()) stopSession?.();
    });
    stopSession = () => {
      unsubscribe();
      stopSession = undefined;
      window.fleetd.app.metrics?.(hub.id, null);
    };
  }, [hub.id, on, key]);
  return null;
}

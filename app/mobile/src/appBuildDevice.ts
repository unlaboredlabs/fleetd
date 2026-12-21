// The phone's side of appBuild.ts: this build's version, runtime version, update and channel from expo-updates and its
// Info.plist; fleetd.sh's served.txt for the channel, read as the app starts and when it comes back after a while;
// iOS's word for where it came from (TestFlight or the App Store); and a tap that opens that app. Nothing in a build
// that takes no updates (no certificate, app.config.ts) or under `expo start`.
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useSyncExternalStore } from "react";
import { AppState, Linking, Platform } from "react-native";
import { appBuildOf, newerRuntime, servedRuntimes, storeOf, type Store } from "./appBuild";
import type { AppBuild } from "./desktop";

/** How often coming back to the app reads served.txt again, at most. */
const EVERY_MS = 15 * 60_000;
const TIMEOUT_MS = 10_000;
/** Delay on cold launch so served.txt never competes with WS connect and first screen hydration. */
const BOOT_DEFER_MS = 3_000;

export interface NewBuild {
  /** The newest runtime version with updates, when this build's is older: it takes no more. */
  readonly newest: string | undefined;
  readonly store: Store;
}

let state: NewBuild = { newest: undefined, store: storeOf(null, Updates.channel) };
let checkedAt = 0;
let checking = false;
let appleEnvPromise: Promise<string | null> | null = null;
let appStorePage: string | null = null;
const listeners = new Set<() => void>();

const set = (next: NewBuild): void => {
  if (next.newest === state.newest && next.store === state.store) return;
  state = next;
  for (const l of listeners) l();
};

/** Where the updates come from, as app.config.ts set it. */
const updatesUrl = (): string => {
  const url = (Constants.expoConfig?.updates as { url?: unknown } | undefined)?.url;
  return typeof url === "string" && url !== "" ? url.replace(/\/+$/u, "") : "https://fleetd.sh/updates";
};

const platform = (): AppBuild["platform"] => (Platform.OS === "android" ? "android" : "ios");

const appleEnvironment = (): Promise<string | null> => {
  if (Platform.OS !== "ios") return Promise.resolve(null);
  if (appleEnvPromise === null) appleEnvPromise = Application.getAppleStoreEnvironmentAsync().catch(() => null);
  return appleEnvPromise;
};

/** Reads served.txt (at most every EVERY_MS unless `now`): offline or not there, what was known stays. */
export const checkNewBuild = async (force = false): Promise<void> => {
  if (!Updates.isEnabled || Updates.channel === null || Updates.runtimeVersion === null || checking) return;
  if (!force && Date.now() - checkedAt < EVERY_MS) return;
  checking = true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    const [environment, r] = await Promise.all([
      appleEnvironment(),
      fetch(`${updatesUrl()}/${Updates.channel}/served.txt`, { signal: abort.signal, cache: "no-store" }),
    ]);
    const text = r.ok ? await r.text() : "";
    checkedAt = Date.now();
    set({ newest: newerRuntime(servedRuntimes(text, platform()), Updates.runtimeVersion), store: storeOf(environment, Updates.channel) });
  } catch {
    // Offline, or fleetd.sh down: the next return asks again.
  } finally {
    clearTimeout(timer);
    checking = false;
  }
};

/** Checks after launch settles and each time the app returns from the background. */
export const watchNewBuild = (): (() => void) => {
  let was = AppState.currentState;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null;
    if (AppState.currentState === "active") void checkNewBuild(true);
  }, BOOT_DEFER_MS);
  const sub = AppState.addEventListener("change", (s) => {
    if (s === "active" && was === "background") void checkNewBuild();
    was = s;
  });
  return () => {
    if (timer !== null) clearTimeout(timer);
    sub.remove();
  };
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const newBuildNow = (): NewBuild => state;

export const useNewBuild = (): NewBuild => useSyncExternalStore(subscribe, newBuildNow);

/** This build as the workspace keeps it (app_build_report). */
export const thisBuild = (): AppBuild =>
  appBuildOf({
    platform: platform(),
    version: Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "unknown",
    build: Application.nativeBuildVersion ?? "unknown",
    runtime: Updates.runtimeVersion,
    update: Updates.isEmbeddedLaunch ? "embedded" : Updates.updateId,
    channel: Updates.channel,
    newestRuntime: state.newest,
  });

/** Opens where the newer build is: TestFlight, or the app's page on the App Store (its own app when it can't find it). */
export const openNewBuild = async (store: Store): Promise<void> => {
  if (store === "testflight") return void (await Linking.openURL("itms-beta://").catch(() => undefined));
  let page = appStorePage ?? "itms-apps://apps.apple.com";
  if (appStorePage === null) {
    try {
      const r = await fetch(`https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(Application.applicationId ?? "")}`);
      const found = ((await r.json()) as { results?: { trackViewUrl?: unknown }[] }).results?.[0]?.trackViewUrl;
      if (typeof found === "string" && found.startsWith("https://apps.apple.com/")) {
        appStorePage = found;
        page = found;
      }
    } catch {
      // The App Store itself, then.
    }
  }
  await Linking.openURL(page).catch(() => undefined);
};

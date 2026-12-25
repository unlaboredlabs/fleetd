// metrics.ts on the phone: whether this build shares anything at all, the person's switch, and what runs.
import * as Application from "expo-application";
import { File, Paths } from "expo-file-system";
import * as Updates from "expo-updates";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { phoneMetrics, type Running } from "./metrics";

/**
 * Off unless the build is made with it: with it off nothing is kept or sent, and there is no switch. No release sets it
 * until the App Store's and Google Play's privacy answers say what it sends (.github/release/mobile-env.sh), and as it
 * also changes iOS's privacy manifest (app.config.ts), an over-the-air update with it on never reaches a build without.
 * Read whole by name, the only way Metro inlines it.
 */
const BUILT = process.env.EXPO_PUBLIC_FLEETD_SHARE_USAGE === "1";

/** The refusal, one for this phone and every workspace on it: a file that is there while the switch is off. */
const off = (): File => new File(Paths.document, "share-usage-off");
let on: boolean | undefined;
const listeners = new Set<() => void>();

const allowed = (): boolean => {
  if (!BUILT) return false;
  if (on === undefined) {
    try {
      on = !off().exists;
    } catch {
      on = false;
    }
  }
  return on;
};

/** The release an over-the-air update has is its commit; a stable one's, which has none, its id's start. */
const running = (): Running => {
  const update = Updates.manifest as { id?: string; launchAsset?: { key?: string }; metadata?: { commit?: string } };
  const key = Updates.isEmbeddedLaunch ? undefined : update.launchAsset?.key;
  if (key !== undefined) return { release: update.metadata?.commit ?? update.id?.replaceAll("-", "").slice(0, 12) ?? "unknown", map: key };
  return { release: Application.nativeApplicationVersion ?? "unknown", map: `${Platform.OS}-${Application.nativeBuildVersion ?? "0"}` };
};

export const metrics = phoneMetrics({ allowed, running, now: () => Date.now() });

export const setShareUsage = (next: boolean): void => {
  on = next;
  if (!next) metrics.stop();
  try {
    const f = off();
    if (!next) f.writeSync("1");
    else if (f.exists) f.delete();
  } catch {
    // Holds until the app closes.
  }
  if (next) metrics.live();
  for (const l of listeners) l();
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The switch, or undefined where nothing is ever shared and none is shown; read again as the screen draws the link's state. */
export const useShareUsage = (): boolean | undefined => {
  const value = useSyncExternalStore(subscribe, allowed);
  return BUILT && metrics.offered() ? value : undefined;
};

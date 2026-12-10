// This phone's notification switches (notifySwitches.ts) on disk, one small JSON file in the app's documents, and the
// hook Settings reads them with. One set for the phone, sent to whichever workspace it registers with.
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { ALL_ON, parseSwitches, type SwitchKey, type Switches } from "./notifySwitches";

let switches: Switches = ALL_ON;
let loaded = false;
const listeners = new Set<() => void>();
const file = (): File => new File(Paths.document, "notify.json");

const ensureLoaded = (): void => {
  if (loaded) return;
  loaded = true;
  try {
    const f = file();
    if (f.exists) switches = parseSwitches(JSON.parse(f.textSync()) as unknown);
  } catch {
    switches = ALL_ON;
  }
};

/** The switches as they are now: push.ts sends them with each registration. */
export const switchesNow = (): Switches => {
  ensureLoaded();
  return switches;
};

export const setSwitch = (key: SwitchKey, on: boolean): void => {
  ensureLoaded();
  if (switches[key] === on) return;
  switches = { ...switches, [key]: on };
  for (const l of listeners) l();
  void file()
    .write(JSON.stringify(switches))
    .catch(() => undefined);
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useSwitches = (): Switches => useSyncExternalStore(subscribe, switchesNow);

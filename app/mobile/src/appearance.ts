// Settings' Appearance on the phone, as the desktop's: System, Light or Dark, kept on this phone (one small JSON file in
// the app's documents) and set as the app's own interface style (Appearance.setColorScheme), so the theme
// (useColorScheme), iOS's own bars, sheets and alerts all follow it. Set at launch, before the first screen draws.
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { Appearance } from "react-native";

export type Look = "system" | "light" | "dark";

/** The choices in Settings' order, in the desktop's words. */
export const LOOKS: readonly { readonly value: Look; readonly label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** What was kept; anything else is System. */
export const parseLook = (raw: unknown): Look => {
  const v = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["look"] : undefined;
  return v === "light" || v === "dark" ? v : "system";
};

let look: Look = "system";
const listeners = new Set<() => void>();
const file = (): File => new File(Paths.document, "appearance.json");

const apply = (l: Look): void => {
  try {
    Appearance.setColorScheme(l === "system" ? "unspecified" : l);
  } catch {
    // No native module (a test): nothing to set.
  }
};

try {
  const f = file();
  if (f.exists) look = parseLook(JSON.parse(f.textSync()) as unknown);
} catch {
  look = "system";
}
if (look !== "system") apply(look);

export const setLook = (next: Look): void => {
  if (next === look) return;
  look = next;
  apply(next);
  for (const l of listeners) l();
  void file()
    .write(JSON.stringify({ look: next }))
    .catch(() => undefined);
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useLook = (): Look => useSyncExternalStore(subscribe, () => look);

// Main-process macOS TCC permission checks & prompts for "Let bots use this computer" screen/app control.
// Loads the universal N-API addon (`Contents/Resources/macPersonalTcc.node`) compiled from `build/macPersonalTcc.m`
// so Accessibility and Screen Recording checks and prompts run under `fleetd.app`'s own bundle identity (`sh.fleetd.app`),
// completely independent of the agents' Mac node.
import { createRequire } from "node:module";
import { join } from "node:path";

export type MacPersonalScreenPermissions = {
  readonly supported: boolean;
  readonly accessibility: boolean;
  readonly screenRecording: boolean;
  readonly macOS?: number;
};

type NativePersonalTcc = {
  status(): { accessibility: boolean; screenRecording: boolean };
  requestAccessibility(): boolean;
  requestScreenRecording(): boolean;
};

export const MAC_PERSONAL_PANE_URLS = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
} as const;

export type MacPersonalPermissionKind = keyof typeof MAC_PERSONAL_PANE_URLS;

let cachedAddon: NativePersonalTcc | null | undefined;

function loadAddon(resourcesPath: string | undefined): NativePersonalTcc | null {
  if (cachedAddon !== undefined) return cachedAddon;
  if (!resourcesPath) {
    cachedAddon = null;
    return null;
  }
  try {
    cachedAddon = createRequire(import.meta.url)(join(resourcesPath, "macPersonalTcc.node")) as NativePersonalTcc;
    return cachedAddon;
  } catch {
    cachedAddon = null;
    return null;
  }
}

export type MacPersonalTccDeps = {
  readonly platform?: NodeJS.Platform;
  readonly resourcesPath?: string;
  readonly addon?: NativePersonalTcc | null;
  /** `process.getSystemVersion()`: "27.0". */
  readonly systemVersion?: string;
  readonly openExternal?: (url: string) => Promise<void> | void;
};

/**
 * Reads live macOS Accessibility & Screen Recording permissions for the running fleetd desktop app.
 * Never prompts macOS or opens System Settings on read.
 */
export function readMacPersonalPermissions(deps: MacPersonalTccDeps = {}): MacPersonalScreenPermissions {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    return { supported: false, accessibility: false, screenRecording: false };
  }
  const addon = deps.addon !== undefined ? deps.addon : loadAddon(deps.resourcesPath ?? process.resourcesPath);
  const macOS = Number.parseInt(deps.systemVersion ?? process.getSystemVersion(), 10);
  if (!addon) {
    return { supported: true, accessibility: false, screenRecording: false, macOS };
  }
  try {
    const raw = addon.status();
    return {
      supported: true,
      accessibility: raw.accessibility,
      screenRecording: raw.screenRecording,
      macOS,
    };
  } catch {
    return { supported: true, accessibility: false, screenRecording: false, macOS };
  }
}

/**
 * Triggers macOS's native permission registration prompt for `kind` (putting fleetd into the System Settings list)
 * and opens the corresponding Privacy & Security pane if permission is still off.
 */
export async function requestMacPersonalPermission(
  kind: MacPersonalPermissionKind,
  deps: MacPersonalTccDeps = {},
): Promise<MacPersonalScreenPermissions> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    return { supported: false, accessibility: false, screenRecording: false };
  }
  const addon = deps.addon !== undefined ? deps.addon : loadAddon(deps.resourcesPath ?? process.resourcesPath);
  if (addon) {
    try {
      if (kind === "accessibility") addon.requestAccessibility();
      else addon.requestScreenRecording();
    } catch {
      // Fall through and open System Settings pane either way.
    }
  }
  const current = readMacPersonalPermissions({ ...deps, platform, addon });
  const granted = kind === "accessibility" ? current.accessibility : current.screenRecording;
  if (!granted && deps.openExternal) {
    await deps.openExternal(MAC_PERSONAL_PANE_URLS[kind]);
  }
  return current;
}

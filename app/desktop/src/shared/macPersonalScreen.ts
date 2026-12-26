// Shared types and plain-language copy for macOS personal-computer screen & app control:
// the two TCC permissions walkthrough (Accessibility, Screen Recording) and the menu bar's title,
// distinguishing background app control from pointer & keyboard fallback.

export type MacPersonalPermissionKind = "accessibility" | "screen_recording";

export interface MacPersonalPermissionsStatus {
  readonly supported: boolean;
  readonly accessibility: boolean;
  readonly screenRecording: boolean;
  /** This Mac's major macOS version: System Settings names the two differently by it. Missing from an older app. */
  readonly macOS?: number;
}

/** What System Settings › Privacy & Security calls the two permissions on this macOS. */
export function macPermissionNames(macOS = 0): Record<MacPersonalPermissionKind, string> {
  return {
    screen_recording: macOS >= 15 ? "Screen & System Audio Recording" : "Screen Recording",
    accessibility: macOS >= 27 ? "Device Control and Data Access" : "Accessibility",
  };
}

export interface MacPersonalPermissionPrompt {
  readonly missing: readonly MacPersonalPermissionKind[];
  readonly botTitle: string;
  readonly action: string;
}

export type PersonalComputerInputMode = "command" | "screen" | "pointer_keys";

export function personalComputerMenuBarTitle(bot: string, inputMode: PersonalComputerInputMode): string {
  return inputMode === "pointer_keys" ? ` ${bot} · Pointer & keys` : ` ${bot}`;
}

export function permissionActionPhrase(action: string): string {
  switch (action) {
    case "screenshot":
      return "see your screen";
    case "screen_tree":
      return "read an app's controls";
    case "screen_act":
      return "use an app";
    case "screen_input":
      return "use your pointer or keyboard";
    default:
      return "see your screen or use an app";
  }
}

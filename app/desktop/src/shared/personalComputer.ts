// "Let bots use this computer": shared types and plain formatting used by main, preload and renderer.
// Desktop-only (macOS and Linux); the web app hides the setting and exposes no-op stubs.
import type { HubId } from "./hubs";
import type { PersonalComputerInputMode } from "./macPersonalScreen";

/** A command, file, screen, or pointer/keyboard action a lead is running on this computer right now. */
export interface PersonalComputerRun {
  readonly runId: string;
  readonly hub: HubId;
  readonly bot: string;
  readonly command: string;
  readonly startedAt: string;
  readonly inputMode?: PersonalComputerInputMode;
}

/** Where the switch stands for one workspace. */
export type PersonalComputerStatus =
  | { readonly kind: "off" }
  | { readonly kind: "starting" }
  | { readonly kind: "idle" }
  | { readonly kind: "in_use"; readonly runs: readonly PersonalComputerRun[] }
  | { readonly kind: "offline"; readonly runs: readonly PersonalComputerRun[] }
  | { readonly kind: "error"; readonly message: string; readonly on: boolean; readonly quiet?: boolean };

/** Brief calm confirmation shown after the person stops a running command. */
export interface PersonalComputerNotice {
  readonly kind: "stopped";
  readonly bot: string;
  readonly at: string;
  /** Something it started may still be running: the helper couldn't be sure. */
  readonly mayRemain?: boolean;
}

/** Everything Settings › General shows for one workspace. */
export interface PersonalComputerSnapshot {
  readonly hub: HubId;
  readonly status: PersonalComputerStatus;
  readonly notice?: PersonalComputerNotice;
  readonly computerName: string;
}

/** What the menu bar / tray and the quiet in-window line show across all workspaces. */
export interface PersonalComputerActive {
  readonly runs: readonly PersonalComputerRun[];
}

/** Result of enabling, disabling or stopping from the renderer. Never rejects. */
export type PersonalComputerActionResult =
  | { readonly ok: true; readonly snapshot: PersonalComputerSnapshot }
  | { readonly ok: false; readonly message: string; readonly snapshot: PersonalComputerSnapshot };

export type DesktopPlatform = "darwin" | "linux" | "win32" | "other";

/** Plain short lines for the one-step confirmation sheet when turning the switch on. */
export const personalComputerSheetLines = (platform: DesktopPlatform = "linux"): readonly string[] =>
  platform === "darwin"
    ? [
        "Your bots can run commands as you, read and change your files, see your screen, and use your apps.",
        "They leave fleetd, password fields, and macOS sign-in prompts alone. Only for things you ask for, and only while fleetd is open.",
        "People who share a bot with you can steer what it does here and read what it finds. A bot misled by a web page or a mail could do harm.",
      ]
    : [
        "Your bots can run commands as you, and read and change your files.",
        "Only for things you ask for, and only while fleetd is open.",
        "People who share a bot with you can steer what it does here and read what it finds. A bot misled by a web page or a mail could do harm.",
      ];

/** Plain note under the switch while it is off (Linux default; use `personalComputerOffLine(platform)` for macOS). */
export const PERSONAL_COMPUTER_OFF_LINE = "They run commands and work with your files here, for things you ask.";

/** Plain note under the switch while it is off, matching what this platform supports. */
export const personalComputerOffLine = (platform: DesktopPlatform): string =>
  platform === "darwin"
    ? "They run commands, work with your files, and can see your screen and use apps here, for things you ask."
    : PERSONAL_COMPUTER_OFF_LINE;

/** Plain hint for the switch in Settings › General. */
export const personalComputerHint = (platform: DesktopPlatform): string =>
  platform === "darwin"
    ? "Lets the leads of your bots run commands, use files, see your screen, and use apps on this Mac when working on your requests."
    : "Lets the leads of your bots run commands and use files on this computer when working on your requests.";

/** Plain note under the switch while it is on and idle, matching how the app closes on each system. */
export const personalComputerOnNote = (platform: DesktopPlatform): string =>
  platform === "linux" ? "On until you close fleetd." : "On while fleetd is open.";

/** Everything running here for one workspace: the sign shows them all, and Stop ends exactly those. */
export const personalComputerRuns = (status: PersonalComputerStatus): readonly PersonalComputerRun[] =>
  status.kind === "in_use" || status.kind === "offline" ? status.runs : [];

/** Whether the switch currently represents the "on" position. */
export const isPersonalComputerOn = (status: PersonalComputerStatus): boolean =>
  status.kind === "starting" ||
  status.kind === "idle" ||
  status.kind === "in_use" ||
  status.kind === "offline" ||
  (status.kind === "error" && status.on);

/** Collapses newlines/runs of whitespace and bounds a command to one readable line. */
export const truncateCommand = (command: string, max = 72): string => {
  const flat = command.replace(/\s+/gu, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
};

/** Empty off snapshot for initial render or unsupported platforms. */
export const emptyPersonalComputerSnapshot = (hub: HubId, computerName = ""): PersonalComputerSnapshot => ({
  hub,
  status: { kind: "off" },
  computerName,
});

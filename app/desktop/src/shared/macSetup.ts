// "Set up this Mac for agents" (D309): the fleetd app on a Mac makes that Mac the hub's agents' Mac, from a 6-digit
// code Add machine › A Mac for agents shows on the person's main machine. Main finds the hub, trades the code at
// POST /pair/mac for a one-time enroll token (which never reaches the page), installs the hub's own fleetd and runs
// the CLI's join; the page then watches the node's checks (mac-health.json) until every one is green.
import type { MacHealth } from "./contracts";
import type { JoinStep, ThisComputer } from "./joinHere";
import type { MacBehind } from "./macMenuBar";
import { settingsPath } from "./settingsPages";

/** A failure in words: what went wrong, what to do, and which field it is about. */
export interface MacSetupFailure {
  readonly message: string;
  readonly fix?: string;
  /** The field the person changes: the code, or the hub's address. */
  readonly field?: "code" | "hub";
  /** The address it was about, to show in the hub field. */
  readonly hub?: string;
  /** The hubs this Mac found when there was more than one: the person picks theirs, and only it gets the code. */
  readonly choices?: ReadonlyArray<string>;
  /** This app is older than the hub, and its own update is the fix: the page offers Update. */
  readonly updateApp?: boolean;
}

/** What the page sends to trade a code: `hub` only when the person typed an address. */
export interface MacRedeemRequest {
  readonly code: string;
  readonly hub?: string | undefined;
}

/** The hub took the code: where it is, which machine this Mac joins as, and what this Mac holds now. */
export interface MacFound {
  readonly hubUrl: string;
  readonly hubName: string;
  readonly machineId: string;
  /** The hub has this machine already: joining replaces it in place (`--rejoin`). */
  readonly existing: boolean;
  /** This Mac's fleetd dir: a node already enrolled here is replaced. */
  readonly here: ThisComputer;
}

export type MacRedeemOutcome = { readonly ok: true; readonly found: MacFound } | { readonly ok: false; readonly failure: MacSetupFailure };

export interface MacJoin {
  readonly state: "running" | "done" | "failed";
  readonly steps: ReadonlyArray<JoinStep>;
  readonly failure?: MacSetupFailure;
  /** Failed before the token was spent: the same code tries again. */
  readonly retry?: boolean;
}

/** The node's checks as it last wrote them, and whether the hub answers this Mac. */
export interface MacHealthRead {
  readonly health: MacHealth | null;
  /** When the node last wrote them (ms since the epoch), a full run or a fresh read of the grants; null when there is no file. */
  readonly writtenAt: number | null;
  /** When the node last ran every check (`mac-health.checked`); null before its first. */
  readonly checkedAt: number | null;
  readonly now: number;
  /** The hub answered its /healthz from this Mac just now. */
  readonly hubAnswers: boolean;
  /** The hub runs an older fleetd than this Mac's node; null when it doesn't, or either can't say. */
  readonly hubBehind: HubBehind | null;
  /** This Mac's node runs an older fleetd than the hub: the menu bar offers the hub's Update. Absent from older apps' reads. */
  readonly macBehind?: MacBehind | null;
  /** How the node's link to its hub stands, as the node writes it (mac-link.json); null from a node that writes none. */
  readonly link?: MacLink | null;
  /** The node stopped as this hub's machine (removed, or refused as unknown) and waits for a new code: what to say. */
  readonly gone?: MacSetupFailure | null;
}

/** The node's link to its hub (node/agents_mac/common.ts MacLink): dialing, linked, lost, or refused (`why`: the hub's
 * words). `since`: when it came to that, ms since the epoch. */
export interface MacLink {
  readonly state: "linking" | "linked" | "down" | "refused";
  readonly why?: string;
  readonly since: number;
}

/** Stop being the agents' Mac: this Mac's node is gone either way; `told` says whether its hub removed it too (`removed`),
 * wasn't reached or is too old to (`unreached`, `old`: it shows the Mac offline until an admin removes it), or there was
 * no hub to tell (`none`). */
export type MacLeaveOutcome =
  | { readonly ok: true; readonly told: "removed" | "unreached" | "old" | "none"; readonly hubName: string; readonly machineId: string }
  | { readonly ok: false; readonly failure: MacSetupFailure };

/**
 * The hub runs an older fleetd than this Mac's node: the edge release had moved on past the hub's build when this Mac
 * joined, so it got the newer one. Both work together; the hub's Update brings it level. `who`: this app is signed in
 * to the hub as an admin, who updates it from here; as a member, who asks an admin; or not at all, told where.
 */
export interface HubBehind {
  readonly hubVersion: string;
  readonly macVersion: string;
  readonly who: "admin" | "member" | "unknown";
}

/** Where an admin updates the hub, for when this app can't do it from the Mac. */
export const HUB_UPDATE_WHERE = `On your main machine, open ${settingsPath(false, "Machines", "Updates")} and press Update.`;

export type MacHubUpdateOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: MacSetupFailure };

/** What setup opens on the Mac: a System Settings pane (screen_capture: macOS's prompt whether fleetd may capture the
 * screen directly, shown again, beside the Screen Recording pane), or Xcode's page in the App Store. */
export const MAC_PANES = ["accessibility", "screen_recording", "screen_capture", "app_store", "energy", "automation", "local_network", "notifications", "developer", "command_line_tools", "xcode", "ios_runtime", "cocoapods", "homebrew", "tailscale"] as const;
export type MacPane = (typeof MAC_PANES)[number];

export const PANE_URLS = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  screen_capture: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  local_network: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
  notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=sh.fleetd.app",
  energy: "x-apple.systempreferences:com.apple.Energy-Settings.extension",
  app_store: "macappstore://apps.apple.com/app/id497799835",
  homebrew: "https://brew.sh/",
  tailscale: "https://tailscale.com/download/mac",
} as const;

export const PANE_LABEL: Record<MacPane, string> = {
  accessibility: "Allow", screen_recording: "Allow", screen_capture: "Allow", automation: "Allow", local_network: "Allow", notifications: "Allow",
  developer: "Enable access", command_line_tools: "Install tools", xcode: "Open Xcode", app_store: "Get Xcode", ios_runtime: "Install iOS",
  cocoapods: "Install CocoaPods", homebrew: "Get Homebrew", tailscale: "Open Tailscale", energy: "Open Energy",
};

export const DEVELOPER_COMMAND = 'sudo /usr/sbin/DevToolsSecurity -enable && sudo /usr/sbin/dseditgroup -o edit -a "$(id -un)" -t user _developer';

export type MacRestartOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: MacSetupFailure };

/**
 * What main knows of this Mac's setup as the window opens, so a window closed partway opens on what happened: nothing
 * yet; a code the hub took for a join not run yet; a join running; a node joined as the agents' Mac (from node.json);
 * or nothing joined after all (a code cancelled, its token expired, a join that failed, or this Mac removed from its
 * hub), with what to do.
 */
export type MacSetupStatus =
  | { readonly kind: "fresh" }
  | { readonly kind: "traded"; readonly found: MacFound }
  | { readonly kind: "joining"; readonly found: MacFound }
  | { readonly kind: "joined"; readonly found: MacFound }
  | { readonly kind: "spent"; readonly failure: MacSetupFailure };

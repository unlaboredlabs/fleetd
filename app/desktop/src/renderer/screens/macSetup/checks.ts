import type { DoctorCheck, MacCheck } from "../../../shared/contracts";
import { DEVELOPER_COMMAND, PANE_URLS, type MacPane } from "../../../shared/macSetup";

const titles: Record<string, string> = {
  accessibility: "Accessibility", screen_recording: "Screen Recording", screen_capture: "Screen capture",
  notifications: "Notifications", automation: "Automation", local_network: "Local Network", developer: "Developer Tools access",
  xcode: "Xcode, license & first launch", command_line_tools: "Command Line Tools", ios_runtime: "iOS simulator runtime",
  cocoapods: "CocoaPods", homebrew: "Homebrew", tailscale: "Tailscale", tools: "Agent tools", keep_awake: "Stays awake",
  screen_lock: "Screen lock", gui_session: "Mac login", standard_user: "Account", other_homes: "Other users’ files",
  no_apple_id: "Apple ID", no_secure_token: "FileVault", reaches_hub: "Workspace connection", one_node: "One fleetd installation",
};

export const checkTitle = (id: string): string => titles[id] ?? id.replace(/_/gu, " ").replace(/^./u, (letter) => letter.toUpperCase());

export function setupCheck(check: MacCheck): MacCheck {
  if (check.id !== "screen_lock" || check.state === "ok") return check;
  const message = check.state === "fail" ? "Screen locked. Display control waits until you unlock it." : "Screen lock can stay on.";
  return { id: check.id, state: "ok", message };
}

export function paneFor(check: MacCheck): MacPane | undefined {
  if (check.state !== "fail" && check.state !== "warn") return undefined;
  switch (check.id) {
    case "accessibility": case "screen_recording": case "screen_capture": case "developer": case "automation": case "notifications": case "local_network":
    case "command_line_tools": case "homebrew": case "tailscale": return check.id as MacPane;
    case "xcode": return check.command?.includes("macappstore:") === true ? "app_store" : "xcode";
    case "ios_runtime": return check.command === undefined ? undefined : "ios_runtime";
    case "tools": case "cocoapods":
      if (check.id === "tools" && !check.message.includes("CocoaPods")) return undefined;
      return check.command?.includes("Homebrew/install/") || check.command?.includes("brew.sh") ? "homebrew" : "cocoapods";
    case "keep_awake": return "energy";
    default: return undefined;
  }
}

export function checkLine(check: MacCheck): string {
  if (check.state === "ok") return check.message;
  switch (paneFor(check)) {
    case "accessibility": case "screen_recording": return check.fix?.includes("off and on") === true ? "Turn fleetd off and back on." : "Turn on fleetd in System Settings.";
    case "screen_capture": return "Choose Allow in the macOS prompt.";
    case "developer": return "Let this user and other developers debug without prompts.";
    case "cocoapods": return "Install CocoaPods with Homebrew for iOS builds.";
    case "homebrew": return "Install Homebrew first, then CocoaPods.";
    case "ios_runtime": return "Download an iOS runtime for the simulator.";
    case "command_line_tools": return "Install Apple’s command line tools.";
    case "app_store": return "Install Xcode from the App Store.";
    case "xcode": return check.command?.includes("xcode-select") === true ? "Choose Xcode in Settings › Locations › Command Line Tools." : "Review the license and finish installing components.";
    case "energy": return "Prevent automatic sleeping when the display is off.";
    default: return check.message;
  }
}

export function machineChecks(checks: readonly DoctorCheck[], machineId: string): MacCheck[] {
  const prefix = `${machineId}/mac_`;
  return checks.flatMap((check) => {
    if (check.machineId !== machineId || !check.id.startsWith(prefix)) return [];
    const id = check.id.slice(prefix.length);
    if (id === "login" || id === "disk" || (id === "one_node" && check.status === "ok")) return [];
    return [{ id, state: check.status, message: check.message, ...(check.fix ? { fix: check.fix.label, ...(check.fix.command ? { command: check.fix.command } : {}) } : {}) }];
  });
}

export function remoteFix(pane: MacPane, command?: string): { command: string } | { url: string } {
  switch (pane) {
    case "accessibility": case "screen_recording": case "screen_capture": return { command: `fleetd node grants --ask ${pane}` };
    case "developer": return { command: DEVELOPER_COMMAND };
    case "command_line_tools": return { command: "xcode-select --install" };
    case "ios_runtime": return { command: "xcodebuild -downloadPlatform iOS" };
    case "cocoapods": return { command: "brew install cocoapods" };
    case "xcode": {
      if (command?.includes("-license")) return { command: "sudo xcodebuild -license && sudo xcodebuild -runFirstLaunch" };
      if (command?.includes("-runFirstLaunch")) return { command: "sudo xcodebuild -runFirstLaunch" };
      const bundle = command?.match(/^sudo xcode-select -s '?\/Applications\/(Xcode[ .\w-]*\.app)\/Contents\/Developer'?$/u)?.[1];
      return { command: bundle ? `sudo xcode-select -s '/Applications/${bundle}/Contents/Developer'` : "open -a Xcode" };
    }
    default: return { url: PANE_URLS[pane] };
  }
}

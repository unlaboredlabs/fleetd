import { createRequire } from "node:module";
import { isIPv4 } from "node:net";
import { writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { MacCheck } from "../shared/contracts";
import { PANE_URLS, type MacPane, type MacRestartOutcome } from "../shared/macSetup";
import type { MacSetupPorts } from "./macSetup";

type Notifications = { status(): number; request(): void };
let notifications: Notifications | undefined;

function notificationStatus(): number {
  try {
    notifications ??= createRequire(import.meta.url)(join(process.resourcesPath, "macNotifications.node")) as Notifications;
    return notifications.status();
  } catch {
    return -2;
  }
}

export function appChecks(hub: string | undefined, answers: boolean, permission: number): MacCheck[] {
  const checks: MacCheck[] = [
    { id: "automation", state: "ok", message: "Not needed. fleetd uses Accessibility, not Apple Events." },
    permission >= 2 ? { id: "notifications", state: "ok", message: "Notifications allowed." }
      : permission === -1 ? { id: "notifications", state: "unknown", message: "Checking notifications…" }
      : permission === -2 ? { id: "notifications", state: "warn", message: "Couldn’t read notifications. Check fleetd in System Settings.", fix: "Check notifications." }
      : { id: "notifications", state: "warn", message: "Allow fleetd to tell you when the Mac needs help.", fix: "Allow notifications for fleetd." },
  ];
  if (hub && URL.canParse(hub)) {
    const host = new URL(hub).hostname;
    const privateAddress = isIPv4(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(host);
    if (privateAddress || /^\[f(?:[cd]|e[89ab])|\.local$/iu.test(host)) {
      checks.push(answers ? { id: "local_network", state: "ok", message: "Connected to the local workspace." }
        : { id: "local_network", state: "warn", message: "The workspace didn’t answer. Check fleetd’s Local Network access and Wi-Fi.", fix: "Check Local Network." });
    }
  }
  return checks;
}

export function appReporter(home: string) {
  const file = join(home, "node", "mac-app-checks.json");
  let last = "";
  let writing = false;
  let asked = false;
  return async (hub: string | undefined, answers: boolean, grantsReady: boolean) => {
    const permission = notificationStatus();
    if (permission === 0 && grantsReady && !asked && notifications) {
      asked = true;
      notifications.request();
    }
    const checks = appChecks(hub, answers, permission);
    const json = JSON.stringify(checks);
    if (!writing && json !== last) {
      writing = true;
      try {
        await writeFile(`${file}.tmp`, json, { mode: 0o600 });
        await rename(`${file}.tmp`, file);
        last = json;
      } catch {
        last = "";
      } finally {
        writing = false;
      }
    }
    return checks;
  };
}

export async function repair(ports: MacSetupPorts, pane: MacPane): Promise<MacRestartOutcome> {
  const run = async (file: string, ...args: string[]): Promise<MacRestartOutcome> => {
    const result = await ports.run(file, args);
    return result.code === 0 ? { ok: true } : { ok: false, failure: { message: result.output.trim().slice(-240) || "macOS couldn’t complete that step. Try again." } };
  };
  try {
    switch (pane) {
      case "developer":
        return await run("/usr/bin/osascript", "-e", 'set account to do shell script "/usr/bin/id -un"', "-e",
          'do shell script ("/usr/sbin/DevToolsSecurity -enable && /usr/sbin/dseditgroup -o edit -a " & quoted form of account & " -t user _developer") with administrator privileges');
      case "command_line_tools": return await run("/usr/bin/xcode-select", "--install");
      case "xcode": return await run("/usr/bin/open", "-b", "com.apple.dt.Xcode");
      case "ios_runtime": return await run("/usr/bin/xcodebuild", "-downloadPlatform", "iOS");
      case "cocoapods": {
        const installed = await ports.run("/opt/homebrew/bin/brew", ["install", "cocoapods"]);
        if (installed.code === 127) return await run("/usr/local/bin/brew", "install", "cocoapods");
        return installed.code === 0 ? { ok: true } : { ok: false, failure: { message: installed.output.trim().slice(-240) } };
      }
      case "tailscale": if ((await ports.run("/usr/bin/open", ["-a", "Tailscale"])).code === 0) return { ok: true }; break;
      case "notifications": if (notificationStatus() === 0 && notifications) { notifications.request(); return { ok: true }; } break;
    }
    await ports.openPane(PANE_URLS[pane]);
    return { ok: true };
  } catch {
    return { ok: false, failure: { message: "Couldn’t open this step. Try again." } };
  }
}

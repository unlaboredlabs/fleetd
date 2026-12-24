// loginwindow starts the idle screen saver even with screenLock off. Only change the current user's
// per-host timer. A missing key selects macOS's default (20 minutes on macOS 27), distinct from zero.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { q } from "../../cli/common.ts";
import type { NodeConfig } from "../config.ts";
import { writeAtomic } from "../secrets/files.ts";
import type { MacCheck } from "./common.ts";

const savedTimer = (home: string) => join(home, "mac-screen-saver-idle");

// Read the exact domain defaults -currentHost writes, and the effective managed value separately.
// A failed read must never be treated as an absent preference. Foundation needs no Automation grant.
const readHost = `
ObjC.import("Foundation")
const app = $("com.apple.screensaver"), key = $("idleTime")
function value(ref) {
  const obj = ObjC.castRefToObject(ref)
  return obj.isNil() ? null : ObjC.unwrap(obj)
}
const seconds = value($.CFPreferencesCopyValue(key, app, $.kCFPreferencesCurrentUser, $.kCFPreferencesCurrentHost))
if (seconds !== null && (!Number.isSafeInteger(seconds) || seconds < 0)) throw Error("Invalid idle timer")
`;

export const READ_SAVER = ["-l", "JavaScript", "-e", `${readHost}
JSON.stringify({
  seconds,
  forced: $.CFPreferencesAppValueIsForced(key, app),
  effective: value($.CFPreferencesCopyAppValue(key, app))
})`];

function timer(out: string) {
  const data = JSON.parse(out);
  const valid = (n: unknown) => n === null || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
  if (!valid(data.seconds) || !valid(data.effective) || typeof data.forced !== "boolean") throw new Error("unreadable screen saver timer");
  return data as { seconds: number | null; forced: boolean; effective: number | null };
}

function command(program: string, args: string[]) {
  const r = spawnSync(program, args, { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0) throw new Error(`${program} couldn't update the screen saver timer`);
  return r.stdout;
}

/** After successful enrollment and on an existing node's next start. Save before writing, never over the
 * first backup, even if an update interrupted us. The periodic check reports failures and later changes. */
export function syncIdleSaver(home: string, config: Pick<NodeConfig, "agentsMac" | "enrolled">, run = command): void {
  if (!config.enrolled) return;
  try {
    if (config.agentsMac !== true) {
      // A Mac rejoined as a regular worker can still have the dedicated node's backup.
      restoreIdleSaver(home, run);
      return;
    }
    const { seconds, forced } = timer(run("/usr/bin/osascript", READ_SAVER));
    if (forced || seconds === 0) return;
    if (!existsSync(savedTimer(home))) writeAtomic(savedTimer(home), seconds === null ? "unset" : String(seconds));
    run("/usr/bin/defaults", ["-currentHost", "write", "com.apple.screensaver", "idleTime", "-int", "0"]);
  } catch {
    console.warn("fleetd couldn't update the screen saver timer. Check System Settings › Lock Screen.");
  }
}

/** Same undo locally and over SSH during machine removal. Only a Mac whose timer we changed has this file.
 * Only undo our zero, leaving a later change by the owner intact. On error keep the backup for a retry. */
export function restoreSaverCommand(home: string): string {
  return `saved=${q(savedTimer(home))}
if [ -f "$saved" ]; then
  current=$(/usr/bin/osascript -l JavaScript -e ${q(readHost + "String(seconds)")}) || exit 1
  case "$current" in ''|*[!0-9]*) [ "$current" = null ] || exit 1 ;; esac
  if [ "$current" = 0 ]; then
    old=$(cat "$saved") || exit 1
    case "$old" in
      unset) /usr/bin/defaults -currentHost delete com.apple.screensaver idleTime ;;
      ''|*[!0-9]*) exit 1 ;;
      *) /usr/bin/defaults -currentHost write com.apple.screensaver idleTime -int "$old" ;;
    esac || exit 1
  fi
  rm -f "$saved"
fi`;
}

export function restoreIdleSaver(home: string, run = command): void {
  if (existsSync(savedTimer(home))) run("/bin/sh", ["-c", restoreSaverCommand(home)]);
}

export function screenSaver(out: string): MacCheck {
  const id = "screen_saver";
  try {
    const { seconds, forced, effective } = timer(out);
    if (forced) {
      if (effective === 0) return { id, state: "ok", message: "A managed profile keeps the idle screen saver off." };
      return { id, state: "warn", message: "A managed profile controls the screen saver and can lock this Mac. Ask your administrator to set its idle timer to Never." };
    }
    if (seconds === 0 && effective !== 0) {
      return { id, state: "warn", message: "macOS is overriding the disabled screen saver timer. Ask your administrator to check for a managed profile." };
    }
    if (seconds === 0) {
      return { id, state: "ok", message: "fleetd keeps the idle screen saver off. Choose “Stop being the agents’ Mac” to restore its previous timer." };
    }
  } catch {
    return { id, state: "warn", message: "fleetd couldn't read the screen saver timer. Check System Settings › Lock Screen." };
  }
  return { id, state: "warn", message: "The idle screen saver can lock this Mac. Set Start Screen Saver when inactive to Never in System Settings › Lock Screen." };
}

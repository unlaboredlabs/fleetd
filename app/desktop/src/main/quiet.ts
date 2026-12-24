// A quiet moment: when the app may restart into a downloaded update without anyone noticing, and nothing asks first.
// One rule: fleetd hasn't been used for RESTART_AFTER_S (in-use.ts: input to its own windows, or their focus coming or
// going; typing in another app doesn't count), and nothing open or unsent in it would be lost. That is: no file window or
// message box of the app is up (dialogs.ts), no other window of its own is shown (a session window aside: it comes back),
// and no page holds what a restart would lose (an open dialog or sheet, a field typed into, a report with something
// entered, a screen taken over: renderer/src/held.ts; a session window's page is asked too). The app that comes back
// reopens as it was: its window at the same place and route, in front if it was, else behind the window the person works
// in, or minimized, or not open; and its session windows on their sessions, by update-restart.json, written just before
// the restart. A draft and where a chat was read from are kept by the page itself (chat/drafts.ts, chat/keptPlace.ts
// write them as the page goes).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareVersions } from "../shared/pairing";
import { RESTART_AFTER_S } from "../shared/updates";
import type { SessionBack } from "./sessionWindow";

/** A restart marker older than this is left over from an earlier run: the next start ignores it. */
export const RESTART_FRESH_MS = 10 * 60 * 1000;

export interface Windows {
  /** Windows besides the app's own and its session windows shown: a restart would end them under the person. A hidden
   * one, such as the agents' Mac menu bar popover once closed, ends unseen; a session window comes back. */
  readonly others: number;
  /** A file window or message box of the app is up, or a page of its holds what a restart would lose or didn't answer. */
  readonly held: boolean;
}

/** The windows shown in `all` besides `own` (the app's own windows and its session windows): `Windows.others`. */
export const othersShown = <W extends { isVisible(): boolean }>(own: readonly W[], all: readonly W[]): number =>
  all.filter((w) => !own.includes(w) && w.isVisible()).length;

/** Now is a quiet moment, by the windows and the seconds since fleetd's windows last took input (in-use.ts OwnUse). */
export const isQuiet = (w: Windows, ownIdleSeconds: number): boolean =>
  !w.held && w.others === 0 && ownIdleSeconds >= RESTART_AFTER_S;

/** What the app was showing when it restarted itself into `version`. */
export interface Restart {
  readonly version: string;
  readonly at: number;
  /** The app's window as it was: shown (the relaunch shows it again, without the focus), minimized or hidden (it
   * comes back minimized), or none (it doesn't open). */
  readonly window: "shown" | "minimized" | "none";
  /** It was in front (shown): it comes back in front, so the next keystroke goes where it went before. */
  readonly focused?: boolean;
  /** Its route (`#/…`), to reopen on. */
  readonly hash: string;
  /** Its session windows open, each on its session's route (`#/session/…`), shown or minimized. */
  readonly sessions?: readonly SessionBack[];
}

/** Session windows a marker reopens at most. */
const SESSIONS_KEPT = 12;

/** Only a session's route, as main builds it (sessionHash): a marker never opens anything else. */
const sessionsOf = (v: unknown): SessionBack[] =>
  (Array.isArray(v) ? (v as unknown[]) : [])
    .flatMap((x) => {
      const s = x as Partial<SessionBack> | null;
      if (typeof s?.hash !== "string" || !/^#\/session\/[^#\s]+$/u.test(s.hash)) return [];
      return [{ hash: s.hash, window: s.window === "minimized" ? ("minimized" as const) : ("shown" as const) }];
    })
    .slice(0, SESSIONS_KEPT);

/** The marker's contents: a restart under way, or the version whose restart didn't take. */
type Marker = (Restart & { readonly kind: "restart" }) | { readonly kind: "failed"; readonly version: string };

const read = (file: string): Marker | null => {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as Partial<Restart> & { kind?: unknown };
    if (typeof v.version !== "string") return null;
    if (v.kind === "failed") return { kind: "failed", version: v.version };
    if (v.kind !== "restart" || typeof v.at !== "number") return null;
    const window = v.window === "none" || v.window === "minimized" ? v.window : "shown";
    const sessions = sessionsOf(v.sessions);
    return {
      kind: "restart",
      version: v.version,
      at: v.at,
      window,
      ...(window === "shown" && v.focused === true ? { focused: true } : {}),
      hash: typeof v.hash === "string" && v.hash.startsWith("#") ? v.hash : "",
      ...(sessions.length > 0 ? { sessions } : {}),
    };
  } catch {
    return null;
  }
};

const write = (file: string, m: Marker): void => {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(m));
  } catch {
    // Not kept: the app comes back as a launch does, its window in front.
  }
};

/** Kept just before a quiet restart into `r.version`. */
export const markRestart = (file: string, r: Restart): void => write(file, { kind: "restart", ...r });

/**
 * At start: how the app was when it restarted itself, or null for a launch of any other kind. A restart that came back
 * on another version than it went to didn't install: that version is remembered, and never restarted into quietly
 * again (the next quit installs it, as before), so a failing install can't restart the app over and over.
 */
export const takeRestart = (file: string, running: string, now: number): Restart | null => {
  const m = read(file);
  if (m === null || m.kind === "failed") return null;
  // It took when the app runs that version or a newer one (build metadata aside).
  if (m.version === running || (compareVersions(running, m.version) ?? -1) >= 0) rmSync(file, { force: true });
  else write(file, { kind: "failed", version: m.version });
  return now - m.at >= 0 && now - m.at < RESTART_FRESH_MS ? m : null;
};

/** `version`'s quiet restart came back on the version before: it waits for a quit instead. */
export const restartFailed = (file: string, version: string): boolean => {
  const m = read(file);
  return m?.kind === "failed" && m.version === version;
};

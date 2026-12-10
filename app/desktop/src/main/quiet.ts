// A quiet moment: when the app may restart into a downloaded update without anyone noticing, and nothing asks first.
// That is when no other window of its own is shown (a session window aside: it comes back), no page holds what a
// restart would lose (an open dialog or sheet, a field typed into, a chat draft's files, a screen
// taken over: renderer/src/held.ts, as the web page asks before it switches builds; a session window's page is asked
// too), and either no window is shown at all or fleetd itself is not in use (in-use.ts): no input to its windows for
// RESTART_WAIT's seconds, the longer while one is in front. Typing in another app doesn't hold it: only fleetd's own
// windows' input counts. Never mid-typing or mid-drag in fleetd: either is input. The app that comes back reopens as it
// was: its window at the same place and route, in front if it was (else shown without taking the focus, or
// minimized, or not open), and its session windows on their sessions, by update-restart.json, written just before the
// restart. A draft's words and where a chat was read from are kept by the page itself (chat/drafts.ts, chat/keptPlace.ts
// write them as the page goes).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareVersions } from "../shared/pairing";
import { notInUse, RESTART_WAIT } from "./in-use";
import type { SessionBack } from "./sessionWindow";

/** A restart marker older than this is left over from an earlier run: the next start ignores it. */
export const RESTART_FRESH_MS = 10 * 60 * 1000;

export interface Windows {
  /** A fleetd window has the focus: an update waits longer for fleetd to go unused (RESTART_WAIT), and it comes back in
   * front. */
  readonly focused: boolean;
  /** The app's own windows and its session windows shown (visible and not minimized): the idle rule applies. */
  readonly shown: number;
  /** Windows besides the app's own and its session windows shown: a restart would end them under the person. A hidden
   * one, such as the agents' Mac menu bar popover once closed, ends unseen; a session window comes back. */
  readonly others: number;
  /** A page of the app's holds what a restart would lose, or didn't answer. */
  readonly held: boolean;
}

/** A window as `windowsOf` reads it (Electron's BrowserWindow). */
export interface Win {
  isVisible(): boolean;
  isMinimized(): boolean;
}

/** `main` (the app's own windows), `sessions` (its session windows) and every window as `Windows`, but `held`, which
 * only the pages say: a session window's too, which holds the restart only as any page does. */
export const windowsOf = (main: readonly Win[], sessions: readonly Win[], all: readonly Win[], focused: boolean): Omit<Windows, "held"> => ({
  focused,
  shown: [...main, ...sessions].filter((w) => w.isVisible() && !w.isMinimized()).length,
  others: all.filter((w) => !main.includes(w) && !sessions.includes(w) && w.isVisible()).length,
});

/** Now is a quiet moment, by the windows and the seconds since fleetd's windows last took input (in-use.ts OwnUse). */
export const isQuiet = (w: Windows, ownIdleSeconds: number): boolean =>
  !w.held && w.others === 0 && (w.shown === 0 || notInUse(w.focused, ownIdleSeconds, RESTART_WAIT));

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

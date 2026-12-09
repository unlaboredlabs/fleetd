// The app's own stop on a bad build, now that every app takes a new build at once (no rollout stages for the desktop):
// a version this app updated into whose page dies twice, or whose launches twice never load a page, within
// GUARD_WINDOW_MS of its first run is left at once for any other build the feed offers, newer or older, or else for the
// version it came from, by that build's own feed (its release on GitHub, `build-<n>`), and is skipped from then on:
// the feeds may offer it, the app never downloads it again. A version it went back to is never judged again (no loop
// between two bad ones), nor one it was installed on (nothing to go back to). Kept in update-guard.json in the app's
// data: counts and versions, nothing else.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareVersions } from "../shared/pairing";

/** How long after a new version's first run a death or a failed launch counts against it. */
export const GUARD_WINDOW_MS = 10 * 60 * 1000;
/** Deaths and failed launches in that window that send the app back. */
export const GUARD_AT_MOST = 1;
/** Versions skipped that are kept, newest last. */
const SKIPPED_KEPT = 20;

export interface Guard {
  /** The version this app runs. */
  readonly version: string;
  /** The version it updated from, to go back to; none when it was installed on this one or came back to it. */
  readonly previous?: string;
  /** When it first ran. */
  readonly firstRunAt: number;
  /** Pages that died and launches that never loaded a page, within the window. */
  readonly bad: number;
  /** The run now hasn't loaded a page yet: if it ends so, the next start counts it. */
  readonly loading: boolean;
  /** Versions that went bad here: never downloaded again. */
  readonly skipped: readonly string[];
}

export const readGuard = (file: string): Guard | null => {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as Partial<Guard>;
    if (typeof v.version !== "string" || typeof v.firstRunAt !== "number") return null;
    return {
      version: v.version,
      ...(typeof v.previous === "string" ? { previous: v.previous } : {}),
      firstRunAt: v.firstRunAt,
      bad: typeof v.bad === "number" ? v.bad : 0,
      loading: v.loading === true,
      skipped: Array.isArray(v.skipped) ? v.skipped.filter((s): s is string => typeof s === "string") : [],
    };
  } catch {
    return null;
  }
};

const writeGuard = (file: string, g: Guard): void => {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(g));
  } catch {
    // Not kept: this run isn't judged.
  }
};

const judged = (g: Guard, now: number) => g.previous !== undefined && now - g.firstRunAt < GUARD_WINDOW_MS;

/** What the guard says: run on, or go back to `to` (a version) and skip this one. */
export type Verdict = { kind: "fine" } | { kind: "back"; to: string };

const verdict = (g: Guard, now: number): Verdict =>
  judged(g, now) && g.bad > GUARD_AT_MOST && g.previous !== undefined ? { kind: "back", to: g.previous } : { kind: "fine" };

/**
 * At start, running `running`: a new version starts being judged, and a run of the same one before that never loaded a
 * page counts against it. Its verdict: a launch that keeps failing goes back from here.
 */
export function guardStart(file: string, running: string, now: number): Verdict {
  const was = readGuard(file);
  let g: Guard;
  if (was === null) {
    // Installed on this version, or from before the guard: nothing to go back to.
    g = { version: running, firstRunAt: now, bad: 0, loading: true, skipped: [] };
  } else if (was.version !== running) {
    // Updated forward: the version before is where to go back to. Back (a pull, or this guard): never judged again.
    const forward = (compareVersions(running, was.version) ?? 0) > 0;
    // Forward from a version it left as bad: the one to go back to is still the one before that.
    const previous = was.skipped.includes(was.version) ? was.previous : was.version;
    g = { version: running, ...(forward && previous !== undefined ? { previous } : {}), firstRunAt: now, bad: 0, loading: true, skipped: was.skipped };
  } else {
    g = { ...was, bad: was.bad + (was.loading && judged(was, now) ? 1 : 0), loading: true };
  }
  writeGuard(file, g);
  return verdict(g, now);
}

/** A page of the app loaded: this launch worked. */
export function guardLoaded(file: string): void {
  const g = readGuard(file);
  if (g !== null && g.loading) writeGuard(file, { ...g, loading: false });
}

/** A page of the app died (not a clean exit). Its verdict. */
export function guardDied(file: string, now: number): Verdict {
  const g = readGuard(file);
  if (g === null || !judged(g, now)) return { kind: "fine" };
  const next = { ...g, bad: g.bad + 1 };
  writeGuard(file, next);
  return verdict(next, now);
}

/** Going back from the version it runs: skipped from now on. */
export function guardSkip(file: string, version: string): void {
  const g = readGuard(file);
  if (g === null || g.skipped.includes(version)) return;
  writeGuard(file, { ...g, skipped: [...g.skipped, version].slice(-SKIPPED_KEPT) });
}

/** `version` went bad here before: the app doesn't download it. */
export const guardSkips = (file: string, version: string): boolean => readGuard(file)?.skipped.includes(version) === true;

/**
 * Where `version`'s own build is published, beside the feed `url` (the edge release: `…/download/edge`): its release
 * `build-<n>`, where latest-*.yml offers that version. None for a feed elsewhere (FLEETD_BASE_URL) or a version from
 * before numbered builds.
 */
export function buildFeed(url: string, version: string): string | undefined {
  const build = /^(\d+\.\d+\.\d+)(?:\+|$)/u.exec(version)?.[1];
  if (build === undefined || !url.endsWith("/download/edge")) return undefined;
  return `${url.slice(0, -"edge".length)}build-${build}`;
}

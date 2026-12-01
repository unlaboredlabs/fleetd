// One fleetd on a Mac. The .dmg drags the app to /Applications, the installer (site/install.sh) puts it where a copy
// already is, else /Applications, else ~/Applications, and the updater replaces it where it runs. A Mac that got both
// (an earlier install in ~/Applications, then the .dmg's in /Applications) showed two fleetd apps in Spotlight, with no
// way to tell which is current. So once the window shows, an app running from one of the two folders looks in the
// other: a fleetd there that is older and not running goes to the Trash, and the window says so in one line; at the
// same version the copy in /Applications stays. A newer copy there stays, and the window says to open that one. Only the
// other app bundle is ever touched, never the app's data (~/Library, ~/.fleetd), and only through the Trash.
import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const SYSTEM_APPS = "/Applications";
const NAME = "fleetd.app";

/** The bundle an executable runs from: `…/fleetd.app` for `…/fleetd.app/Contents/MacOS/fleetd`. */
export const bundleOf = (exe: string): string => dirname(dirname(dirname(exe)));

/** The other folder's fleetd.app, for an app running from /Applications or ~/Applications; null anywhere else (the
 * .dmg, Downloads, a translocated copy), where Move to Applications asks instead. */
export const otherPlace = (bundle: string, home: string): string | null => {
  const user = join(home, "Applications");
  if (bundle === join(SYSTEM_APPS, NAME)) return join(user, NAME);
  if (bundle === join(user, NAME)) return join(SYSTEM_APPS, NAME);
  return null;
};

/** Major, minor and patch of a version (`0.9.109`, `0.9.109-edge.3`); null when it has none. */
const parts = (version: string): readonly [number, number, number] | null => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

/** Below 0 when `a` is older than `b`, 0 when the same, above 0 when newer; null when either can't be read. */
export const compareVersions = (a: string, b: string): number | null => {
  const x = parts(a);
  const y = parts(b);
  if (x === null || y === null) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/** CFBundleShortVersionString from an XML Info.plist (electron-builder writes XML); null when there is none. */
export const plistVersion = (plist: string): string | null =>
  /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]?.trim() ?? null;

/** Whether any process runs an executable inside `bundle`, from `ps -axo comm=` (one full path a line on macOS). */
export const runsFrom = (ps: string, bundle: string): boolean => ps.split("\n").some((line) => line.trim().startsWith(`${bundle}/`));

export type Verdict =
  /** The other copy is older (or the same version, and this one is in /Applications), and not running: to the Trash. */
  | { readonly kind: "trash" }
  /** The other copy is newer: this one is the one to go, which only the person decides. */
  | { readonly kind: "newer" }
  /** Nothing to do: no other copy, one running, a version that can't be read, or the same version kept in /Applications. */
  | { readonly kind: "keep" };

export const verdict = (s: { readonly mine: string; readonly other: string | null; readonly running: boolean; readonly otherInSystem: boolean }): Verdict => {
  if (s.other === null || s.running) return { kind: "keep" };
  const order = compareVersions(s.other, s.mine);
  if (order === null) return { kind: "keep" };
  if (order > 0) return { kind: "newer" };
  if (order < 0 || !s.otherInSystem) return { kind: "trash" };
  return { kind: "keep" };
};

const tilde = (path: string, home: string): string => (path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path);
const folder = (bundle: string, home: string): string => tilde(dirname(bundle), home);

export interface TidyDeps {
  /** process.execPath: the running executable. */
  readonly exe: string;
  /** app.getVersion(). */
  readonly version: string;
  readonly home: string;
  /** The other copy's Info.plist, or null when it isn't there (or isn't a real folder: a link stays). */
  readonly readPlist: (bundle: string) => string | null;
  /** `ps -axo comm=`, or null when it couldn't run (then the copy counts as running, and stays). */
  readonly ps: () => Promise<string | null>;
  /** shell.trashItem. */
  readonly trash: (bundle: string) => Promise<void>;
  readonly log: (what: string, error?: unknown) => void;
}

/** Looks for the other copy and trashes it when it should go; the one line to show, or null when there's nothing to say. */
export const tidyDuplicate = async (deps: TidyDeps): Promise<string | null> => {
  const mine = bundleOf(deps.exe);
  const other = otherPlace(mine, deps.home);
  if (other === null) return null;
  const plist = deps.readPlist(other);
  if (plist === null) return null;
  const version = plistVersion(plist);
  const running = (await deps.ps().catch(() => null)) ?? `${other}/`;
  const v = verdict({ mine: deps.version, other: version, running: runsFrom(running, other), otherInSystem: other.startsWith(`${SYSTEM_APPS}/`) });
  if (v.kind === "newer") return `A newer fleetd (${version ?? "?"}) is in ${folder(other, deps.home)}: quit this one and open that one.`;
  if (v.kind !== "trash") return null;
  try {
    await deps.trash(other);
  } catch (error) {
    deps.log(`Couldn't move the other fleetd in ${folder(other, deps.home)} to the Trash`, error);
    return null;
  }
  deps.log(`Moved the other fleetd (${version ?? "?"}) in ${folder(other, deps.home)} to the Trash`);
  return `Moved the older fleetd (${version ?? "?"}) in ${folder(other, deps.home)} to the Trash. This one in ${folder(mine, deps.home)} is the one to use.`;
};

/** The real Mac's deps, but for the Trash and the log, which come from Electron. */
export const macDeps = (d: Pick<TidyDeps, "trash" | "log" | "version">): TidyDeps => ({
  ...d,
  exe: process.execPath,
  home: homedir(),
  readPlist: (bundle) => {
    try {
      if (!lstatSync(bundle).isDirectory()) return null;
      return readFileSync(join(bundle, "Contents/Info.plist"), "utf8");
    } catch {
      return null;
    }
  },
  ps: async () => (await promisify(execFile)("/bin/ps", ["-axo", "comm="], { maxBuffer: 8 * 1024 * 1024 })).stdout,
});

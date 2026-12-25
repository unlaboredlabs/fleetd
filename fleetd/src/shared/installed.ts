// What fleetd put on this machine outside its own folder, noted when it does it, so `fleetd uninstall` takes back
// exactly that (cli/setup/leave.ts): Claude Code, gh and Antigravity where the machine had none, and the line that
// turned Claude Code's own update off. What isn't noted was the person's already, and stays.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fleetdDir } from "./home.ts";

export type Installed = {
  /** Anthropic's installer was run by fleetd on a machine with no Claude Code of its kind. */
  claude?: true;
  /** Programs of one file (gh, agy), by path. */
  files?: string[];
  /** Claude Code's settings.json files fleetd turned the update off in. */
  updatesOff?: string[];
};

export const installedFile = (fleetd = fleetdDir()) => join(fleetd, "installed.json");

export function readInstalled(fleetd = fleetdDir()): Installed {
  try {
    const v = JSON.parse(readFileSync(installedFile(fleetd), "utf8"));
    const paths = (l: unknown) => (Array.isArray(l) ? l.filter((p): p is string => typeof p === "string" && p.startsWith("/")) : []);
    return { ...(v?.claude === true ? { claude: true } : {}), files: paths(v?.files), updatesOff: paths(v?.updatesOff) };
  } catch {
    return {};
  }
}

function note(change: (now: Installed) => Installed) {
  // A note that can't be written costs only a leftover at the uninstall: never the install it is about.
  try {
    const file = installedFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.new`, `${JSON.stringify(change(readInstalled()), null, 2)}\n`);
    renameSync(`${file}.new`, file);
  } catch {}
}
const more = (list: string[] | undefined, path: string) => [...new Set([...(list ?? []), path])];

/** Where Anthropic's installer puts Claude Code: the launcher, a link into its versions, and its own folders. */
export const claudeFiles = (home = homedir()) => ({
  launcher: join(home, ".local/bin/claude"),
  versions: join(home, ".local/share/claude"),
  rest: [join(home, ".local/state/claude"), join(home, ".cache/claude")],
});

/** Called before Anthropic's installer runs; the answer is called once it ended well. Notes nothing where a Claude
 * Code of its kind was there before, even half of one. */
export function notingClaude(home = homedir()): () => void {
  const at = claudeFiles(home);
  const had = existsSync(at.launcher) || existsSync(at.versions);
  return () => {
    if (!had) note((now) => ({ ...now, claude: true }));
  };
}

/** The same for a program of one file at `path`. */
export function notingFile(path: string): () => void {
  const had = existsSync(path);
  return () => {
    if (!had) note((now) => ({ ...now, files: more(now.files, path) }));
  };
}

export const noteUpdatesOff = (settings: string) => note((now) => ({ ...now, updatesOff: more(now.updatesOff, settings) }));

// The end of `fleetd uninstall`, once nothing of fleetd's runs here: what it downloaded goes, and what it changed
// outside its own folder is undone, by the notes it kept (shared/installed.ts). Never a Claude Code, gh or setting
// that was the person's before fleetd came. Their data (the workspace, the agents' folders) isn't touched here.
import { lstatSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { claudeFiles, installedFile, readInstalled } from "../../shared/installed.ts";
import { autoupdaterOff, turnAutoupdaterOn } from "../../node/runner/install.ts";
import { size } from "../transfer.ts";
import { nodeDirs } from "../../node/browser/nodejs.ts";
import { npmCacheDir } from "../../node/browser/npm.ts";

/** What fleetd fetches into its own folders, by the name a person knows it by. The next start fetches it again. */
export const downloads = (fleetd: string, nodeHome: string): [name: string, paths: string[]][] => [
  ["Chrome", ["ms-playwright", "install-tmp", "agent-browser", "onepassword"].map((d) => join(nodeHome, "browser", d)).concat(npmCacheDir(nodeHome))],
  ["Node.js", [nodeDirs(fleetd).dir]],
  ["Codex", [join(fleetd, "codex")]],
  ["OpenCode", [join(fleetd, "opencode")]],
  ["Grok Build", [join(fleetd, "grok")]],
  ["the Android emulator", [join(nodeHome, "device")]],
  ["Mac tools", [join(nodeHome, "mac"), join(nodeHome, "desktop", "mac")]],
  // The program its sessions ran from, pinned at each start (node/self_exe.ts): an uninstall that only removed
  // bin/fleetd would free nothing.
  ["copies of fleetd", [join(nodeHome, "bin")]],
];

/** Stop at the first link below the install or home directory. A recursive remove will unlink
 * a link at the end of a path, but would otherwise descend through one in the middle. */
function firstLink(root: string, path: string): string | undefined {
  let at = root;
  for (const part of relative(root, path).split(sep)) {
    at = join(at, part);
    const file = lstatSync(at, { throwIfNoEntry: false });
    if (!file) break;
    if (file.isSymbolicLink()) return at;
  }
}

/** The bytes under `path`, links counted as links; 0 when it isn't there. */
function bytes(path: string): number {
  try {
    const at = lstatSync(path);
    if (!at.isDirectory()) return at.size;
    return readdirSync(path).reduce((sum, name) => sum + bytes(join(path, name)), 0);
  } catch {
    return 0;
  }
}

const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Removes `paths` with what they held: their size, or why one stays. */
function remove(paths: string[]): number {
  const held = paths.reduce((sum, p) => sum + bytes(p), 0);
  for (const p of paths) rmSync(p, { recursive: true, force: true });
  return held;
}

/**
 * Removes the downloads, and, unless another workspace's fleetd still runs here (`shared`: it uses the same Claude Code
 * and settings), what fleetd installed and changed in the person's home. A line per thing done; what couldn't be
 * is said, and stops nothing.
 */
export function leave(fleetd: string, nodeHome: string, home: string, shared: boolean, tell: (line: string) => void): void {
  const short = (path: string) => (path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path);
  const tried = (what: string, run: () => void) => {
    try {
      run();
    } catch (error) {
      tell(`couldn't remove ${what}: ${(error as Error).message}`);
    }
  };

  // Check the same paths join() produces below, even for a home ending in / or /.
  fleetd = resolve(fleetd);
  nodeHome = resolve(nodeHome);
  if (lstatSync(fleetd, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  const gone: string[] = [];
  let freed = 0;
  for (const [name, paths] of downloads(fleetd, nodeHome)) {
    tried(name, () => {
      const entries = new Set(paths.map((path) => firstLink(fleetd, path) ?? path));
      // A linked node home leads to the enrollment and worktrees a plain uninstall keeps.
      entries.delete(nodeHome);
      const held = remove([...entries]);
      if (held > 0) gone.push(name);
      freed += held;
    });
  }
  const { dir, bin } = nodeDirs(fleetd);
  for (const name of ["node", "npm", "npx"]) {
    try {
      if (firstLink(fleetd, bin)) break;
      if (readlinkSync(join(bin, name)).startsWith(`${dir}/`)) rmSync(join(bin, name));
    } catch {}
  }
  for (const empty of [dirname(dir), join(nodeHome, "desktop")]) {
    try {
      if (!firstLink(fleetd, empty)) rmdirSync(empty);
    } catch {}
  }
  if (gone.length > 0) tell(`deleted what fleetd downloaded for its agents: ${listed(gone)} (${size(freed)})`);
  if (shared) return;

  const note = installedFile(fleetd);
  if (firstLink(fleetd, note)) return rmSync(note, { force: true });
  const noted = readInstalled(fleetd);
  if (noted.claude === true) {
    tried("Claude Code", () => {
      const at = claudeFiles(home);
      if (firstLink(home, dirname(at.launcher)) || firstLink(home, at.versions)) return;
      // A launcher that points elsewhere was put there since, by the person.
      let ours = false;
      try {
        ours = realpathSync(at.launcher).startsWith(`${realpathSync(at.versions)}/`);
      } catch {}
      if (!ours) return;
      const held = remove([at.launcher, at.versions, ...at.rest.filter((path) => !firstLink(home, dirname(path)))]);
      tell(`removed Claude Code, which fleetd had installed (${size(held)}); its sign-in and chats stay in ~/.claude`);
    });
  }
  for (const file of noted.files ?? []) {
    tried(short(file), () => {
      if (firstLink(home, dirname(file))) return;
      const held = remove([file]);
      if (held > 0) tell(`removed ${short(file)}, which fleetd had installed (${size(held)})`);
    });
  }
  for (const settings of noted.updatesOff ?? []) {
    tried(`the line fleetd added to ${short(settings)}`, () => {
      if (firstLink(home, settings)) {
        tell(`Left ${short(settings)} linked. To turn Claude Code's own updates on again, take DISABLE_AUTOUPDATER out of it.`);
      } else if (turnAutoupdaterOn(settings)) tell(`turned Claude Code's own updates on again in ${short(settings)}, as they were before fleetd`);
    });
  }
  // Setups from before fleetd kept these notes: whose line it is can't be told, so it is the person's to remove.
  const own = join(home, ".claude/settings.json");
  try {
    if ((noted.updatesOff ?? []).length === 0 && !firstLink(home, own) && autoupdaterOff(own)) {
      tell(`Claude Code's own updates are off in ${short(own)}: to turn them on again, take DISABLE_AUTOUPDATER out of it`);
    }
  } catch {
    // An unreadable settings folder only costs this reminder.
  }
  rmSync(note, { force: true });
}

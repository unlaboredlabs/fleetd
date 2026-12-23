// gh put on a machine the first time it needs it. A machine joins with gh only when a bot's repo is already on GitHub
// (hub/link/join_uses.ts); a GitHub repo added later still needs it: a joined machine clones a private repo through
// gh's credentials (actions/clone.ts), and an agent's `gh` (order_token.ts's wrapper, which runs the first real gh on
// PATH with its order's GH_TOKEN) has nothing to run without it. So the first clone of a GitHub repo, or the first
// session in a GitHub checkout, installs GitHub's own gh release into ~/.local/bin (cli/setup/gh_join.ts, the join's
// own installer) while the app shows "Installing gh" — never a command for the person to copy.
import { githubRemoteRepo, withoutHttpUsername } from "../../shared/git_host.ts";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ghAsset, installGh } from "../../cli/setup/gh_join.ts";
import { homeDir } from "../util.ts";

/** What the app shows while it runs. */
export const GH_INSTALLING = "Installing gh on this machine (first time)";

/** Where the installer puts gh. */
export const installedGh = (home = homeDir()) => join(home, ".local", "bin", "gh");

/** The gh that runs here: gh on PATH, else the one fleetd installed; undefined when there is none. */
export function ghAt(home = homeDir()): string | undefined {
  const onPath = Bun.which("gh", { PATH: process.env.PATH ?? "" });
  if (onPath !== null) return onPath;
  const local = installedGh(home);
  return existsSync(local) ? local : undefined;
}

/** Whether this machine can install gh itself: GitHub ships a gh build fleetd installs for it. */
export const ghInstallsItself = (platform: string = process.platform, arch: string = process.arch) => ghAsset(platform, arch) !== undefined;

/** Whether `url` (a clone URL or a git remote) is on GitHub. */
export const onGithub = (url: string) => {
  const remote = withoutHttpUsername(url.trim()).replace(/^http:\/\//, "https://");
  return /^(https:\/\/|ssh:\/\/git@|git@)/.test(remote) && githubRemoteRepo(remote) !== undefined;
};

/** Whether the checkout at `dir` pushes to GitHub: its origin's URL, read from git (a worktree's too). */
export function githubCheckout(dir: string): boolean {
  try {
    const r = Bun.spawnSync(["git", "-C", dir, "config", "--get", "remote.origin.url"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 && onGithub(r.stdout.toString());
  } catch {
    return false;
  }
}

/** Whether a GitHub repo here needs gh installed first: none here, and this machine can install it. */
export const ghMissing = (home = homeDir()) => ghAt(home) === undefined && ghInstallsItself();

export type GhInstaller = () => Promise<{ bin: string } | { why: string }>;

const realInstaller: GhInstaller = () => installGh(process.platform, process.arch);

let running: Promise<string> | undefined;

/**
 * The gh this machine runs: the one here, else gh installed now (one install at a time, however many clones and
 * sessions wait on it), its folder put on this node's PATH so the sessions it starts find it. Throws, in a person's
 * words, when it can't be.
 */
export function ensureGh(install: GhInstaller = realInstaller, home = homeDir()): Promise<string> {
  const found = ghAt(home);
  if (found !== undefined) return Promise.resolve(found);
  running ??= (async () => {
    try {
      const got = await install();
      if ("why" in got) throw new Error(`gh isn't installed on this machine and fleetd couldn't install it: ${got.why}`);
      const dir = join(got.bin, "..");
      const path = (process.env.PATH ?? "").split(delimiter);
      if (!path.includes(dir)) process.env.PATH = [dir, ...path.filter((d) => d !== "")].join(delimiter);
      return got.bin;
    } finally {
      running = undefined;
    }
  })();
  return running;
}

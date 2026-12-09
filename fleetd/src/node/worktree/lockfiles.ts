// The package managers' lockfiles: a reader's own setup installs from them (warm.ts), and a bot's setup that names no
// inputs of its own is keyed on the repo's tracked ones (setup.ts, ../place/image.ts), so it runs again when one changes
// and is skipped while none has.
import type { WorktreeSetup } from "../../shared/contracts.ts";

/** Each lockfile's name, with the command that installs from it. */
export const INSTALLS: ReadonlyArray<readonly [string, string]> = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile --prefer-offline"],
  ["package-lock.json", "npm ci --prefer-offline --no-audit --no-fund"],
  ["yarn.lock", "yarn install --frozen-lockfile --prefer-offline"],
  ["bun.lock", "bun install --frozen-lockfile"],
];

const NAMES = new Set(INSTALLS.map(([name]) => name));

/** The lockfiles among `paths` (repo-relative), in any directory. */
export const lockfiles = (paths: ReadonlyArray<string>): string[] => paths.filter((p) => NAMES.has(p.slice(p.lastIndexOf("/") + 1))).sort();

/** The files `setup` is keyed on: its own inputs, else the repo's tracked lockfiles, which `tracked` lists. */
export const inputsOf = (setup: WorktreeSetup, tracked: () => ReadonlyArray<string>): string[] => (setup.inputs?.length ? [...setup.inputs] : lockfiles(tracked()));

const list = (cwd: string, args: string[]): string[] => {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().split("\0").filter(Boolean) : [];
};

/** The files git tracks in the worktree at `cwd`; none outside a repo. */
export const trackedIn = (cwd: string) => (): string[] => list(cwd, ["ls-files", "-z"]);

/** The files at commit `ref` of the checkout `root`. */
export const trackedAt = (root: string, ref: string) => (): string[] => list(root, ["ls-tree", "-r", "-z", "--name-only", ref]);

// The bench's local git: one bare mirror per repo under the bench home, fetched from GitHub by the freeze and the
// bench command (read only, never a push), and each replay's own origin made from it, a bare repo whose only branch is
// `main` at the case's starting commit. A replay's writer pushes there and nowhere else.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BENCH_HOME, GITHUB, type Repo } from "./cases.ts";

export const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }).trim();

export const mirrorDir = (repo: Repo) => path.join(BENCH_HOME, "mirrors", `${repo}.git`);

/** A local checkout whose objects a mirror can borrow (git alternates), so fleetd's history isn't downloaded again. */
const LOCAL_OBJECTS: Partial<Record<Repo, string>> = {
  fleetd: (() => {
    try {
      return path.resolve(git(path.dirname(new URL(import.meta.url).pathname), "rev-parse", "--git-common-dir"), "objects");
    } catch {
      return undefined;
    }
  })(),
};

/**
 * The repo's mirror, its `main` fetched from GitHub now when `fetch` (the gh login reads a private repo; nothing is
 * pushed). Kept across runs: a later fetch brings only what's new. It owns every object it needs: one borrowed from
 * the devbox's checkout to fetch faster is copied in after, so a replay's sandbox shows the mirror's objects and no
 * checkout of the devbox's.
 */
export const ensureMirror = (repo: Repo, fetch = true) => {
  const dir = mirrorDir(repo);
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    git(dir, "init", "-q", "--bare");
    const local = LOCAL_OBJECTS[repo];
    if (local !== undefined && fs.existsSync(local)) fs.writeFileSync(path.join(dir, "objects/info/alternates"), `${local}\n`);
    fetch = true;
  }
  if (fetch) {
    execFileSync(
      "git",
      ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "fetch", "-q", "--no-tags", `https://github.com/${GITHUB[repo]}.git`, "+refs/heads/main:refs/heads/main"],
      { cwd: dir, stdio: ["ignore", "ignore", "pipe"] },
    );
  }
  const alternates = path.join(dir, "objects/info/alternates");
  if (fs.existsSync(alternates)) {
    git(dir, "-c", "pack.threads=2", "repack", "-a", "-d", "-q");
    fs.rmSync(alternates);
  }
  return dir;
};

/** Whether the mirror has `sha` (a commit on its main or before it). */
export const hasCommit = (repo: Repo, sha: string) => {
  try {
    git(mirrorDir(repo), "cat-file", "-e", `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
};

/**
 * A replay's origin under `dir`: a bare repo borrowing the mirror's objects, `main` at `base` and no other ref, so
 * nothing after the starting commit is reachable from it. Returns its path.
 */
export const originAt = (repo: Repo, base: string, dir: string) => {
  const origin = path.join(dir, `${repo}.git`);
  fs.mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  fs.writeFileSync(path.join(origin, "objects/info/alternates"), `${path.join(mirrorDir(repo), "objects")}\n`);
  git(origin, "update-ref", "refs/heads/main", base);
  return origin;
};

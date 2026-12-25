// Adding a project, the machine's half (cli/setup/detect.rs): find checkouts, look
// at one. Clones and `gh repo list` are ../actions/clone.ts's.
import { type Dirent, existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { defaultBranch, git as runGit, hasHead } from "../worktree/index.ts";

const MAX_REPOS = 200;
export const PARTIAL = ".fleetd-partial-";
/** Where people keep checkouts, under the home directory. */
export const REPO_ROOTS = ["src", "code", "projects", "dev", "Developer", "repos", "git"];

/** Removes clones a previous node process left half done (`<dest>.fleetd-partial-<addId>`), under the usual source
 * dirs, two levels down. Lists them before it returns, as it runs at start, before any clone, and deletes them behind
 * the node's other work. How many it removed. */
export async function removePartials(home: string): Promise<number> {
  const partials: string[] = [];
  let dirs = REPO_ROOTS.map((r) => join(home, r));
  for (let depth = 0; depth < 2 && dirs.length; depth++) {
    const next: string[] = [];
    for (const dir of dirs) {
      let entries: Dirent[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {}
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const path = join(dir, e.name);
        if (e.name.includes(PARTIAL)) partials.push(path);
        else if (!existsSync(join(path, ".git"))) next.push(path);
      }
    }
    dirs = next;
  }
  let removed = 0;
  for (const path of partials) await rm(path, { recursive: true, force: true }).then(() => removed++, () => {});
  return removed;
}

const isDirectory = async (path: string) => (await stat(path).catch(() => undefined))?.isDirectory() ?? false;

/** Where a clone goes by default: the first of ~/src, ~/code, ~/projects that exists, else ~/src. */
export async function cloneRoot(home: string): Promise<string> {
  for (const name of ["src", "code", "projects"]) {
    const path = join(home, name);
    if (await isDirectory(path)) return path;
  }
  return join(home, "src");
}
/** Where a new project's folder goes by default. */
export const projectsRoot = (home: string) => join(home, "fleetd", "projects");

/** The origin's URL in a git config, else the first remote's. */
export function parseGitRemote(config: string): string | undefined {
  let section = "";
  let first: string | undefined;
  for (const raw of config.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      section = line;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== "url" || !section.startsWith("[remote ")) continue;
    const url = line.slice(eq + 1).trim();
    if (section === '[remote "origin"]') return url;
    first ??= url;
  }
  return first;
}

export type Repo = { path: string; remote?: string };

/** Git checkouts under the usual roots, at most two levels down, without looking inside a checkout. */
export async function scan(home: string): Promise<{ cloneRoot: string; repos: Repo[] }> {
  const repos: Repo[] = [];
  const seen = new Set<string>();
  const visit = async (dir: string, depth: number): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "target")
        .map((e) => e.name)
        .sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (repos.length === MAX_REPOS) return;
      const path = join(dir, name);
      if (path.includes(PARTIAL)) continue;
      const git = join(path, ".git");
      if (await isDirectory(git)) {
        const key = path.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        let remote: string | undefined;
        try {
          remote = parseGitRemote(await readFile(join(git, "config"), "utf8"));
        } catch {}
        repos.push({ path, ...(remote ? { remote } : {}) });
      } else if (depth < 2) await visit(path, depth + 1);
    }
  };
  for (const root of REPO_ROOTS) {
    if (repos.length === MAX_REPOS) break;
    await visit(join(home, root), 1);
  }
  return { cloneRoot: await cloneRoot(home), repos };
}

export type RepoFacts = { exists: boolean; isGit: boolean; remote?: string; origin?: string; checkedOut: boolean; defaultBranch?: string; workflowFiles: string[] };

/** What is at `path`: whether it exists and is a checkout, its remote, what is checked out, default branch and workflow files. */
export async function inspect(path: string): Promise<RepoFacts> {
  if (!existsSync(path)) return { exists: false, isGit: false, checkedOut: false, workflowFiles: [] };
  const git = join(path, ".git");
  if (!existsSync(git)) return { exists: true, isGit: false, checkedOut: false, workflowFiles: [] };
  let remote = (await runGit(path, ["remote", "get-url", "origin"]).catch(() => "")).trim() || undefined;
  if (!remote) {
    try {
      remote = parseGitRemote(readFileSync(join(git, "config"), "utf8"));
    } catch {}
  }
  const origin = (await runGit(path, ["config", "--get-all", "remote.origin.url"]).catch(() => "")).split("\n")[0]!.trim();
  let workflowFiles: string[] = [];
  try {
    workflowFiles = readdirSync(join(path, ".github/workflows"))
      .filter((n) => n.endsWith(".yml") || n.endsWith(".yaml"))
      .sort();
  } catch {}
  const branch = await defaultBranch(path);
  return { exists: true, isGit: true, checkedOut: await hasHead(path), ...(remote ? { remote } : {}), ...(origin ? { origin } : {}), ...(branch ? { defaultBranch: branch } : {}), workflowFiles };
}

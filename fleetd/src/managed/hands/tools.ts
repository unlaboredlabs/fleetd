// Only the computer, and only for a keeper that asks. Folder names narrow the candidates. Git decides, again at
// each command's end. An ignored directory can still have tracked files, in which case all of it goes first.
import type { Root } from "./tree.ts";
import type { Owner } from "./user.ts";

const OUTPUT = /\/(?:node_modules|\.pnpm(?:-store)?|\.yarn\/(?:cache|unplugged)|\.venv|venv|__pycache__|\.tox|\.mypy_cache|\.pytest_cache|\.ruff_cache|target|\.gradle|\.next|\.turbo|\.nx\/cache|\.parcel-cache|vendor|\.bundle|Pods|DerivedData|\.dart_tool|\.terraform|\.cache)(?=\/|$)/;

/** Outermost tool folder containing an entry in dir. Never the checkout itself or the repository's own files. */
export function toolFolder(work: string, dir: string): string | undefined {
  if (!dir.startsWith(work + "/")) return;
  const relative = dir.slice(work.length);
  const match = OUTPUT.exec(relative);
  if (!match || relative.includes("/.git/") || relative.endsWith("/.git")) return;
  return dir.slice(0, work.length + match.index + match[0].length);
}

export async function ignored(work: Root, owner: Owner | undefined, folders: string[]): Promise<Set<string>> {
  if (!folders.length) return new Set();
  // Without --no-index, check-ignore first removes every pathspec matched by the index. A literal directory
  // with a trailing slash matches everything under it, including a force-added file several levels down.
  const input = folders.map((path) => "./" + path.slice(work.path.length + 1) + "/\0").join("");
  const as = owner ? ["/usr/bin/setpriv", "--reuid=" + owner.uid, "--regid=" + owner.gid, "--clear-groups", "--"] : [];
  try {
    const git = Bun.spawn([...as, "/usr/bin/git", "--no-optional-locks", "-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"], {
      cwd: work.dir, env: { PATH: "/usr/bin:/bin", GIT_DIR: ".git", GIT_WORK_TREE: "." },
      stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 1_000,
    });
    const [names, errors, code] = await Promise.all([new Response(git.stdout).text(), new Response(git.stderr).text(), git.exited]);
    if (code === 0 && !errors) return new Set(names.split("\0").filter(Boolean).map((name) => work.path + name.slice(1, -1)));
  } catch {}
  return new Set();
}

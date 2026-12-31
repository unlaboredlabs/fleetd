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
  // Without --no-index, check-ignore first removes every pathspec matched by the index. A missing directory
  // needs the slash for "vendor/". But "vendor/*" matches that spelling too, even with "!vendor/keep/".
  const input = folders.map((path) => {
    const dir = "./" + path.slice(work.path.length + 1);
    return dir + "\0" + dir + "/\0";
  }).join("");
  const as = owner ? ["/usr/bin/setpriv", "--reuid=" + owner.uid, "--regid=" + owner.gid, "--clear-groups", "--"] : [];
  const run = async (args: string[], stdin?: string) => {
    const git = Bun.spawn([...as, "/usr/bin/git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd: work.dir, env: { PATH: "/usr/bin:/bin", GIT_DIR: ".git", GIT_WORK_TREE: "." },
      stdin: stdin ? Buffer.from(stdin) : "ignore", stdout: "pipe", stderr: "pipe", timeout: 1_000,
    });
    const [names, errors, code] = await Promise.all([new Response(git.stdout).text(), new Response(git.stderr).text(), git.exited]);
    if (code === 0 && !errors) return names.split("\0");
  };
  try {
    const fields = await run(["check-ignore", "-v", "-z", "--stdin"], input);
    if (!fields) return new Set();
    const matches = new Map<string, string>();
    const ignored = new Set<string>();
    const slashOnly: string[] = [];
    // Verbose output gives source, line, pattern and path. A rule for children alone doesn't count.
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const pattern = fields[i + 2]!, name = fields[i + 3]!;
      if (pattern.startsWith("!")) continue;
      if (!name.endsWith("/")) matches.set(name, pattern);
      else {
        const dir = name.slice(0, -1);
        if (matches.get(dir) === pattern) ignored.add(work.path + dir.slice(1));
        else if (pattern.endsWith("/")) slashOnly.push(dir);
      }
    }
    // "vendor/" rules out tracked children, but not a tracked file named "vendor".
    if (slashOnly.length) {
      const tracked = await run(["--literal-pathspecs", "ls-files", "-z", "--", ...slashOnly]);
      if (tracked) for (const dir of slashOnly) if (!tracked.includes(dir.slice(2))) ignored.add(work.path + dir.slice(1));
    }
    return ignored;
  } catch {}
  return new Set();
}

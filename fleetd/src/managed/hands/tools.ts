// Only the computer, and only for a keeper that asks. Folder names narrow the candidates. Git decides, again at
// each command's end. An ignored directory can still have tracked files, in which case all of it goes first.
import { basename } from "node:path";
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

/** Only removed folders have a trailing slash. Git needs it to recognize rules like "node_modules/"
 * once the folder is gone. For existing folders ask about the directory itself, never a child. */
export async function ignored(work: Root, owner: Owner | undefined, folders: string[], local?: Set<string>): Promise<Set<string> | undefined> {
  if (!folders.length) return new Set();
  const input = folders.map((path) => "./" + path.slice(work.path.length + 1) + "\0").join("");
  const as = owner ? ["/usr/bin/setpriv", "--reuid=" + owner.uid, "--regid=" + owner.gid, "--clear-groups", "--"] : [];
  const run = async (args: string[], stdin?: string) => {
    const git = Bun.spawn([...as, "/usr/bin/git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd: work.dir, env: { PATH: "/usr/bin:/bin", GIT_DIR: ".git", GIT_WORK_TREE: "." },
      stdin: stdin ? Buffer.from(stdin) : "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    const [names, errors, code] = await Promise.all([new Response(git.stdout).text(), new Response(git.stderr).text(), git.exited]);
    // check-ignore can warn about a symlinked .gitignore and still report matches (0) or none (1).
    if (errors && (args[0] !== "check-ignore" || !errors.trimEnd().split("\n").every((line) => line.startsWith("warning: ")))) return;
    if (code === 0) return names.split("\0");
    if (args[0] === "check-ignore" && code === 1) return [];
  };
  try {
    const fields = await run(["check-ignore", "-v", "-z", "--stdin"], input);
    if (!fields) return;
    const ignored = new Set<string>();
    const slashOnly: string[] = [];
    // Verbose output gives source, line, pattern and path. A missing "vendor/" can match a
    // child rule, even "*" after "!vendor/". Only trust rules naming the folder literally.
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const pattern = fields[i + 2]!, name = fields[i + 3]!;
      if (pattern.startsWith("!")) continue;
      if (!name.endsWith("/")) {
        const path = work.path + name.slice(1);
        ignored.add(path);
        // core.excludesFile can live outside our watched roots. Never reuse that answer.
        const source = fields[i]!;
        if (source === ".git/info/exclude" || source === ".gitignore" || (!source.startsWith("/") && !source.startsWith("../") && source.endsWith("/.gitignore"))) local?.add(path);
      }
      else if (basename(pattern) === basename(name)) slashOnly.push(name.slice(0, -1));
    }
    // "vendor/" rules out tracked children, but not a tracked file named "vendor".
    if (slashOnly.length) {
      const tracked = await run(["--literal-pathspecs", "ls-files", "-z", "--", ...slashOnly]);
      if (!tracked) return;
      for (const dir of slashOnly) if (!tracked.includes(dir.slice(2))) ignored.add(work.path + dir.slice(1));
    }
    return ignored;
  } catch {}
}

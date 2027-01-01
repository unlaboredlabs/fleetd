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

const GIT_MS = 15_000;
/** One allowance of time for several questions to Git. `late`: Git didn't answer within it, and isn't asked again. */
export type GitTime = { left: number; took: number; late?: true };

function gitAt(work: Root, owner: Owner | undefined, time?: GitTime) {
  const as = owner ? ["/usr/bin/setpriv", "--reuid=" + owner.uid, "--regid=" + owner.gid, "--clear-groups", "--"] : [];
  return async (args: string[], stdin?: string) => {
    if (time?.late) return;
    const from = performance.now();
    const limit = Math.ceil(Math.min(GIT_MS, time?.left ?? GIT_MS));
    const git = Bun.spawn([...as, "/usr/bin/git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd: work.dir, env: { PATH: "/usr/bin:/bin", GIT_DIR: ".git", GIT_WORK_TREE: "." },
      stdin: stdin ? Buffer.from(stdin) : "ignore", stdout: "pipe", stderr: "pipe", timeout: limit, killSignal: "SIGKILL",
    });
    const all = Promise.all([new Response(git.stdout).text(), new Response(git.stderr).text(), git.exited]);
    // One that waits for a disk can outlive its kill, so don't wait for it to be gone.
    const over = Promise.withResolvers<undefined>();
    const timer = setTimeout(over.resolve, limit, undefined);
    const answer = await Promise.race([all, over.promise]).finally(() => clearTimeout(timer));
    const took = performance.now() - from;
    if (time) {
      time.took += took;
      time.left -= took;
      if (time.left <= 0) time.late = true;
    }
    if (!answer || git.signalCode) return;
    const [names, errors, code] = answer;
    // check-ignore can warn about a symlinked .gitignore and still report matches (0) or none (1).
    if (errors && (args[0] !== "check-ignore" || !errors.trimEnd().split("\n").every((line) => line.startsWith("warning: ")))) return;
    if (code === 0) return names.split("\0");
    if (args[0] === "check-ignore" && code === 1) return [];
  };
}

/** Unlike check-ignore, ls-files reads the index without statting folders being replaced. */
export async function trackedIn(work: Root, owner: Owner | undefined, folders: string[], time?: GitTime): Promise<string[] | undefined> {
  try {
    const paths = folders.map((path) => "./" + path.slice(work.path.length + 1));
    const files = await gitAt(work, owner, time)(["--literal-pathspecs", "ls-files", "-z", "--", ...paths]);
    return files?.filter(Boolean).map((path) => work.path + "/" + path);
  } catch {}
}

/** Only removed folders have a trailing slash. Git needs it to recognize rules like "node_modules/"
 * once the folder is gone. For existing folders ask about the directory itself, never a child. */
export async function ignored(work: Root, owner: Owner | undefined, folders: string[], local?: Set<string>, time?: GitTime): Promise<Set<string> | undefined> {
  if (!folders.length) return new Set();
  const input = folders.map((path) => "./" + path.slice(work.path.length + 1) + "\0").join("");
  const run = gitAt(work, owner, time);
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
      const removed = name.endsWith("/");
      if (removed && basename(pattern) !== basename(name)) continue;
      const folder = removed ? name.slice(0, -1) : name;
      const path = work.path + folder.slice(1);
      if (removed) slashOnly.push(folder);
      else ignored.add(path);
      // core.excludesFile can live outside our watched roots. Never reuse that answer.
      const source = fields[i]!;
      if (source === ".git/info/exclude" || source === ".gitignore" || (!source.startsWith("/") && !source.startsWith("../") && source.endsWith("/.gitignore"))) local?.add(path);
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

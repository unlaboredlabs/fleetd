// Which of a worktree's git-ignored files a tool makes again by itself: installed packages, build output, caches. A
// finished agent's folder is not kept for these, and one kept for real work gives them back. Each rule rests on what
// the tool itself left there, and a file no rule covers is unknown:
// - a package a lockfile names, as its install left it: a file written later (a dependency edited by hand) is unknown;
// - a folder its tool marked as a cache (CACHEDIR.TAG: cargo, uv, pytest, ruff, mypy; pyvenv.cfg: a virtualenv), but for
//   what an agent put beside the tool's own files there;
// - the output folder beside a package.json with a build script, and there only what builds alone write and the code and
//   pages written with it: a picture, a report or a script an agent put there is unknown;
// - a repository a script of the repo's fetched, as that script left it;
// - an exact copy of a file git has, as builds and staging folders hold;
// - what the repo's .gitattributes calls linguist-generated.
// Outside packages, settings, databases and recordings are unknown wherever they are, but for such copies.
import { createHash } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { exec } from "../util.ts";

const LOCKFILES = ["bun.lock", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];
/** What package managers and bundlers keep in node_modules for themselves. */
const TOOLS = /^\.(bin|cache|vite|vite-temp|vitest-cache|package-lock\.json|modules\.yaml|yarn-integrity|yarn-state\.yml|pnpm-workspace-state.*\.json|pnpm-task-run-state.*)$/;
/** Where pnpm and bun keep the packages themselves, each in a node_modules of its own. */
const STORES = [".pnpm", ".bun"];
/** How long after a package's folder is made its files still count as the install's: 99.9% of 330,000 took under 10 s. */
const INSTALL_MS = 30_000;
/** Output folders only a build tool writes in, and those people name too, where only BUILT and WRITTEN count. */
const TOOL_OUTPUT = [".next", ".nuxt", ".output", ".svelte-kit", ".astro", ".turbo", ".open-next", ".parcel-cache"];
const OUTPUT = ["dist", "out", "build"];
/** What builds alone write: these kinds, and code with a hash of its content in its name. */
const BUILT = /\.(d\.[cm]?ts|map|wasm|node|woff2?|ttf|otf|eot|br|dmg|AppImage|blockmap)$|[-.](?=[\w-]*\d)(?=[\w-]*[A-Z])(?=[\w-]*[a-z])[\w-]{8}\.(m?js|css)$|[-.](?=\d*[a-f])(?=[a-f]*\d)[a-f\d]{8,}\.(m?js|css)$/;
/** What people write too: a build's only when written within WITH_MS of a file of BUILT in the same output folder. */
const WRITTEN = /\.([cm]?js|css|html)$|^licenses?\.md$/i;
const WITH_MS = 5_000;
/** The first bytes of a compiled program: ELF, and Mach-O for one processor or more. */
const PROGRAM = ["7f454c46", "cffaedfe", "cafebabe"];
/** An app a packager put together, whole. */
const BUNDLE = /\.app$|-unpacked$/;
/** What a tool notes for its own next run, beside whatever it made. */
const NOTES = /\.tsbuildinfo$|^\.last-run\.json$/;
const PRECIOUS = /^\.env(\..*)?$|\.env$|\.(db|sqlite3?|db3|duckdb|mdb|rdb)(-(wal|shm|journal))?$|\.(sql|dump|mp4|webm|mov|mkv|avi|mjpeg|wav|mp3|m4a|ogg|cast)$/i;
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
/** What tools keep at the top of a cache beside its folders. */
const CACHE_FILES = /^(CACHEDIR\.TAG|pyvenv\.cfg|missing_stubs|\.(gitignore|lock|rustc_info\.json|rustdoc_fingerprint\.json|future-incompat-report\.json))$/;
/** The files other files are recognised by, to be deleted after those: a clean-up cut short leaves nothing unknown. */
export const proves = (path: string) => /^(CACHEDIR\.TAG|pyvenv\.cfg)$/.test(basename(path)) || BUILT.test(basename(path));

const memo = <T>(make: (key: string) => Promise<T>) => {
  const made = new Map<string, Promise<T>>();
  return (key: string) => {
    let value = made.get(key);
    if (!value) made.set(key, value = make(key));
    return value;
  };
};

async function starts(path: string, length: number): Promise<Buffer> {
  const file = await open(path).catch(() => undefined);
  if (!file) return Buffer.alloc(0);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

const isFolder = (path: string) => lstat(path).then((info) => info.isDirectory(), () => false);

/** Whose cache the folder `dir` is marked as, if one: cargo's, whose target people put files in too, or another tool's. */
async function tagged(dir: string): Promise<"cargo" | "other" | undefined> {
  if (await lstat(join(dir, "pyvenv.cfg")).then((info) => info.isFile(), () => false)) return "other";
  if ((await starts(join(dir, "CACHEDIR.TAG"), CACHE_TAG.length)).toString("latin1") !== CACHE_TAG) return;
  return basename(dir).startsWith(".") ? "other" : "cargo";
}

/**
 * Whether the repository at `dir` is one a script fetched and left as it is: its files are the tree the script noted in
 * .git/fleetd-tree (as app/native/rune.sh does, with its patches applied), and it has no commit made here.
 */
export async function fetched(dir: string): Promise<boolean> {
  const note = (name: string) => readFile(join(dir, ".git", name), "utf8").then((text) => text.trim().split("\n"), (): string[] => []);
  const [[tree = ""], shallow] = await Promise.all([note("fleetd-tree"), note("shallow")]);
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return false;
  const git = (...args: string[]) => exec(["git", "--no-optional-locks", "-C", dir, ...args], 30_000);
  const [changed, others, commits] = await Promise.all([
    git("diff", "--quiet", "--no-ext-diff", tree), git("ls-files", "--others"), git("rev-list", "--all", "--reflog", "HEAD"),
  ]);
  if (changed.error || others.error || others.stdout || commits.error) return false;
  return commits.stdout.trim().split("\n").every((commit) => shallow.includes(commit));
}

async function builds(dir: string): Promise<boolean> {
  try {
    const { scripts } = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    return Object.keys(scripts ?? {}).some((name) => /^(build|compile)(:|$)/.test(name));
  } catch {
    return false;
  }
}

/** Those of `paths` whose exact content a file of the commit checked out has. */
async function copies(root: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const listing = await exec(["git", "-C", root, "ls-tree", "-r", "-l", "-z", "HEAD"], 30_000);
  if (listing.error) return [];
  const blobs = new Set([...listing.stdout.matchAll(/(?:^|\0)100\d+ blob ([0-9a-f]+) +(\d+)\t/g)].map(([, id, size]) => `${size}:${id}`));
  const sizes = new Set([...blobs].map((blob) => Number(blob.split(":")[0])));
  const found: string[] = [];
  for (const path of paths) {
    const info = await lstat(join(root, path)).catch(() => undefined);
    // Only a file as long as one git has is read.
    if (!info?.isFile() || !sizes.has(info.size)) continue;
    const content = await readFile(join(root, path)).catch(() => undefined);
    if (content && blobs.has(`${content.length}:${createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")}`)) found.push(path);
  }
  return found;
}

/** Those of `paths` the repo's .gitattributes calls linguist-generated. */
async function generated(root: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const child = Bun.spawn(["git", "-C", root, "check-attr", "-z", "--stdin", "linguist-generated"], {
    stdin: Buffer.from(paths.join("\0") + "\0"), stdout: "pipe", stderr: "ignore", timeout: 30_000,
  });
  const [said, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) return [];
  const words = said.split("\0");
  return paths.filter((path, index) => words[index * 3] === path && ["set", "true"].includes(words[index * 3 + 2]!));
}

/** Those of `paths` (ignored files, relative to `root`) that a tool makes again. */
export async function remade(root: string, paths: string[]): Promise<Set<string>> {
  /** Every name in the lockfiles of `dir` and the folders above it, up to the worktree's own. */
  const locked: (dir: string) => Promise<Set<string>> = memo(async (dir) => {
    const names = new Set(dir === "." ? [] : await locked(dirname(dir)));
    for (const file of LOCKFILES) {
      const text = await readFile(join(root, dir, file), "utf8").catch(() => "");
      for (const [name] of text.matchAll(/(?:@[\w.~-]+\/)?[\w.~-]+/g)) names.add(name);
    }
    return names;
  });
  const made = memo(async (dir) => (await lstat(join(root, dir))).birthtimeMs);
  const tag = memo((dir) => tagged(join(root, dir)));
  const profile = memo((dir) => isFolder(join(root, dir, ".fingerprint")));
  const built = memo((dir) => builds(join(root, dir)));

  const installed = async (path: string, parts: string[]) => {
    const info = await lstat(join(root, path));
    if (info.isSymbolicLink()) return true;
    for (let at = parts.indexOf("node_modules"); at >= 0; at = parts.indexOf("node_modules", at + 1)) {
      const first = parts[at + 1] ?? "";
      if (STORES.includes(first) && parts.length === at + 3) return true;
      if (first.startsWith(".")) {
        if (TOOLS.test(first) && !PRECIOUS.test(basename(path))) return true;
        continue;
      }
      const end = at + (first.startsWith("@") ? 3 : 2);
      const name = parts.slice(at + 1, end).join("/");
      if (parts.length <= end || !(await locked(parts.slice(0, at).join("/") || ".")).has(name)) continue;
      // Electron's install script downloads it, long after the package itself is in place when run by hand.
      if (name === "electron" && parts[end] === "dist") return true;
      if (Math.max(info.mtimeMs, info.birthtimeMs) <= await made(parts.slice(0, end).join("/")) + INSTALL_MS) return true;
    }
    return false;
  };
  const cached = async (parts: string[]) => {
    for (let at = 1; at < parts.length; at++) {
      const dir = parts.slice(0, at).join("/");
      const whose = await tag(dir);
      if (!whose) continue;
      if (at === parts.length - 1) return CACHE_FILES.test(parts[at]!) || (parts[at] === "README.md" && parts[at - 1] === ".pytest_cache");
      if (whose === "other" || ["doc", "package"].includes(parts[at]!)) return true;
      // Cargo keeps .fingerprint in each folder it builds a profile in: debug, release, a target's or a profile's own.
      for (let deep = at + 1; deep < parts.length; deep++) if (await profile(parts.slice(0, deep).join("/"))) return true;
      return false;
    }
    return false;
  };
  /** When each output folder's files of BUILT were written, and the files of WRITTEN to hold against that. */
  const builtAt = new Map<string, number[]>();
  const written: { path: string; dir: string; at: number }[] = [];
  const output = async (path: string, parts: string[]) => {
    const name = parts.at(-1)!;
    // A package's own output folder is the install's, not a build's.
    const outside = parts.slice(0, -1).slice(0, parts.includes("node_modules") ? parts.indexOf("node_modules") : undefined);
    for (const [at, folder] of outside.entries()) {
      const own = TOOL_OUTPUT.includes(folder);
      if ((!own && !OUTPUT.includes(folder)) || !(await built(parts.slice(0, at).join("/") || "."))) continue;
      if (own || parts.slice(at + 1, -1).some((part) => BUNDLE.test(part))) return true;
      const dir = parts.slice(0, at + 1).join("/");
      if (BUILT.test(name) || WRITTEN.test(name)) {
        const { mtimeMs } = await lstat(join(root, path));
        if (!BUILT.test(name)) return void written.push({ path, dir, at: mtimeMs });
        if (!builtAt.get(dir)?.push(mtimeMs)) builtAt.set(dir, [mtimeMs]);
        return true;
      }
      if (!extname(path) && PROGRAM.includes((await starts(join(root, path), 4)).toString("hex"))) return true;
    }
    return false;
  };

  const found = new Set<string>();
  const precious: string[] = [];
  const unknown: string[] = [];
  const look = async (path: string) => {
    // A repository of its own, which git lists as a folder.
    if (path.endsWith("/")) return void (await fetched(join(root, path)) && found.add(path));
    const parts = path.split("/");
    const name = parts.at(-1)!;
    if (parts.includes("node_modules") && await installed(path, parts)) found.add(path);
    else if (PRECIOUS.test(name)) precious.push(path);
    else if (NOTES.test(name) || (parts.at(-2) === "__pycache__" && /\.py[co]$/.test(name))) found.add(path);
    else if (await cached(parts)) found.add(path);
    else {
      const made = await output(path, parts);
      if (made) found.add(path);
      else if (made === false) unknown.push(path);
    }
  };
  for (let at = 0; at < paths.length; at += 64) await Promise.all(paths.slice(at, at + 64).map((path) => look(path).catch(() => undefined)));
  for (const { path, dir, at } of written) {
    if (builtAt.get(dir)?.some((time) => Math.abs(time - at) <= WITH_MS)) found.add(path);
    else unknown.push(path);
  }
  for (const path of await generated(root, unknown)) found.add(path);
  for (const path of await copies(root, [...precious, ...unknown.filter((path) => !found.has(path))])) found.add(path);
  return found;
}

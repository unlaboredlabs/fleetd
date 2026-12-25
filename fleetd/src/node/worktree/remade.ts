// Which of a worktree's git-ignored files a tool makes again by itself: installed packages, build output, caches. A
// finished agent's folder is not kept for these, and one kept for real work gives them back. Each rule rests on what
// the tool itself left there, and a file no rule covers is unknown:
// - a package a lockfile names, as its install left it: a file written later (a dependency edited by hand) is unknown;
// - a folder its tool marked as a cache (CACHEDIR.TAG: cargo, uv, pytest, ruff, mypy; pyvenv.cfg: a virtualenv);
// - the output folder beside a package.json with a build script, and there only the kinds of file builds write: a
//   picture or a report an agent put there is unknown;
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
/** Output folders only a build tool writes in, and those people name too, where only BUILT counts. */
const TOOL_OUTPUT = [".next", ".nuxt", ".output", ".svelte-kit", ".astro", ".turbo", ".open-next", ".parcel-cache"];
const OUTPUT = ["dist", "out", "build"];
const BUILT = /\.([cm]?[jt]s|jsx|css|html|map|wasm|node|woff2?|ttf|otf|eot|br|dmg|AppImage|blockmap)$|^licenses?\.md$/i;
/** An app a packager put together, whole. */
const BUNDLE = /\.app$|-unpacked$/;
/** What a tool notes for its own next run, beside whatever it made. */
const NOTES = /\.tsbuildinfo$|^\.last-run\.json$/;
const PRECIOUS = /^\.env(\..*)?$|\.env$|\.(db|sqlite3?|db3|duckdb|mdb|rdb)(-(wal|shm|journal))?$|\.(sql|dump|mp4|webm|mov|mkv|avi|mjpeg|wav|mp3|m4a|ogg|cast)$/i;
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";

const memo = <T>(make: (key: string) => Promise<T>) => {
  const made = new Map<string, Promise<T>>();
  return (key: string) => {
    let value = made.get(key);
    if (!value) made.set(key, value = make(key));
    return value;
  };
};

async function tagged(dir: string): Promise<boolean> {
  if (await lstat(join(dir, "pyvenv.cfg")).then((info) => info.isFile(), () => false)) return true;
  const file = await open(join(dir, "CACHEDIR.TAG")).catch(() => undefined);
  if (!file) return false;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(CACHE_TAG.length), 0, CACHE_TAG.length, 0);
    return buffer.toString("latin1", 0, bytesRead) === CACHE_TAG;
  } finally {
    await file.close();
  }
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
  const cache: (dir: string) => Promise<boolean> = memo(async (dir) => dir !== "." && (await tagged(join(root, dir)) || await cache(dirname(dir))));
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
  const output = async (path: string, parts: string[]) => {
    for (const [at, name] of parts.slice(0, -1).entries()) {
      const own = TOOL_OUTPUT.includes(name);
      if ((!own && !OUTPUT.includes(name)) || !(await built(parts.slice(0, at).join("/") || "."))) continue;
      if (own || BUILT.test(parts.at(-1)!) || parts.slice(at + 1, -1).some((part) => BUNDLE.test(part))) return true;
      // A compiled program.
      if (!extname(path) && ((await lstat(join(root, path))).mode & 0o100)) return true;
    }
    return false;
  };

  const found = new Set<string>();
  const precious: string[] = [];
  const unknown: string[] = [];
  const look = async (path: string) => {
    // A repository of its own, which git lists as a folder: not a file to judge.
    if (path.endsWith("/")) return;
    const parts = path.split("/");
    const name = parts.at(-1)!;
    if (parts.includes("node_modules") && await installed(path, parts)) found.add(path);
    else if (PRECIOUS.test(name)) precious.push(path);
    else if (NOTES.test(name) || (parts.at(-2) === "__pycache__" && /\.py[co]$/.test(name))) found.add(path);
    else if (await cache(dirname(path)) || await output(path, parts)) found.add(path);
    else unknown.push(path);
  };
  for (let at = 0; at < paths.length; at += 64) await Promise.all(paths.slice(at, at + 64).map((path) => look(path).catch(() => undefined)));
  for (const path of await generated(root, unknown)) found.add(path);
  for (const path of await copies(root, [...precious, ...unknown.filter((path) => !found.has(path))])) found.add(path);
  return found;
}

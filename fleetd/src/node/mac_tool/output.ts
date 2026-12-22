// What a task on the agents' Mac can make again in its folder: the build output and caches `freeOutput` (host.ts) takes
// from a quiet task while a build has no room. By name, never by size or age: its source, commits, results, logs and
// whatever this doesn't know stay.
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { errnoName, exec } from "../util.ts";

/**
 * Safely rebuildable, agent-made cache directories under the agents' Mac's home directory, freed automatically when
 * disk space drops below LOW_FREE. Never touches user documents, Xcode itself, Xcode Archives, or simulator runtimes
 * or devices in use.
 */
export const REBUILDABLE_CACHES: readonly { rel: string; label: string }[] = [
  { rel: "Library/Developer/CoreSimulator/Caches", label: "CoreSimulator caches" },
  { rel: "Library/Logs/CoreSimulator", label: "CoreSimulator logs" },
  { rel: "Library/Caches/Homebrew", label: "Homebrew cache" },
  { rel: "Library/Caches/com.apple.dt.Xcode", label: "Xcode cache" },
  { rel: "Library/Caches/CocoaPods", label: "CocoaPods cache" },
  { rel: "Library/Caches/pnpm", label: "pnpm cache" },
  { rel: "Library/pnpm/store", label: "pnpm store" },
  { rel: ".local/share/pnpm/store", label: "pnpm store" },
  { rel: ".pnpm-store", label: "pnpm store" },
  { rel: ".npm/_cacache", label: "npm cache" },
  { rel: ".npm/_npx", label: "npx cache" },
  { rel: ".bun/install/cache", label: "bun cache" },
  { rel: "Library/Caches/Yarn", label: "Yarn cache" },
  { rel: "Library/Caches/org.swift.swiftpm", label: "SwiftPM cache" },
  { rel: "Library/Caches/Expo", label: "Expo cache" },
  { rel: ".expo/ios-simulator-app-cache", label: "Expo simulator cache" },
  { rel: "Library/Caches/node-gyp", label: "node-gyp cache" },
  { rel: "Library/Caches/pip", label: "pip cache" },
  { rel: "Library/Caches/uv", label: "uv cache" },
  { rel: "Library/Caches/go-build", label: "Go build cache" },
  { rel: "Library/Developer/Xcode/iOS DeviceSupport", label: "Xcode iOS DeviceSupport cache" },
];

/** Folders in a checkout a package manager or a build makes, taken only where git ignores them. `build`, `dist` and
 * `out` aren't here: agents keep results in them. */
const OUTPUT = new Set(["node_modules", "Pods", "DerivedData", ".build", ".one", ".next", ".turbo", ".gradle"]);
/** In the agent's own home; a link there to the Mac's person's is never followed. */
const HOME = [...REBUILDABLE_CACHES.map((c) => c.rel), ".cache", "Library/Caches", ".one/native"];

const isDir = (path: string) => lstat(path).then((s) => s.isDirectory(), () => false);

/** The folders under `dir` named in OUTPUT, not looking inside them. */
async function named(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (OUTPUT.has(entry.name)) found.push(path);
    else found.push(...(await named(path)));
  }
  return found;
}

/** Those of `paths` git ignores in `repo` with no tracked file inside; none where git can't say. */
async function ignored(repo: string, paths: string[]): Promise<string[]> {
  const kept: string[] = [];
  for (const path of paths) {
    const rel = `${relative(repo, path)}/`;
    if ((await exec(["git", "-C", repo, "check-ignore", "-q", "--", rel], 30_000)).error) continue;
    const tracked = await exec(["git", "-C", repo, "--literal-pathspecs", "ls-files", "--", rel], 30_000);
    if (!tracked.error && tracked.stdout === "") kept.push(path);
  }
  return kept;
}

/** The output in task folder `dir`, as paths in it; only what holds something. */
export async function outputOf(dir: string): Promise<string[]> {
  const real = await realpath(dir);
  const repo = join(real, "repo");
  const found = [join(real, "DerivedData")];
  if (await isDir(repo)) found.push(...(await ignored(repo, await named(repo))));
  for (const rel of HOME) {
    const path = join(real, "home", rel);
    // Through a link it is the person's own, which `relieve` looks after.
    if ((await realpath(path).catch(() => "")) === path) found.push(path);
  }
  const out: string[] = [];
  for (const path of found) if ((await isDir(path)) && (await removable(real, path)).length) out.push(relative(real, path));
  return out;
}

/** What goes from output folder `path`: not a build's logs and test results (`DerivedData/Logs`), nor the home's links
 * to the person's caches. */
async function removable(dir: string, path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  const home = path.startsWith(`${join(dir, "home")}/`);
  return entries.filter((e) => !(home && e.isSymbolicLink()) && !(basename(path) === "DerivedData" && e.name === "Logs")).map((e) => join(path, e.name));
}

/** Empties the output folders `paths` (`outputOf`) of task folder `dir`; what the Mac won't delete stays. */
export async function clearOutput(dir: string, paths: string[]): Promise<void> {
  for (const path of paths) for (const entry of await removable(dir, join(dir, path)).catch(() => [])) await removeEndedFolder(entry).catch(() => undefined);
}

/** Removes `dir` whole, its read-only folders too. */
export async function removeEndedFolder(dir: string): Promise<void> {
  try {
    return await rm(dir, { recursive: true, force: true });
  } catch (error) {
    // macOS says ENOTEMPTY for a read-only folder inside (DotSlash's apps), Linux EACCES.
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes(errnoName(error) ?? "") || !(await lstat(dir)).isDirectory()) throw error;
  }
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.uid !== process.getuid?.()) return;
    if (!(info.mode & 0o200)) await handle.chmod((info.mode & 0o777) | 0o200);
  } finally {
    await handle.close();
  }
  let blocked: unknown;
  for (const name of await readdir(dir)) {
    try {
      await removeEndedFolder(join(dir, name));
    } catch (error) {
      blocked ??= error;
    }
  }
  if (blocked) throw blocked;
  await rmdir(dir);
}

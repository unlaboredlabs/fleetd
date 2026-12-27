// What a task on the agents' Mac can make again in its folder: the build output and caches `freeOutput` (host.ts) takes
// from a quiet task while a build has no room. By name, never by size or age, and only what a build made: its source,
// commits, installed packages (an agent may have edited them), results, logs and whatever this doesn't know stay.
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
  { rel: "Library/Caches/ms-playwright", label: "Playwright browsers" },
  { rel: "Library/Caches/dotslash", label: "DotSlash cache" },
  { rel: "Library/Caches/electron", label: "Electron cache" },
  { rel: "Library/Caches/ReactNative", label: "React Native cache" },
  { rel: "Library/Caches/sentry-react-native", label: "Sentry React Native cache" },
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

/** The simulators' logs under that home. Their service keeps its own open for weeks, so they are cut to nothing where
 * they are: a deleted one held its space until the service ended (3.3 GB on Dec 25). */
export const SIMULATOR_LOGS = "Library/Logs/CoreSimulator";

/** What Xcode and SwiftPM build in a DerivedData or `.build`. Agents keep test results beside it. */
const PRODUCTS = /^(Build|Index(\.noindex)?|ModuleCache\.noindex|CompilationCache\.noindex|SDKStatCaches\.noindex|SDKExplicitPrecompiledModules|out|.+-apple-.+)$/;
/** Folders in a checkout a build makes, taken only where git ignores them, and what goes from each. `build`, `dist` and
 * `out` aren't here: agents keep results in them. */
const OUTPUT = new Map([
  ["DerivedData", PRODUCTS],
  [".build", PRODUCTS],
  [".one", /^native$/],
  [".next", /./],
  [".turbo", /./],
  [".gradle", /./],
]);
/** Never looked into: git's own, and installed packages. */
const SKIP = new Set([".git", "node_modules", "Pods"]);
/** A test run's results. A folder holding any, however deep, stays whole. */
const RESULTS = /\.xcresult$/i;
/** The coverage of a test run, beside Xcode's products. */
const COVERAGE = "ProfileData";
/** In the agent's own home; a link there to the Mac's person's is never followed. */
const HOME = [...REBUILDABLE_CACHES.map((c) => c.rel), SIMULATOR_LOGS, ".cache", "Library/Caches", ".one/native"];

const isDir = (path: string) => lstat(path).then((s) => s.isDirectory(), () => false);

/** Whether `dir` is or holds a test run's results; also true where it can't be read. */
async function holdsResults(dir: string): Promise<boolean> {
  if (RESULTS.test(basename(dir))) return true;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
  if (!entries || entries.some((e) => RESULTS.test(e.name))) return true;
  for (const e of entries) if (e.isDirectory() && (await holdsResults(join(dir, e.name)))) return true;
  return false;
}

/** The folders under `dir` named in OUTPUT, not looking inside them. */
async function named(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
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
  const found: string[] = [];
  for (const path of [join(real, "DerivedData"), ...((await isDir(repo)) ? await ignored(repo, await named(repo)) : [])]) {
    const names = await readdir(path).catch(() => []);
    found.push(...names.filter((name) => OUTPUT.get(basename(path))!.test(name)).map((name) => join(path, name)));
  }
  found.push(...HOME.map((rel) => join(real, "home", rel)));
  const out: string[] = [];
  for (const path of found) if ((await removable(real, path)).length) out.push(relative(real, path));
  return out;
}

/** What goes from output folder `path` of `dir`, a real path: nothing where `path` is a link or lies behind one (another
 * task's build, the person's own cache) or holds results; never coverage, nor the home's links to the person's caches. */
async function removable(dir: string, path: string): Promise<string[]> {
  if ((await realpath(path).catch(() => "")) !== path || !(await isDir(path)) || (await holdsResults(path))) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const home = path.startsWith(`${join(dir, "home")}/`);
  return entries.filter((e) => !(home && e.isSymbolicLink()) && e.name !== COVERAGE).map((e) => join(path, e.name));
}

/** Empties output folder `path` (`outputOf`) of task folder `dir` while the task is `quiet`; what the Mac won't delete stays. */
export async function clearOutput(dir: string, path: string, quiet: () => boolean): Promise<void> {
  const real = await realpath(dir);
  for (const entry of await removable(real, join(real, path)).catch(() => [])) if (quiet()) await removeEndedFolder(entry).catch(() => undefined);
}

/** Cuts every file in `dir` to nothing, no link followed. Whether any held something. */
export async function emptyLogs(dir: string): Promise<boolean> {
  if (!(await isDir(dir))) return false;
  let freed = false;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) freed = (await emptyLogs(path)) || freed;
    if (!entry.isFile()) continue;
    const log = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW).catch(() => undefined);
    if (!log) continue;
    try {
      if ((await log.stat()).blocks === 0) continue;
      await log.truncate(0);
      freed = true;
    } finally {
      await log.close();
    }
  }
  return freed;
}

/** Removes `dir` whole, its read-only folders too, and those macOS made with a rule against deleting them. */
export async function removeEndedFolder(dir: string): Promise<void> {
  try {
    return await rm(dir, { recursive: true, force: true });
  } catch (error) {
    if (!blocked(error)) throw error;
    // Library/Application Support and the like in a home: "everyone deny delete", which no mode bit undoes.
    if (process.platform === "darwin") await exec(["/bin/chmod", "-R", "-P", "-N", dir], 60_000);
  }
  return removeReadOnly(dir);
}

/** macOS says ENOTEMPTY for a read-only folder inside (DotSlash's apps), Linux EACCES. */
const blocked = (error: unknown) => ["EACCES", "EPERM", "ENOTEMPTY"].includes(errnoName(error) ?? "");

/** Refused even after `removeEndedFolder` took off rules and read-only modes: a signed app someone opened (EPERM, most
 * likely macOS's App Management protection) or a folder nobody may read (EACCES). Trying again soon changes nothing. */
export const refusal = (error: unknown) => ["EACCES", "EPERM"].includes(errnoName(error) ?? "");

async function removeReadOnly(dir: string): Promise<void> {
  try {
    return await rm(dir, { recursive: true, force: true });
  } catch (error) {
    if (!blocked(error) || !(await lstat(dir)).isDirectory()) throw error;
  }
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.uid !== process.getuid?.()) return;
    if (!(info.mode & 0o200)) await handle.chmod((info.mode & 0o777) | 0o200);
  } finally {
    await handle.close();
  }
  let kept: unknown;
  for (const name of await readdir(dir)) {
    try {
      await removeReadOnly(join(dir, name));
    } catch (error) {
      if (!kept || refusal(kept)) kept = error;
    }
  }
  if (kept) throw kept;
  await rmdir(dir);
}

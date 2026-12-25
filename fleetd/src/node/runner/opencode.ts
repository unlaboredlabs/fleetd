// The OpenCode a session on an added endpoint runs, on this machine: fleetd's own copy of the pinned release
// (./opencode_release.ts) at `<fleetd dir>/opencode/<version>/opencode`, installed at the first session that needs it,
// its archive's and its binary's sha256 checked. As with Codex (./codex_install.ts), no other copy ever runs, and a
// person's own `opencode` is never touched.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fleetdDir } from "../../shared/home.ts";
import { DOWNLOAD_WAIT_MS, type Fetch, sha256File, STAGING, sweepStaging } from "./codex_install.ts";
import { RELEASE, type Release } from "./opencode_release.ts";

const installRoot = () => join(fleetdDir(), "opencode");
export const pinnedPath = (root = installRoot(), release = RELEASE) => join(root, release.version, "opencode");
/** The copy already here, unchecked: what a session's start says it must install first when undefined. */
export const found = (root = installRoot()): string | undefined => (existsSync(pinnedPath(root)) ? pinnedPath(root) : undefined);

const fetchBytes: Fetch = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_WAIT_MS) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

function target(): string {
  const os = process.platform === "darwin" ? "macos" : process.platform;
  const cpu = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  return `${os}-${cpu}`;
}

/** `opencode --version`, with a home of the install's own and nothing of the machine's in its environment. */
async function version(binary: string, home: string): Promise<string | undefined> {
  const proc = Bun.spawn([binary, "--version"], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OPENCODE_PURE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" },
    cwd: home,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 ? out.trim() : undefined;
}

async function install(root: string, release: Release, get: Fetch): Promise<string> {
  const here = target();
  const [sum, binarySum] = [release.sha256[here], release.binarySha256[here]];
  if (!sum || !binarySum) throw new Error(`it has no official build fleetd runs for ${process.platform} on ${process.arch}`);
  mkdirSync(root, { recursive: true });
  sweepStaging(root, Date.now());
  const staged = join(root, `${STAGING}${randomUUID()}`);
  mkdirSync(staged);
  try {
    const payload = await get(release.url(here));
    if (createHash("sha256").update(payload).digest("hex") !== sum) throw new Error("the download doesn't match its checksum");
    const archive = join(staged, "archive");
    await Bun.write(archive, payload);
    // The Mac's is a zip, which its own tar opens as well.
    const tar = Bun.spawnSync(["tar", "-xf", archive, "-C", staged, release.member], { stdout: "ignore", stderr: "pipe" });
    if (tar.exitCode !== 0) throw new Error(`unpacking it failed: ${tar.stderr.toString().trim()}`);
    const binary = join(staged, release.member);
    if ((await sha256File(binary)) !== binarySum) throw new Error("the binary in the download doesn't match its checksum");
    chmodSync(binary, 0o755);
    const printed = await version(binary, staged);
    if (printed !== release.version) throw new Error(`the download ${printed === undefined ? "doesn't run here" : `says ${printed}, not ${release.version}`}`);
    const at = pinnedPath(root, release);
    mkdirSync(join(at, ".."), { recursive: true });
    renameSync(binary, at);
    return at;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

const stamp = (path: string) => {
  const s = statSync(path);
  return `${path}:${s.ino}:${s.size}:${s.mtimeMs}:${s.mode}`;
};
/** The copy this process found whole, so a later start doesn't hash it again. */
let verified: string | undefined;

async function intact(path: string, release: Release): Promise<boolean> {
  try {
    if (verified === stamp(path)) return true;
    return !!(statSync(path).mode & 0o100) && (await sha256File(path)) === release.binarySha256[target()];
  } catch {
    return false;
  }
}

/** The installs under way in this process, which every session starting meanwhile waits on. */
const installing = new Map<string, Promise<string>>();

/** The pinned OpenCode, installed first when it isn't here whole. Throws in a person's words. */
export function ensure(root = installRoot(), release: Release = RELEASE, get: Fetch = fetchBytes): Promise<string> {
  const underway = installing.get(root);
  if (underway) return underway;
  const run = (async () => {
    const path = pinnedPath(root, release);
    if (!(await intact(path, release))) {
      await install(root, release, get).catch((error: Error) => {
        throw new Error(`OpenCode ${release.version} isn't installed here and fleetd couldn't install it: ${error.message}`);
      });
    }
    verified = stamp(path);
    return path;
  })().finally(() => installing.delete(root));
  installing.set(root, run);
  return run;
}

/** Where OpenCode reads settings for the whole computer, whatever home it is given. */
export function managedPaths(platform: NodeJS.Platform = process.platform, user = userInfo().username): string[] {
  if (platform !== "darwin") return ["/etc/opencode"];
  const plist = "ai.opencode.managed.plist";
  return ["/Library/Application Support/opencode", `/Library/Managed Preferences/${user}/${plist}`, `/Library/Managed Preferences/${plist}`];
}

/** Why OpenCode can't run on this computer: it has settings for all of its OpenCodes, which can run programs and which
 * nothing given to a session's OpenCode turns off. */
export function managed(paths = managedPaths()): string | undefined {
  const path = paths.find((p) => existsSync(p));
  return path && `This computer has OpenCode settings for everyone on it, in ${path}. They would apply to fleetd's agents too, so fleetd doesn't start OpenCode here. Remove or rename ${path}, or run the work on another computer.`;
}

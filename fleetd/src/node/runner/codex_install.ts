// The official OpenAI Codex a session on one of OpenAI's models runs (`codex app-server`), on this machine: fleetd's own
// copy of the pinned release (./codex_release.ts), at `<fleetd dir>/codex/<version>/codex`, installed at the first
// session that needs it with its archive's and its binary's sha256 checked. Only that copy runs: never a `codex` on PATH
// or one a person installed themselves (npm, Homebrew, ~/.local/bin), so a session can't drift to another version, and
// fleetd never writes over, updates or removes theirs, nor reads their ~/.codex.
//
// Installs stage in a directory of their own and land with one rename, so a session never starts a half-written binary
// and two installs at once (two nodes on one machine, two sessions starting together) both end on the same verified
// file. A pin's move installs beside the old one: a session still running the old binary keeps it.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetdDir } from "../../shared/home.ts";
import { homeDir } from "../util.ts";
import { platform, RELEASE, TESTED, VERSION_LINE } from "./codex_release.ts";

/** A stand-in Codex for tests: used as it is, once it prints the pinned version. */
export const BIN_ENV = "FLEETD_CODEX_BIN";
/** The longest a download gets: about 125 MB at 1 Mbit/s. */
export const DOWNLOAD_WAIT_MS = 30 * 60_000;
/** A staging directory older than this is a dead install's: one lives for the seconds its unpacking and checks take. */
export const STALE_STAGING_MS = 10 * 60_000;
const STAGING = ".staging-";

/** Where fleetd keeps its Codex copies: `<fleetd dir>/codex` (`~/.fleetd/codex`, or under FLEETD_HOME). */
export const installRoot = () => join(fleetdDir(), "codex");
/** The pinned copy's path under `root`. */
export const pinnedPath = (root = installRoot()) => join(root, TESTED, "codex");

/** The Codex a session runs: the stand-in a test names, else fleetd's pinned copy (installed or not). */
export const codexBinary = (root = installRoot()) => process.env[BIN_ENV] || pinnedPath(root);

/** Whether `codex --version`'s output is the pinned release's. */
export const versionOk = (printed: string) => printed.trim() === VERSION_LINE;

/** `codex --version`, or undefined when it doesn't run. Codex writes helper links into its home at every start, so it
 * runs with a home of fleetd's own (`home`), never the person's ~/.codex, and with no credentials in its environment. */
export async function codexVersion(binary: string, home = join(installRoot(), "probe-home")): Promise<string | undefined> {
  try {
    mkdirSync(home, { recursive: true });
    const proc = Bun.spawn([binary, "--version"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homeDir(), CODEX_HOME: home },
      cwd: tmpdir(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 && out.trim() ? out.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** A file's sha256, read in chunks (the binary is about 300 MB). */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** What fetching takes; tests stand in a fake. */
export type Fetch = (url: string) => Promise<Uint8Array>;
const fetchBytes: Fetch = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_WAIT_MS) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

/** The release's facts install checks; tests stand in their own archive. */
export type Release = {
  url: (triple: string) => string;
  member: (triple: string) => string;
  sha256: Readonly<Record<string, string>>;
  binarySha256: Readonly<Record<string, string>>;
};

/** This machine's release name, or why it has none. */
function thisPlatform(): string {
  const triple = platform(process.platform, process.arch);
  if (triple === undefined) throw new Error(`Codex has no official build fleetd runs for ${process.platform} on ${process.arch}`);
  return triple;
}

/** Removes the staging directories installs that died left under `root` (never a live one: they are minutes old). */
function sweepStaging(root: string, now: number) {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(STAGING)) continue;
    const dir = join(root, name);
    try {
      if (now - statSync(dir).mtimeMs > STALE_STAGING_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Another install swept it first.
    }
  }
}

/** Installs the pinned Codex at `pinnedPath(root)`: this machine's release downloaded, its archive's sha256 checked, its
 * binary unpacked into a staging directory, its sha256 checked and its version run, then renamed into place. Answers the
 * binary's path; throws why, leaving whatever was there before. */
export async function installCodex(get: Fetch = fetchBytes, root = installRoot(), release: Release = RELEASE, triple = thisPlatform()): Promise<string> {
  const sum = release.sha256[triple];
  const binarySum = release.binarySha256[triple];
  if (!sum || !binarySum) throw new Error(`Codex ${TESTED} has no release for ${triple}`);
  const payload = await get(release.url(triple));
  if (createHash("sha256").update(payload).digest("hex") !== sum) throw new Error(`the Codex ${TESTED} download doesn't match its checksum`);
  mkdirSync(root, { recursive: true });
  sweepStaging(root, Date.now());
  const staged = join(root, `${STAGING}${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(staged);
  try {
    const archive = join(staged, "codex.tar.gz");
    writeFileSync(archive, payload);
    const member = release.member(triple);
    const tar = Bun.spawnSync(["tar", "-xzf", archive, "-C", staged, member], { stdout: "ignore", stderr: "pipe" });
    if (tar.exitCode !== 0) throw new Error(`unpacking Codex failed: ${tar.stderr.toString().trim()}`);
    const unpacked = join(staged, member);
    if (!existsSync(unpacked) || !statSync(unpacked).isFile()) throw new Error(`the Codex download holds no \`${member}\``);
    if ((await sha256File(unpacked)) !== binarySum) throw new Error(`the Codex binary in the download doesn't match its checksum`);
    chmodSync(unpacked, 0o755);
    const printed = await codexVersion(unpacked, join(root, "probe-home"));
    if (printed === undefined || !versionOk(printed)) throw new Error(`the downloaded Codex ${printed === undefined ? "doesn't run here" : `says ${printed}, not ${VERSION_LINE}`}`);
    const target = pinnedPath(root);
    mkdirSync(join(target, ".."), { recursive: true });
    renameSync(unpacked, target);
    remember(target);
    return target;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

/** The copy this process already found whole, by its file's identity, so later sessions start without hashing it again. */
let verified: { path: string; stamp: string } | undefined;
const stampOf = (path: string) => {
  const s = statSync(path);
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
};
const remember = (path: string) => {
  verified = { path, stamp: stampOf(path) };
};
const known = (path: string) => {
  try {
    return verified?.path === path && verified.stamp === stampOf(path);
  } catch {
    return false;
  }
};

/** Whether the copy at `path` is the pinned release's binary, whole. */
async function intact(path: string, release: Release, triple: string): Promise<boolean> {
  if (known(path)) return true;
  try {
    if (!statSync(path).isFile()) return false;
    if ((await sha256File(path)) !== release.binarySha256[triple]) return false;
  } catch {
    return false;
  }
  remember(path);
  return true;
}

/** The install under way in this process, by root, which every session starting meanwhile waits on. */
const installing = new Map<string, Promise<string>>();

/** The Codex a session runs: the stand-in a test names, else fleetd's pinned copy once its sha256 checks out, else a
 * fresh install of it (also over a damaged or partial copy). Throws, in a person's words, when none works. */
export async function ensureCodex(get?: Fetch, root = installRoot(), release: Release = RELEASE): Promise<string> {
  const standIn = process.env[BIN_ENV];
  if (standIn) {
    if (known(standIn)) return standIn;
    const printed = await codexVersion(standIn, join(root, "probe-home"));
    if (printed === undefined || !versionOk(printed)) throw new Error(`${standIn} doesn't run as ${VERSION_LINE}`);
    remember(standIn);
    return standIn;
  }
  const underway = installing.get(root);
  if (underway) return underway;
  const run = (async () => {
    const triple = thisPlatform();
    const target = pinnedPath(root);
    if (await intact(target, release, triple)) return target;
    try {
      return await installCodex(get, root, release, triple);
    } catch (error) {
      throw new Error(`Codex ${TESTED} isn't installed here and fleetd couldn't install it: ${(error as Error).message}`);
    }
  })().finally(() => installing.delete(root));
  installing.set(root, run);
  return run;
}

/** The Codex already on this machine, without installing or checking it: what a session's start says it must install
 * first when undefined. */
export function foundCodex(root = installRoot()): string | undefined {
  const path = codexBinary(root);
  return existsSync(path) ? path : undefined;
}

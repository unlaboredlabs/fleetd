// Fetch on the workspace machine. No published image carries the programs.
//
// Every download here is asked for again while its address fails (./download.ts), so a start waits for its program
// instead of failing at the first 503 or hanging on a silent address.
//
// A server's image may hold the downloads already, and gives them to each machine as its fifth disk: one tar, each
// download under its SHA-256. A download that is there is read from it, one that isn't is fetched as ever, and both
// go through the same checks after, so the disk needn't be trusted. It holds only what the makers publish for
// everyone: every machine of every workspace reads the same one.
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensure as ensureOpenCode } from "../node/runner/opencode.ts";
import { RELEASE as OPENCODE } from "../node/runner/opencode_release.ts";
import { RELEASE as CODEX } from "../node/runner/codex_release.ts";
import { RELEASE as grok } from "../node/runner/grok_spec.ts";
import { TESTED } from "../node/runner/claude_pins.ts";
import { TESTED as AGY } from "../node/runner/antigravity_spec.ts";
import { ensureCodex, type Fetch, untar } from "../node/runner/codex_install.ts";
import { CLAUDE_DOWNLOADS, CLAUDE_LINUX_X64 } from "../sandbox/providers/recipe.ts";
import { fileSha256 } from "../update/index.ts";
import { fetched } from "./download.ts";

const root = "/data/programs";

/** Called before mounting the program's version directory read-only in a new pair. */
export async function ensureProgram(name: "claude" | "codex" | "antigravity" | "opencode" | "grok"): Promise<void> {
  if (name === "codex") await ensureCodex(bytes, join(root, "codex"));
  else if (name === "opencode") await ensureOpenCode(join(root, name), undefined, bytes);
  else if (name === "antigravity") await ensureAntigravity(join(root, name));
  else if (name === "grok") await ensureGrok(join(root, name));
  else await ensureClaude(join(root, "claude"));
}

// Google's linux_amd64 release, pinned independently of the auto-updater's current manifest.
const agy = {
  version: "1.6.4",
  url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz",
  archive: "67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0",
  binary: "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9",
};
const claudeUrl = `${CLAUDE_DOWNLOADS}/${TESTED}/linux-x64/claude`;

/**
 * Every download a machine's programs are made of, as its installers ask for them. The machine looks for each in the
 * programs' disk by its sum, and whoever makes or checks a server's image reads this list: the tar holds each of
 * these, whole as its address serves it, under the name of its `sha256`.
 */
export const DOWNLOADS: readonly { url: string; sha256: string }[] = [
  { url: claudeUrl, sha256: CLAUDE_LINUX_X64[TESTED]! },
  { url: CODEX.url("x86_64-unknown-linux-musl"), sha256: CODEX.sha256["x86_64-unknown-linux-musl"]! },
  { url: CODEX.codeModeHost.url("x86_64-unknown-linux-musl"), sha256: CODEX.codeModeHost.sha256["x86_64-unknown-linux-musl"]! },
  { url: OPENCODE.url("linux-x86_64"), sha256: OPENCODE.sha256["linux-x86_64"]! },
  { url: grok.url("linux-x86_64"), sha256: grok.sha256["linux-x86_64"]! },
  { url: agy.url, sha256: agy.archive },
];
const sums = new Map(DOWNLOADS.map(({ url, sha256 }) => [url, sha256]));

/** The programs' disk: the machine's fifth (./vm/hypervisor.ts). */
const DISK = "/dev/vde";

/** Reads the download of this sum from the programs' disk into `path`, and says whether it was there. */
export async function kept(sum: string, path: string, disk = DISK): Promise<boolean> {
  if (!existsSync(disk)) return false;
  // Told to seek, tar jumps over the others on a disk too, and it stops at the one asked for.
  const tar = Bun.spawn(["tar", "-n", "--occurrence=1", "-xOf", disk, sum], { stdin: "ignore", stdout: Bun.file(path), stderr: "ignore" });
  if ((await tar.exited) === 0) return true;
  await rm(path, { force: true });
  return false;
}

/** What fetching takes here: the address's file into `path`. Tests stand in a fake. */
export type Into = (url: string, path: string) => Promise<void>;
const download: Into = async (url, path) => {
  const sum = sums.get(url);
  if (!(sum && (await kept(sum, path)))) await fetched(url, path);
};
/** The same for the installers that take a download whole (Codex, OpenCode). */
const bytes: Fetch = async (url) => {
  await mkdir(root, { recursive: true });
  const path = join(root, `.download-${crypto.randomUUID()}`);
  try {
    await download(url, path);
    return new Uint8Array(await Bun.file(path).arrayBuffer());
  } finally {
    await rm(path, { force: true });
  }
};
const installing = new Map<string, Promise<void>>();
let verified: string | undefined;

// Concurrent starts wait for the same install. A failed download can be retried on the next start.
export function ensureClaude(dir: string, get = download, sum = CLAUDE_LINUX_X64[TESTED]) {
  if (!sum) throw new Error(`No pinned checksum for Claude Code ${TESTED}`);
  return ensure(dir, "claude", TESTED, sum, async temp => {
    await get(claudeUrl, temp);
  });
}

export function ensureGrok(dir: string, get = download) {
  return ensure(dir, "grok", grok.version, grok.sha256["linux-x86_64"]!, async temp => {
    await get(grok.url("linux-x86_64"), temp);
  });
}

export function ensureAntigravity(dir: string, get = download, pin = agy) {
  if (pin.version !== AGY) throw new Error(`No pinned download for Antigravity ${AGY}`);
  return ensure(dir, "antigravity", AGY, pin.binary, async temp => {
    const archive = join(temp, "..", "agy.tar.gz");
    await get(pin.url, archive);
    if (await fileSha256(archive) !== pin.archive) throw new Error("Antigravity archive failed its checksum");
    await untar(["-xzf", archive, "-C", join(temp, ".."), "antigravity"], "Antigravity");
  });
}

function ensure(dir: string, name: string, version: string, sum: string, fetchBinary: (path: string) => Promise<void>) {
  const running = installing.get(dir);
  if (running) return running;
  const run = install(dir, name, version, sum, fetchBinary).finally(() => installing.delete(dir));
  installing.set(dir, run);
  return run;
}

async function install(dir: string, name: string, version: string, sum: string, fetchBinary: (path: string) => Promise<void>) {
  const folder = join(dir, version);
  const target = join(folder, name);
  await mkdir(folder, { recursive: true });

  // Like Codex, recheck after a restart or if the file changed. Only the machine can write here.
  const stamp = async () => {
    const file = await lstat(target, { bigint: true }).catch(e => {
      if (e.code !== "ENOENT") throw e;
    });
    if (file?.isFile() && (file.mode & 0o777n) === 0o755n) return `${sum}:${file.dev}:${file.ino}:${file.ctimeNs}:${file.size}`;
  };
  const existing = await stamp();
  if (existing && (verified === existing || await fileSha256(target) === sum)) {
    verified = existing;
    return;
  }

  // Stage outside the mount. Only a verified executable can appear in the version directory.
  const stage = join(dir, ".staging-" + crypto.randomUUID());
  await mkdir(stage);
  try {
    const temp = join(stage, name);
    await fetchBinary(temp);
    if (await fileSha256(temp) !== sum) throw new Error(`${name} ${version} download failed its checksum`);
    await chmod(temp, 0o755);
    await rename(temp, target);
    verified = await stamp();
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

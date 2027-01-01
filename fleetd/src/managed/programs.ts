// Fetch on the workspace machine. No published image carries the programs.
//
// Every download here is asked for again while its address fails (./download.ts), so a start waits for its program
// instead of failing at the first 503 or hanging on a silent address.
//
// A server's image may hold the downloads already, and gives them to each machine as its fifth disk: one tar, each
// download under its SHA-256. A download that is there is read from it, one that isn't is fetched as ever, and both
// go through the same checks after, so the disk needn't be trusted. One that is there and can't be read fails the
// start with the reason. It holds only what the makers publish for everyone: every machine of every workspace reads
// the same one.
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, truncate } from "node:fs/promises";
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
  version: "1.6.7",
  url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz",
  archive: "5b977614001ccb9463753b89073c78ad2a38cb1f28f411512f9f1764e8d7f597",
  binary: "aecc6f5f38c7b8176a3b8ce4e5bf43f400a07a23d81cd892cb24cfcf73ab2eb6",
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

/** Where the download of this sum lies in the programs' disk and how long it is: a tar's 512-byte headers, one by one. */
async function member(disk: string, sum: string): Promise<{ from: number; size: number } | undefined> {
  const file = await open(disk, "r");
  try {
    const head = Buffer.alloc(512);
    for (let at = 0; ; ) {
      if ((await file.read(head, 0, 512, at)).bytesRead < 512) return;
      const name = head.subarray(0, head.indexOf(0)).toString();
      const size = parseInt(head.subarray(124, 136).toString(), 8);
      if (!name || !Number.isSafeInteger(size)) return;
      if (name === sum) return { from: at + 512, size };
      at += 512 + Math.ceil(size / 512) * 512;
    }
  } finally {
    await file.close();
  }
}

/**
 * Reads the download of this sum from the programs' disk into `path`, and says whether it was there. One that is
 * there and can't be read fails with the reason: it isn't fetched instead. `dd` is GNU's, as the machine's image has
 * it: tests on a computer whose own is another make name GNU's.
 */
export async function kept(sum: string, path: string, disk = DISK, dd = "/usr/bin/dd"): Promise<boolean> {
  if (!existsSync(disk)) return false;
  const at = await member(disk, sum);
  if (!at) return false;
  // Read past the machine's own cache of the disk: measured on a server, 326 MB came in 3.30 s this way and in 6.65 s
  // through the cache, against 3.83 s downloaded. The machine wasn't short of memory, so why isn't known. Such a read
  // takes whole blocks only, so the tar's padding comes along and is cut off after.
  const whole = Math.ceil(at.size / 512) * 512;
  const read = Bun.spawn([dd, `if=${disk}`, `of=${path}`, "iflag=direct,skip_bytes,count_bytes", `skip=${at.from}`, `count=${whole}`, "bs=1M", "status=none"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [code, said] = await Promise.all([read.exited, new Response(read.stderr).text()]);
  if (code !== 0) {
    await rm(path, { force: true });
    throw new Error(`the programs' disk holds ${sum} and it can't be read: ${said.trim() || `dd ended with ${code}`}`);
  }
  await truncate(path, at.size);
  return true;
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

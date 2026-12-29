// Fetch on the workspace machine. No published image carries the programs.
import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensure as ensureOpenCode } from "../node/runner/opencode.ts";
import { RELEASE as grok } from "../node/runner/grok_spec.ts";
import { TESTED } from "../node/runner/claude_pins.ts";
import { TESTED as AGY } from "../node/runner/antigravity_spec.ts";
import { DOWNLOAD_WAIT_MS, ensureCodex, untar } from "../node/runner/codex_install.ts";
import { CLAUDE_DOWNLOADS, CLAUDE_LINUX_X64 } from "../sandbox/providers/recipe.ts";
import { fileSha256 } from "../update/index.ts";

const root = "/data/programs";

/** Called before mounting the program's version directory read-only in a new pair. */
export async function ensureProgram(name: "claude" | "codex" | "antigravity" | "opencode" | "grok"): Promise<void> {
  if (name === "codex") await ensureCodex(undefined, join(root, "codex"));
  else if (name === "opencode") await ensureOpenCode(join(root, name));
  else if (name === "antigravity") await ensureAntigravity(join(root, name));
  else if (name === "grok") await ensureGrok(join(root, name));
  else await ensureClaude(join(root, "claude"));
}

const download = (url: string) => fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_WAIT_MS) });
const installing = new Map<string, Promise<void>>();
let verified: string | undefined;

// Concurrent starts wait for the same install. A failed download can be retried on the next start.
export function ensureClaude(dir: string, get = download, sum = CLAUDE_LINUX_X64[TESTED]) {
  if (!sum) throw new Error(`No pinned checksum for Claude Code ${TESTED}`);
  return ensure(dir, "claude", TESTED, sum, async temp => {
    const response = await get(`${CLAUDE_DOWNLOADS}/${TESTED}/linux-x64/claude`);
    if (!response.ok) throw new Error(`Claude Code ${TESTED} download failed (HTTP ${response.status})`);
    await Bun.write(temp, response);
  });
}

export function ensureGrok(dir: string, get = download) {
  return ensure(dir, "grok", grok.version, grok.sha256["linux-x86_64"]!, async temp => {
    const response = await get(grok.url("linux-x86_64"));
    if (!response.ok) throw new Error(`Grok Build download failed (HTTP ${response.status})`);
    await Bun.write(temp, response);
  });
}

// Google's linux_amd64 release, pinned independently of the auto-updater's current manifest.
const agy = {
  version: "1.6.4",
  url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz",
  archive: "67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0",
  binary: "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9",
};

export function ensureAntigravity(dir: string, get = download, pin = agy) {
  if (pin.version !== AGY) throw new Error(`No pinned download for Antigravity ${AGY}`);
  return ensure(dir, "antigravity", AGY, pin.binary, async temp => {
    const response = await get(pin.url);
    if (!response.ok) throw new Error(`Antigravity ${AGY} download failed (HTTP ${response.status})`);
    const archive = join(temp, "..", "agy.tar.gz");
    await Bun.write(archive, response);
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

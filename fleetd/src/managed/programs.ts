// Fetch on the workspace machine. No published image carries the programs.
import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { TESTED } from "../node/runner/claude_pins.ts";
import { DOWNLOAD_WAIT_MS, ensureCodex } from "../node/runner/codex_install.ts";
import { CLAUDE_DOWNLOADS, CLAUDE_LINUX_X64 } from "../sandbox/providers/recipe.ts";
import { fileSha256 } from "../update/index.ts";

const root = "/data/programs";

/** Called before mounting the program's version directory read-only in a new pair. */
export async function ensureProgram(name: "claude" | "codex"): Promise<void> {
  if (name === "codex") await ensureCodex(undefined, join(root, "codex"));
  else await ensureClaude(join(root, "claude"));
}

const download = (url: string) => fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_WAIT_MS) });
const installing = new Map<string, Promise<void>>();
let verified: string | undefined;

// Concurrent starts wait for the same install. A failed download can be retried on the next start.
export function ensureClaude(dir: string, get = download, sum = CLAUDE_LINUX_X64[TESTED]) {
  const running = installing.get(dir);
  if (running) return running;
  const run = install(dir, get, sum).finally(() => installing.delete(dir));
  installing.set(dir, run);
  return run;
}

async function install(dir: string, get: typeof download, sum?: string) {
  if (!sum) throw new Error(`No pinned checksum for Claude Code ${TESTED}`);
  const folder = join(dir, TESTED);
  const target = join(folder, "claude");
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
  const temp = join(dir, ".staging-" + crypto.randomUUID());
  try {
    const response = await get(`${CLAUDE_DOWNLOADS}/${TESTED}/linux-x64/claude`);
    if (!response.ok) throw new Error(`Claude Code ${TESTED} download failed (HTTP ${response.status})`);
    await Bun.write(temp, response);
    if (await fileSha256(temp) !== sum) throw new Error(`Claude Code ${TESTED} download failed its checksum`);
    await chmod(temp, 0o755);
    await rename(temp, target);
    verified = await stamp();
  } finally {
    await rm(temp, { force: true });
  }
}

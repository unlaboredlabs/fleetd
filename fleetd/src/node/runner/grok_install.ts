import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fleetdDir } from "../../shared/home.ts";
import { fileSha256 } from "../../update/index.ts";
import { DOWNLOAD_WAIT_MS } from "./codex_install.ts";
import { RELEASE } from "./grok_spec.ts";

const root = () => join(fleetdDir(), "grok", RELEASE.version);
export const pinnedPath = () => join(root(), "grok");

async function install(): Promise<string> {
  const target = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch}`;
  const expected = RELEASE.sha256[target];
  if (!expected) throw new Error(`Grok Build has no supported release for ${target}.`);
  const binary = pinnedPath();
  if (await Bun.file(binary).exists() && await fileSha256(binary) === expected) return binary;
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const staged = join(root(), crypto.randomUUID());
  try {
    const response = await fetch(RELEASE.url(target), { signal: AbortSignal.timeout(DOWNLOAD_WAIT_MS) });
    if (!response.ok) throw new Error(`Grok Build download failed: HTTP ${response.status}`);
    await Bun.write(staged, response);
    if (await fileSha256(staged) !== expected) throw new Error("Grok Build download failed its checksum.");
    chmodSync(staged, 0o755);
    renameSync(staged, binary);
    return binary;
  } finally {
    rmSync(staged, { force: true });
  }
}

let installing: Promise<string> | undefined;
export const ensure = () => installing ??= install().finally(() => { installing = undefined; });

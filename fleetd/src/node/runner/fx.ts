// fx.sh as a session's agent: a profile whose model is one of OpenAI's runs `fx acp`, its own Agent Client Protocol
// server, in place of claude; the session's host speaks ACP to it (./host/acp.ts). It runs on a person's ChatGPT sign-in
// (kept in their own fx home, node/actions/model_signin.ts), on an OpenAI key (the bot's `OPENAI_API_KEY`, else the
// workspace's), or signed in as the machine's own fx is. A machine without fx gets fleetd's tested release, its checksum
// checked, at the first session that needs it. The launch itself, which a box shares, is ./fx_spec.ts.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeDir } from "../util.ts";
import { platform, RELEASE, TESTED } from "./fx_spec.ts";

export * from "./fx_spec.ts";

/** The oldest fx fleetd runs: ACP's system prompt, resume, and its retries' `modelResponseRecovery`. */
const OLDEST = TESTED.split(".").map(Number);

/** FLEETD_FX_BIN (a stand-in for tests), else `fx` from PATH, else `~/.local/bin/fx` (where fx's installer and
 * fleetd's put it). */
export function fxBinary(): string {
  if (process.env.FLEETD_FX_BIN) return process.env.FLEETD_FX_BIN;
  for (const dir of (process.env.PATH ?? "").split(":")) if (dir && existsSync(join(dir, "fx"))) return join(dir, "fx");
  return localBinary();
}
const localBinary = () => join(homeDir(), ".local/bin/fx");

/** `x.y.z` at or past OLDEST. */
export function versionOk(printed: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(printed);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (v[i] !== OLDEST[i]) return v[i]! > OLDEST[i]!;
  return true;
}

/** `fx --version`, or undefined when it doesn't run. */
export async function version(binary: string): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([binary, "--version"], { env: { ...process.env, FX_AUTO_UPGRADE: "0" }, cwd: tmpdir(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 30_000);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return code === 0 && out.trim() ? out.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** What fetching takes; tests stand in a fake. */
export type Fetch = (url: string) => Promise<Uint8Array>;
const fetchBytes: Fetch = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

/** Installs fleetd's tested fx at `~/.local/bin/fx`: its release for this machine, the sha256 fleetd pins checked, its
 * `fx` unpacked. Answers the binary's path. */
export async function install(get: Fetch = fetchBytes, target = localBinary()): Promise<string> {
  const name = platform(process.platform, process.arch);
  const sum = RELEASE.sha256[name];
  if (!sum) throw new Error(`fx has no release for ${name}`);
  const payload = await get(RELEASE.url(name));
  if (createHash("sha256").update(payload).digest("hex") !== sum) throw new Error("the fx download doesn't match its checksum");
  const dir = join(target, "..");
  mkdirSync(dir, { recursive: true });
  const staged = join(dir, `.fx-${process.pid}`);
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(staged);
  try {
    writeFileSync(join(staged, "fx.tar.gz"), payload);
    const tar = Bun.spawnSync(["tar", "-xzf", join(staged, "fx.tar.gz"), "-C", staged, "fx"], { stderr: "pipe" });
    if (tar.exitCode !== 0) throw new Error(`unpacking fx failed: ${tar.stderr.toString().trim()}`);
    const unpacked = join(staged, "fx");
    if (!existsSync(unpacked)) throw new Error("the fx download holds no `fx` binary");
    chmodSync(unpacked, 0o755);
    renameSync(unpacked, target);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return target;
}

/** The fx this node already found runs, so later sessions start without asking it again. */
let checked: string | undefined;

/** The fx a session runs: the one found, else a fresh install. Throws, in a person's words, when neither works. */
export async function ensure(get?: Fetch): Promise<string> {
  // A stand-in named since the last check wins over the one found then.
  if (checked !== undefined && existsSync(checked) && (process.env.FLEETD_FX_BIN ?? checked) === checked) return checked;
  for (const candidate of process.env.FLEETD_FX_BIN ? [fxBinary()] : new Set([fxBinary(), localBinary()])) {
    const printed = await version(candidate);
    if (printed !== undefined && versionOk(printed)) return (checked = candidate);
  }
  if (process.env.FLEETD_FX_BIN) throw new Error(`${process.env.FLEETD_FX_BIN} doesn't run as fx ${TESTED} or newer`);
  try {
    return (checked = await install(get));
  } catch (error) {
    throw new Error(`fx isn't installed here and fleetd couldn't install it: ${(error as Error).message}`);
  }
}

/** The fx already on this machine, without installing one. */
export function found(): string | undefined {
  if (checked !== undefined && existsSync(checked)) return checked;
  return [fxBinary(), localBinary()].find((candidate) => existsSync(candidate));
}

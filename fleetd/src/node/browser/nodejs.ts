// Node.js for agents' browsers (npm installs agent-browser and npx runs Playwright's installer), put in fleetd's own dir
// by the node when the machine has none new enough: nodejs.org's pinned release, checked against its digest, with no
// root and no package manager. Its node, npm and npx are linked into fleetd's bin, which is first on the PATH fleetd's
// node runs agents with (cli/setup/machine_plan.ts), so the person's own PATH is left alone.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fleetdDir } from "../../shared/home.ts";
import { NODE_VERSION } from "../agents_mac/tools.ts";

/** The oldest Node.js agent browsers install with (Playwright's installer runs on it): Ubuntu 24.04's is 18. */
export const NODE_FLOOR = 20;

/** nodejs.org's SHASUMS256.txt for the tarballs fleetd installs (`tar -xzf` needs no xz). */
const SHA256: Record<string, string> = {
  "linux-x64": "361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9",
  "linux-arm64": "95c264150aceb7f3437a29fd6984924f5f8d1511ea3cbd6c508b83f6c555dae2",
  "darwin-x64": "d5e336d588c45be0c37dbd52cc29895593009ca4997a77a1fd02815131ed0e52",
  "darwin-arm64": "aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a",
};

/** Where fleetd's own Node.js goes, and the bin dir its programs are linked from. */
export const nodeDirs = (fleetd = fleetdDir()) => ({ dir: join(fleetd, "tools", "node"), bin: join(fleetd, "bin") });

/** nodejs.org's tarball for `platform`-`arch`, or undefined where it has none fleetd installs. */
export function nodeTarball(platform: string, arch: string, version = NODE_VERSION): { url: string; sha256: string } | undefined {
  const key = `${platform}-${arch}`;
  const sha256 = SHA256[key];
  if (sha256 === undefined || version !== NODE_VERSION) return undefined;
  return { url: `https://nodejs.org/dist/v${version}/node-v${version}-${key}.tar.gz`, sha256 };
}

/** The major version `node --version` printed ("v24.1.0" → 24). */
export const nodeMajorOf = (printed: string) => {
  const m = /^v(\d+)\./.exec(printed.trim());
  return m ? Number(m[1]) : undefined;
};

/** The Node.js fleetd installed, when it is in place at the pinned version. */
export function ownNode(fleetd = fleetdDir()): string | undefined {
  const { dir, bin } = nodeDirs(fleetd);
  try {
    if (readFileSync(join(dir, "VERSION"), "utf8").trim() !== NODE_VERSION) return undefined;
  } catch {
    return undefined;
  }
  const node = join(bin, "node");
  return existsSync(node) ? node : undefined;
}

/** This process's environment with fleetd's own bin first on PATH: where npm and npx are run from. */
export function toolEnv(fleetd = fleetdDir()): Record<string, string | undefined> {
  return { ...process.env, PATH: [nodeDirs(fleetd).bin, process.env.PATH].filter(Boolean).join(":") };
}

/** Whether npm and npx run here on a Node.js new enough (Ubuntu's own nodejs package has neither). */
export function nodeReady(env = toolEnv()): boolean {
  const at = (bin: string) => Bun.which(bin, { PATH: env.PATH ?? "" });
  const node = at("node");
  if (!node || !at("npm") || !at("npx")) return false;
  try {
    const said = Bun.spawnSync([node, "--version"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return (nodeMajorOf(said.stdout.toString()) ?? 0) >= NODE_FLOOR;
  } catch {
    return false;
  }
}

/** Installs fleetd's own Node.js, unless one that will do is here. */
export async function ensureNode(): Promise<void> {
  if (!nodeReady()) await installNode();
}

/** Downloads, checks and unpacks the pinned Node.js into fleetd's dir, then links node, npm and npx into its bin.
 * Throws why it couldn't, in a few words. */
export async function installNode(
  fleetd = fleetdDir(),
  fetcher: typeof fetch = fetch,
  platform: string = process.platform,
  arch: string = process.arch,
): Promise<string> {
  const tarball = nodeTarball(platform, arch);
  if (tarball === undefined) throw new Error(`no Node.js build for ${platform}-${arch}`);
  let bytes: Uint8Array;
  try {
    const res = await fetcher(tarball.url);
    if (!res.ok) throw new Error(`nodejs.org answered ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    throw new Error(`couldn't download Node.js: ${(e as Error).message}`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== tarball.sha256) throw new Error("Node.js's download didn't match its checksum");
  const { dir, bin } = nodeDirs(fleetd);
  const next = `${dir}.new`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  const file = join(next, "node.tgz");
  writeFileSync(file, bytes);
  let said = "";
  let code = 1;
  try {
    const tar = Bun.spawn(["tar", "-xzf", file, "-C", next, "--strip-components=1"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    [said, code] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
  } catch (e) {
    said = (e as Error).message;
  }
  rmSync(file, { force: true });
  if (code !== 0) {
    rmSync(next, { recursive: true, force: true });
    throw new Error(`couldn't unpack Node.js: ${said.trim() || `tar exited ${code}`}`);
  }
  writeFileSync(join(next, "VERSION"), NODE_VERSION);
  rmSync(dir, { recursive: true, force: true });
  renameSync(next, dir);
  mkdirSync(bin, { recursive: true });
  for (const name of ["node", "npm", "npx"]) {
    const link = join(bin, name);
    rmSync(link, { force: true });
    symlinkSync(join(dir, "bin", name), link);
  }
  return join(bin, "node");
}

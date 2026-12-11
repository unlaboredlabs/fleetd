// Node.js for agents' browsers (Playwright's installer runs on it), put in fleetd's own dir by `fleetd init` when the
// machine has none new enough: nodejs.org's pinned release, checked against its digest, with no root and no package
// manager. Its node, npm and npx are linked into fleetd's bin, which is first on the PATH fleetd's node runs agents with
// (machine_plan.ts), so the person's own PATH is left alone.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fleetdDir } from "../../shared/home.ts";
import { NODE_VERSION } from "../../node/agents_mac/tools.ts";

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

const MB = 1024 * 1024;

/** A response's body, with how much of it came so far. */
async function downloaded(res: Response, progress: (text: string) => void): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array(await res.arrayBuffer());
  const total = Number(res.headers.get("content-length") ?? 0);
  const chunks: Uint8Array[] = [];
  let got = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    got += chunk.length;
    progress(total > 0 ? `${Math.floor(got / MB)} of ${Math.round(total / MB)} MB` : `${Math.floor(got / MB)} MB`);
  }
  const bytes = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return bytes;
}

/** Downloads, checks and unpacks the pinned Node.js into fleetd's dir, then links node, npm and npx into its bin.
 * `progress` hears how far the download is ("12 of 48 MB"). Throws why it couldn't, in a few words. */
export async function installNode(
  fleetd = fleetdDir(),
  fetcher: typeof fetch = fetch,
  platform: string = process.platform,
  arch: string = process.arch,
  progress: (text: string) => void = () => {},
): Promise<string> {
  const tarball = nodeTarball(platform, arch);
  if (tarball === undefined) throw new Error(`no Node.js build for ${platform}-${arch}`);
  let bytes: Uint8Array;
  try {
    const res = await fetcher(tarball.url);
    if (!res.ok) throw new Error(`nodejs.org answered ${res.status}`);
    bytes = await downloaded(res, progress);
  } catch (e) {
    throw new Error(`couldn't download it: ${(e as Error).message}`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== tarball.sha256) throw new Error("the download didn't match its checksum");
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
    throw new Error(`couldn't unpack it: ${said.trim() || `tar exited ${code}`}`);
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

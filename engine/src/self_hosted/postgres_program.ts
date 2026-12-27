// The Postgres that self-hosted fleetd brings along, and that the engine's tests run on (scripts/testdb.ts): 18.7, from
// zonky's embedded-postgres binaries on Maven Central, for linux x64 and arm64 and for macOS, whose two packages hold
// the same program for both kinds of Mac. A download is kept only if its sha256 is the one pinned in BUILDS and its
// `postgres --version` says 18.7; it is unpacked beside where it goes and moved there whole, so runs fetching at once
// on one machine each end with the same complete copy. A machine that has it needs no network.
//
// The Linux packages bundle old versions of the libraries Postgres links, so another package takes their place before
// self-hosted fleetd is released on this. Where a package comes from, its version and its checksums stand only here.
//
// It imports nothing of the engine, and importing it does nothing.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

export const POSTGRES_VERSION = "18.7.0";

/** Each platform's build: its artifact on Maven Central and the sha256 of that jar, checked against Maven's own. */
export const BUILDS: Record<string, { artifact: string; sha256: string }> = {
  "linux-x64": { artifact: "linux-amd64", sha256: "10a1954a80519c634b59a9c452c3a4c5ea24c409fa0a65ba28b76f36157edecc" },
  "linux-arm64": { artifact: "linux-arm64v8", sha256: "762b7e43792918748e1e19c027f3ea2b294e8574c58a110faeef0e239affac0f" },
  "darwin-x64": { artifact: "darwin-amd64", sha256: "b30057b89dcf6d9c45b22d1f9acddd1a0c8999193d00e7fad8058b6863c6620b" },
  "darwin-arm64": { artifact: "darwin-arm64v8", sha256: "42b3812af4fd991ba3b06378590069b082a5912c77ee35b54b25800fcfc52af1" },
};

/** What the programs run here are given of the environment: nothing else of it is theirs to read. */
const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) });

export type Build = { url: string; sha256: string; dir: string };

/** This platform's build and where it is kept; a platform with none fails here, in one line. */
export function build(platform = `${process.platform}-${process.arch}`): Build {
  const pinned = BUILDS[platform];
  if (!pinned) throw new Error(`there is no Postgres ${POSTGRES_VERSION} for this computer (${platform}), only for Linux and macOS on x64 and arm64`);
  const name = `embedded-postgres-binaries-${pinned.artifact}`;
  const cache = process.env.XDG_CACHE_HOME || (process.platform === "darwin" ? join(homedir(), "Library/Caches") : join(homedir(), ".cache"));
  return {
    url: `https://repo1.maven.org/maven2/io/zonky/test/postgres/${name}/${POSTGRES_VERSION}/${name}-${POSTGRES_VERSION}.jar`,
    sha256: pinned.sha256,
    dir: join(cache, "fleetd/postgres", `${POSTGRES_VERSION}-${platform}`),
  };
}

/** The one file of a zip (a jar) whose name matches, its bytes as they were before it was packed. */
function unzip(zip: Uint8Array, name: RegExp): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip");
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    const nameLength = view.getUint16(at + 28, true);
    const entry = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    if (name.test(entry)) {
      const method = view.getUint16(at + 10, true);
      const size = view.getUint32(at + 20, true);
      const local = view.getUint32(at + 42, true);
      const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const packed = zip.subarray(from, from + size);
      if (method === 0) return packed;
      if (method === 8) return inflateRawSync(packed);
      throw new Error(`${entry} is packed with method ${method}`);
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  throw new Error(`no ${name} in it`);
}

/**
 * The directory of the build's initdb and pg_ctl, fetched first if this machine doesn't have it yet. Nothing is
 * kept of a download that isn't the pinned one. What a fetch that was cut short left beside it is removed an hour on.
 */
export async function postgres(want: Build, log: (line: string) => void): Promise<string> {
  const bin = join(want.dir, "bin");
  if (existsSync(join(bin, "initdb")) && existsSync(join(bin, "pg_ctl"))) return bin;
  const parent = join(want.dir, "..");
  mkdirSync(parent, { recursive: true });
  for (const name of readdirSync(parent)) {
    const left = join(parent, name);
    if (name.startsWith(".fetch-") && Date.now() - (statSync(left, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 3_600_000) rmSync(left, { recursive: true, force: true });
  }
  log(`fetching Postgres ${POSTGRES_VERSION}, once for this machine: ${want.url}`);
  const staging = mkdtempSync(join(parent, ".fetch-"));
  try {
    let jar: Uint8Array;
    try {
      const response = await fetch(want.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      jar = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw new Error(`couldn't fetch Postgres ${POSTGRES_VERSION} from ${want.url}, which is needed once: ${(error as Error).message}`);
    }
    const sha256 = new Bun.CryptoHasher("sha256").update(jar).digest("hex");
    if (sha256 !== want.sha256) throw new Error(`what ${want.url} sent isn't the pinned build (sha256 ${sha256}, not ${want.sha256}): nothing of it was kept`);
    writeFileSync(join(staging, "postgres.txz"), unzip(jar, /^postgres-.*\.txz$/));
    mkdirSync(join(staging, "pg"));
    const unpacked = Bun.spawnSync(["tar", "-xJf", join(staging, "postgres.txz"), "-C", join(staging, "pg")], { env: env(), stdout: "ignore", stderr: "pipe" });
    if (unpacked.exitCode !== 0) throw new Error(`tar couldn't unpack Postgres ${POSTGRES_VERSION} (it needs xz: install xz-utils): ${unpacked.stderr.toString().trim()}`);
    let said: string;
    try {
      const version = Bun.spawnSync([join(staging, "pg/bin/postgres"), "--version"], { env: env(), stdout: "pipe", stderr: "pipe" });
      said = `${version.stdout.toString()}${version.stderr.toString()}`.trim() || `exit ${version.exitCode}`;
    } catch (error) {
      said = (error as Error).message;
    }
    if (!said.includes(`(PostgreSQL) ${POSTGRES_VERSION.replace(/\.0$/, "")}`)) throw new Error(`the Postgres ${POSTGRES_VERSION} fetched doesn't run here (it needs glibc 2.27 or newer on Linux, so not Alpine, and macOS 13 or newer on a Mac): ${said}`);
    try {
      renameSync(join(staging, "pg"), want.dir);
    } catch (error) {
      // Another run on this machine put its copy there first: the same build, so that one is used.
      if (!existsSync(join(bin, "pg_ctl"))) throw error;
    }
    log(`verified (sha256 ${sha256}) and kept in ${want.dir}`);
    return bin;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

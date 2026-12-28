// The Postgres that self-hosted fleetd brings along, and that the engine's tests run on (scripts/testdb.ts): 18.7, built
// from its source for Linux and macOS on x64 and arm64 (scripts/build-postgres.sh) and published as a release of its
// own (.github/workflows/postgres.yml). A download is kept only if its sha256 is the one pinned in BUILDS and its
// `postgres --version` says 18.7; it is unpacked beside where it goes and moved there whole, so runs fetching at once
// on one machine each end with the same complete copy. A machine that has it needs no network.
//
// It has no ICU: text sorts by Postgres's own rules or the system's, and no collation of ICU's may be asked for.
//
// It imports nothing of the engine, and importing it does nothing.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Postgres's version and, after the dash, which build of it: a release is never changed, so a new build has the next number. */
export const POSTGRES_VERSION = "18.7-1";

/** Each platform's build: the sha256 of its file, as the release's notes give it. */
export const BUILDS: Record<string, string> = {
  "linux-x64": "057bfee35dd30726a3244fd10e3575162eafb9e58ecb3bdf077643cac2a5cb15",
  "linux-arm64": "f34e39845a8bb0f197ce04f9a2929f0d710f13324ea43706ee93f921ba3bdf38",
  "darwin-x64": "801098f9d52c61ecdb8be2d6aa0d541353c4a32d38a9fffb1f83f90ee01aa02e",
  "darwin-arm64": "792890e12bbf9e77ceebeb23e2c196390cb61e16c8fa46fdeffcffecbdad79f6",
};

const RELEASED = POSTGRES_VERSION.split("-")[0]!;

/** What the programs run here are given of the environment: nothing else of it is theirs to read. */
const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) });

export type Build = { url: string; sha256: string; dir: string };

/** This platform's build and where it is kept; a platform with none fails here, in one line. */
export function build(platform = `${process.platform}-${process.arch}`): Build {
  const sha256 = BUILDS[platform];
  if (!sha256) throw new Error(`there is no Postgres ${POSTGRES_VERSION} for this computer (${platform}), only for Linux and macOS on x64 and arm64`);
  const cache = process.env.XDG_CACHE_HOME || (process.platform === "darwin" ? join(homedir(), "Library/Caches") : join(homedir(), ".cache"));
  return {
    url: `https://github.com/unlaboredlabs/fleetd/releases/download/postgres-${POSTGRES_VERSION}/postgres-${RELEASED}-${platform}.tar.gz`,
    sha256,
    dir: join(cache, "fleetd/postgres", `${POSTGRES_VERSION}-${platform}`),
  };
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
    let file: Uint8Array<ArrayBuffer>;
    try {
      const response = await fetch(want.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      file = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw new Error(`couldn't fetch Postgres ${POSTGRES_VERSION} from ${want.url}, which is needed once: ${(error as Error).message}`);
    }
    const sha256 = new Bun.CryptoHasher("sha256").update(file).digest("hex");
    if (sha256 !== want.sha256) throw new Error(`what ${want.url} sent isn't the pinned build (sha256 ${sha256}, not ${want.sha256}): nothing of it was kept`);
    mkdirSync(join(staging, "pg"));
    const unpacked = Bun.spawnSync(["tar", "-xf", "-", "-C", join(staging, "pg")], { env: env(), stdin: Bun.gunzipSync(file), stdout: "ignore", stderr: "pipe" });
    if (unpacked.exitCode !== 0) throw new Error(`tar couldn't unpack Postgres ${POSTGRES_VERSION}: ${unpacked.stderr.toString().trim()}`);
    let said: string;
    try {
      const version = Bun.spawnSync([join(staging, "pg/bin/postgres"), "--version"], { env: env(), stdout: "pipe", stderr: "pipe" });
      said = `${version.stdout.toString()}${version.stderr.toString()}`.trim() || `exit ${version.exitCode}`;
    } catch (error) {
      said = (error as Error).message;
    }
    if (!said.includes(`(PostgreSQL) ${RELEASED}`)) throw new Error(`the Postgres ${POSTGRES_VERSION} fetched doesn't run here (it needs glibc 2.27 or newer on Linux, so not Alpine, and macOS 13 or newer on a Mac): ${said}`);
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

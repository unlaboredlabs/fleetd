// `bun engine/scripts/testdb.ts -- <command...>`: runs the command against a throwaway Postgres of this checkout's own, the one the
// tests need (engine/README.md). When TEST_DATABASE_URL is already set
// (CI), the command uses that database.
//
// The server is Postgres 18.7, the same build on every machine whatever it has installed: zonky's embedded-postgres
// binaries for this platform (linux x64 and arm64, macOS x64 and arm64), fetched once per machine from Maven Central
// into the user's cache (`$XDG_CACHE_HOME`, else `~/.cache`, or `~/Library/Caches` on macOS, then
// `fleetd/postgres/`), outside any checkout. What is fetched is kept only if its sha256 is the one pinned in
// BUILDS and its `postgres --version` says 18.7; it is unpacked beside where it goes and moved there whole, so runs
// fetching at once on one machine each end with the same complete copy. On a platform with no build it says so.
//
// The server's data is in `.testdb/` (ignored) of the checkout this script is in, nowhere else: it listens on
// 127.0.0.1 only, on a port the system hands out (tried again on a collision), with no unix socket, and asks for a
// password (scram) made at each start, which only this process and the command's environment hold. initdb reads it
// from a file in `.testdb/` that is removed once it has. With `pgbouncer` on PATH (or at /usr/sbin, where CI's is)
// TEST_PGBOUNCER names it, as in CI, and the tests put their own poolers in front; without, it says so and goes on.
// The command's TMPDIR is `.testdb/tmp`, so what the tests keep on disk goes with the rest.
//
// When the command ends, on SIGINT or SIGTERM too, the server is stopped and `.testdb/` removed. `.testdb/owner` holds
// this process's pid: a run finding one whose process is gone stops what it left running and starts afresh; one
// whose process still runs is another run of this checkout, and it is refused. If this process is killed outright, a
// watcher it started stops the server it left, and the next run removes the files. Only the server this script
// started is ever stopped, by the pid in its own data directory.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { testEnv } from "../test/env.ts";

const root = join(import.meta.dir, "..");
const dir = join(root, ".testdb");
const data = join(dir, "data");
const owner = join(dir, "owner");

const say = (line: string) => console.error(`testdb: ${line}`);

function fail(line: string): never {
  say(line);
  process.exit(1);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid of the server running on `data`: the first line of its postmaster.pid, when that process still runs on it. */
function server(): number | undefined {
  const file = join(data, "postmaster.pid");
  if (!existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, "utf8").split("\n")[0]);
  if (!pid || !alive(pid)) return undefined;
  const args = Bun.spawnSync(["ps", "-o", "args=", "-p", String(pid)], { env: testEnv() }).stdout.toString();
  return args.includes(data) ? pid : undefined;
}

export const POSTGRES_VERSION = "18.7.0";

/** Each platform's build: its artifact on Maven Central and the sha256 of that jar, checked against Maven's own. */
export const BUILDS: Record<string, { artifact: string; sha256: string }> = {
  "linux-x64": { artifact: "linux-amd64", sha256: "10a1954a80519c634b59a9c452c3a4c5ea24c409fa0a65ba28b76f36157edecc" },
  "linux-arm64": { artifact: "linux-arm64v8", sha256: "762b7e43792918748e1e19c027f3ea2b294e8574c58a110faeef0e239affac0f" },
  "darwin-x64": { artifact: "darwin-amd64", sha256: "b30057b89dcf6d9c45b22d1f9acddd1a0c8999193d00e7fad8058b6863c6620b" },
  "darwin-arm64": { artifact: "darwin-arm64v8", sha256: "42b3812af4fd991ba3b06378590069b082a5912c77ee35b54b25800fcfc52af1" },
};

export type Build = { url: string; sha256: string; dir: string };

/** This platform's build and where it is kept; a platform with none fails here, in one line. */
export function build(platform = `${process.platform}-${process.arch}`): Build {
  const pinned = BUILDS[platform];
  if (!pinned) throw new Error(`no Postgres ${POSTGRES_VERSION} build for ${platform} (there is one for linux x64 and arm64 and macOS): set TEST_DATABASE_URL to a Postgres 18 of your own`);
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
export async function postgres(want: Build, log: (line: string) => void = say): Promise<string> {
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
      throw new Error(`couldn't fetch Postgres ${POSTGRES_VERSION} from ${want.url}: ${(error as Error).message}`);
    }
    const sha256 = new Bun.CryptoHasher("sha256").update(jar).digest("hex");
    if (sha256 !== want.sha256) throw new Error(`what ${want.url} sent isn't the build pinned in scripts/testdb.ts (sha256 ${sha256}, not ${want.sha256}): nothing of it was kept`);
    writeFileSync(join(staging, "postgres.txz"), unzip(jar, /^postgres-.*\.txz$/));
    mkdirSync(join(staging, "pg"));
    const unpacked = Bun.spawnSync(["tar", "-xJf", join(staging, "postgres.txz"), "-C", join(staging, "pg")], { env: testEnv(), stdout: "ignore", stderr: "pipe" });
    if (unpacked.exitCode !== 0) throw new Error(`tar couldn't unpack Postgres ${POSTGRES_VERSION} (it needs xz): ${unpacked.stderr.toString().trim()}`);
    const version = Bun.spawnSync([join(staging, "pg/bin/postgres"), "--version"], { env: testEnv(), stdout: "pipe", stderr: "pipe" });
    const said = `${version.stdout.toString()}${version.stderr.toString()}`.trim();
    if (!said.includes(`(PostgreSQL) ${POSTGRES_VERSION.replace(/\.0$/, "")}`)) throw new Error(`the Postgres ${POSTGRES_VERSION} fetched doesn't run here: ${said || `exit ${version.exitCode}`}`);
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

const pgbouncer = (): string | undefined => process.env.TEST_PGBOUNCER || Bun.which("pgbouncer") || (existsSync("/usr/sbin/pgbouncer") ? "/usr/sbin/pgbouncer" : undefined);

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

/** Takes `.testdb/` for this run, clearing what a run that ended left there; refuses while another run holds it. */
function claim(): void {
  if (existsSync(dir)) {
    const pid = existsSync(owner) ? Number(readFileSync(owner, "utf8").trim()) : 0;
    if (pid && pid !== process.pid && alive(pid)) fail(`${dir} belongs to a run still going (pid ${pid}); wait for it, or end that run`);
    const left = server();
    if (left) {
      process.kill(left, "SIGQUIT");
      for (let i = 0; i < 200 && alive(left); i++) Bun.sleepSync(25);
      if (alive(left)) fail(`the server a run that ended left on ${data} (pid ${left}) didn't stop`);
    }
    rmSync(dir, { recursive: true, force: true });
    say(`removed what a run that ended left in .testdb/${pid ? ` (pid ${pid})` : ""}`);
  }
  mkdirSync(join(dir, "tmp"), { recursive: true });
  writeFileSync(owner, `${process.pid}\n`);
}

/** Stops the server when this process is gone, if it is still the one on `data`. It never removes a file. */
function watch(pid: number): void {
  const script = [
    'parent=$1; server=$2; data=$3',
    'while kill -0 "$parent" 2>/dev/null; do sleep 1; done',
    'case "$(ps -o args= -p "$server" 2>/dev/null)" in *"$data"*) kill -QUIT "$server";; esac',
  ].join("\n");
  // Detached into its own process group so a process-group SIGKILL (e.g. killing a background job) still stops Postgres.
  Bun.spawn(["sh", "-c", script, "watch", String(process.pid), String(pid), data], {
    env: testEnv(),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  }).unref();
}

/** The locale CI's Postgres runs in (the postgres:18 image's LANG). */
const LOCALE = "en_US.UTF-8";

function startServer(bin: string, password: string): { port: number; pid: number; version: string } {
  const tool = (name: string) => join(bin, name);
  const pwfile = join(dir, "pwfile");
  writeFileSync(pwfile, `${password}\n`, { mode: 0o600 });
  // CI's Postgres (the postgres:18 image) sorts text as glibc's en_US does, which skips punctuation: a query that
  // compares text by range (`kind >= 'signin.'`) differs there from C's byte order, so the tests sort the same way.
  const init = Bun.spawnSync([tool("initdb"), "-D", data, "-U", "postgres", "--auth=scram-sha-256", `--pwfile=${pwfile}`, "--no-sync", "-E", "UTF8", `--locale=${LOCALE}`], { env: testEnv(), stdout: "ignore", stderr: "pipe" });
  rmSync(pwfile, { force: true });
  if (init.exitCode !== 0) {
    const said = init.stderr.toString().trim();
    if (/locale/i.test(said)) fail(`initdb failed: this machine has no ${LOCALE} locale, CI's Postgres's. Add it (Debian/Ubuntu: sudo locale-gen ${LOCALE}), then run the tests again.\n${said}`);
    fail(`initdb failed:\n${said}`);
  }
  const version = readFileSync(join(data, "PG_VERSION"), "utf8").trim();
  // Durability is of no use to a database thrown away at the end, and costs every test's writes. Without a pooler in
  // front (CI's PgBouncer keeps 2 a database), each instance's pools reach Postgres itself, about 10 connections, and
  // four test files run at once: Postgres's 100 ran out ("remaining connection slots are reserved").
  const options = "-c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=300";
  const log = join(dir, "postgres.log");
  for (let attempt = 1; ; attempt++) {
    const port = freePort();
    const started = Bun.spawnSync([tool("pg_ctl"), "start", "-w", "-t", "60", "-D", data, "-l", log, "-o", `${options} -p ${port}`], { env: testEnv(), stdout: "ignore", stderr: "pipe" });
    const pid = server();
    if (started.exitCode === 0 && pid) return { port, pid, version };
    const said = existsSync(log) ? readFileSync(log, "utf8") : "";
    if (attempt < 5 && /already in use/.test(said)) continue;
    fail(`postgres didn't start:\n${said.trim().split("\n").slice(-10).join("\n") || started.stderr.toString().trim()}`);
  }
}

function stopServer(pid: number): void {
  // SIGINT is Postgres's fast shutdown: it ends the sessions still open rather than waiting for them.
  if (alive(pid)) process.kill(pid, "SIGINT");
  for (let i = 0; i < 400 && alive(pid); i++) Bun.sleepSync(25);
  if (alive(pid)) process.kill(pid, "SIGQUIT");
  for (let i = 0; i < 200 && alive(pid); i++) Bun.sleepSync(25);
}

export type Testdb = {
  /** What a command run on it needs: TEST_DATABASE_URL, TMPDIR in `.testdb/`, and TEST_PGBOUNCER when there is one. */
  env: Record<string, string>;
  /** Stops the server and removes `.testdb/`; once is enough, a second call does nothing. */
  stop(): void;
};

/**
 * This checkout's server, up: the build fetched if this machine has none yet, `.testdb/` taken, the server started
 * on it and watched. This script runs its command on it; a plain `bun test` starts it in its preload.
 */
export async function up(): Promise<Testdb> {
  let bin: string;
  try {
    bin = await postgres(build());
  } catch (error) {
    fail((error as Error).message);
  }
  claim();
  const password = randomBytes(24).toString("hex");
  let pid = 0;
  const stop = () => {
    if (pid) stopServer(pid);
    pid = 0;
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const started = startServer(bin, password);
    pid = started.pid;
    watch(pid);
    const bouncer = pgbouncer();
    say(`postgres ${started.version} on 127.0.0.1:${started.port}${bouncer ? `, pgbouncer ${bouncer}` : ""}`);
    if (!bouncer) say("no pgbouncer on PATH: the tests run without a pooler (CI runs them through one)");
    const env: Record<string, string> = { TEST_DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:${started.port}/postgres`, TMPDIR: join(dir, "tmp") };
    if (bouncer) env.TEST_PGBOUNCER = bouncer;
    return { env, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const command = args[0] === "--" ? args.slice(1) : args;
  if (command.length === 0) fail("usage: bun scripts/testdb.ts -- <command...>");

  if (process.env.TEST_DATABASE_URL) {
    const child = Bun.spawn(command, { env: testEnv("runner"), stdio: ["inherit", "inherit", "inherit"] });
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
    process.exit(await child.exited);
  }

  let db: Testdb | undefined;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let signalled: NodeJS.Signals | undefined;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      signalled ??= signal;
      if (child) child.kill(signal);
      else {
        db?.stop();
        process.exit(signal === "SIGINT" ? 130 : 143);
      }
    });
  }

  db = await up();
  let code = 1;
  try {
    child = Bun.spawn(command, { env: { ...testEnv("runner"), ...db.env }, stdio: ["inherit", "inherit", "inherit"] });
    if (signalled) child.kill(signalled);
    code = await child.exited;
  } finally {
    db.stop();
  }
  process.exit(signalled ? (signalled === "SIGINT" ? 130 : 143) : code);
}

// Self-hosted fleetd's own database: a Postgres on a folder of this computer, made at the first start and started and
// stopped with the engine. In the folder:
//
//   data/      the database (`data.new/` while it is being made)
//   password   its owner's password, made at random, readable by this user only; written nowhere else
//   pg.log     what Postgres said since its last start, and `pg.log.old` in the run before
//   postgres/  the program (./postgres_program.ts)
//   lock       held while a fleetd runs on the folder; the system lets go of it when that process ends, however it ends
//
// Postgres listens on 127.0.0.1 only, on a port the system hands out at each start. It outlives an engine that is
// killed: the next start stops it and starts it anew.
//
// Every error thrown here is written for the person who runs fleetd: what is wrong and what to do.
import { Database as Sqlite } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Build, build, POSTGRES_VERSION, postgres } from "./postgres_program.ts";

const MAJOR = POSTGRES_VERSION.split(".")[0]!;

/** A small Postgres for one computer. `synchronous_commit=on`: what was confirmed is on the disk, whatever is killed. */
const SETTINGS =
  "-c listen_addresses=127.0.0.1 -c unix_socket_directories= -c shared_buffers=32MB -c max_connections=30 -c synchronous_commit=on " +
  "-c wal_level=minimal -c max_wal_senders=0 -c autovacuum_max_workers=1 -c io_method=sync -c max_wal_size=64MB -c min_wal_size=32MB -c jit=off";

/** Postgres takes disk for its log in files of 16 MB: with less than one free, a write may be refused. */
const FULL_BELOW = 16 * 1024 * 1024;

export type Database = {
  /** The owner's address, its password in it: never for a log, an error or an argument. */
  readonly url: string;
  /** What keeps the database from working and what to do, or undefined when nothing does. Cheap enough for every health check. */
  trouble(): string | undefined;
  /** Stops Postgres and lets go of the folder. Safe to call twice. */
  stop(): Promise<void>;
};

const full = (dir: string) => {
  const { bavail, bsize } = statfsSync(dir);
  return bavail * bsize < FULL_BELOW;
};

const NO_SPACE = "No space left on device";

/** What went wrong, in Postgres's words or the system's, as the person should read it. */
function plain(error: unknown, dir: string): Error {
  const { message, code } = error as { message: string; code?: string };
  if (/no space left on device|disk quota exceeded|ENOSPC|EDQUOT/i.test(message)) return new Error(`The disk that holds ${dir} is full. Free some space on it, then start fleetd again: what it saved is kept.`);
  if (code === "EACCES" || code === "EPERM") return new Error(`fleetd may not use its folder ${dir} (${message}). Start it as the user the folder belongs to, or give that user the folder: chown -R <user> ${dir}`);
  return error as Error;
}

/** Runs one of Postgres's programs, or throws with what it said. Only PATH of the environment goes along: PG* variables would change what it does. */
async function run(program: string, args: string[], dir: string): Promise<void> {
  const child = Bun.spawn([program, ...args], { cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const said = await new Response(child.stderr).text();
  // On a full disk Postgres often can't write down why it failed.
  if ((await child.exited) !== 0) throw new Error(full(dir) ? NO_SPACE : said.trim());
}

/** Whether the folder holds a database. One that isn't this Postgres's is refused, and nothing in it is touched. */
function made(data: string): boolean {
  if (!existsSync(data)) return false;
  const file = join(data, "PG_VERSION");
  if (!existsSync(file)) {
    accessSync(data, constants.R_OK | constants.X_OK);
    throw new Error(`${data} is there but holds no database, so fleetd leaves it alone. Move it away, or start fleetd on another folder.`);
  }
  const version = readFileSync(file, "utf8").trim();
  if (version === MAJOR) return true;
  throw new Error(`The database in ${data} was made by Postgres ${version}, and this fleetd runs Postgres ${MAJOR}. Nothing in it was changed. Start the version of fleetd that last ran on it.`);
}

/** Makes the database beside where it goes and moves it there whole, so one cut short is simply made again. */
async function make(bin: string, dir: string, data: string, password: string): Promise<void> {
  const fresh = join(dir, "data.new");
  rmSync(fresh, { recursive: true, force: true });
  rmSync(password, { force: true });
  writeFileSync(password, `${randomBytes(24).toString("hex")}\n`, { mode: 0o600, flush: true });
  await run(join(bin, "initdb"), ["-D", fresh, "-U", "owner", "--auth=scram-sha-256", `--pwfile=${password}`, "-E", "UTF8", "--locale=C", "--locale-provider=builtin", "--builtin-locale=C.UTF-8"], dir);
  renameSync(fresh, data);
  const folder = openSync(dir, "r");
  fsyncSync(folder);
  closeSync(folder);
}

/**
 * Whether the process `pid`, or without one any process, is on `data`: it has it in its command line, as a Postgres
 * started here and the pg_ctl starting it do, or on Linux is a Postgres that works in it, as one started by hand does.
 */
function names(data: string, pid?: number): boolean {
  if (process.platform !== "linux") return Bun.spawnSync(["ps", "-ww", "-o", "args=", ...(pid ? ["-p", String(pid)] : ["-A"])]).stdout.toString().includes(` -D ${data} `);
  return (pid ? [String(pid)] : readdirSync("/proc").filter((name) => /^\d+$/.test(name))).some((one) => {
    try {
      const args = readFileSync(`/proc/${one}/cmdline`, "utf8").split("\0");
      return args.includes(data) || (args[0]!.includes("postgres") && readlinkSync(`/proc/${one}/cwd`) === data);
    } catch {
      return false; // It has ended.
    }
  });
}

/** The process of the Postgres that runs on `data`, by its lock file: its number may be another program's by now, so that process has to be on it too. */
function running(data: string): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(join(data, "postmaster.pid"), "utf8"), 10);
    return pid && names(data, pid) ? pid : undefined;
  } catch {
    return undefined; // No such file.
  }
}

const stopServer = (bin: string, dir: string, data: string) => run(join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"], dir);

/** Ends what a killed fleetd left: its Postgres if it still runs, else the claim of its lock file. */
async function clearLeft(bin: string, dir: string, data: string): Promise<void> {
  if (running(data)) return await stopServer(bin, dir, data);
  // Should another program have the dead one's number by now, Postgres would refuse to start while that one runs. It
  // passes over a lock that names the process starting it, and still checks the rest of the file: that no process of the
  // old one is left on the database.
  const file = join(data, "postmaster.pid");
  if (!existsSync(file)) return;
  const left = readFileSync(file, "utf8");
  if (left) {
    // One that begins with a minus is of a Postgres somebody runs by hand without a server: Postgres checks that itself.
    if (!/^\d/.test(left)) return;
    // Put in place whole: the old one stays until then.
    writeFileSync(`${file}.new`, left.replace(/^\d+/, String(process.pid)), { mode: 0o600, flush: true });
    return renameSync(`${file}.new`, file);
  }
  // Postgres writes its number here before it does anything else, so an empty file is of a start that was cut short.
  if (names(data)) throw new Error(`A Postgres is just starting on ${data}. Start fleetd again in a moment; if this stays, stop that Postgres first.`);
  rmSync(file);
}

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

/** Starts Postgres on `data` and answers its port. */
async function startServer(bin: string, dir: string, data: string): Promise<number> {
  const log = join(dir, "pg.log");
  if (existsSync(log)) renameSync(log, `${log}.old`);
  for (let attempt = 1; ; attempt++) {
    const port = freePort();
    rmSync(log, { force: true });
    try {
      await run(join(bin, "pg_ctl"), ["-D", data, "-w", "-t", "300", "-l", log, "-o", `-p ${port} ${SETTINGS}`, "start"], dir);
      return port;
    } catch (error) {
      const said = existsSync(log) ? readFileSync(log, "utf8").trim() : "";
      // The port was taken in between, or a killed Postgres's last processes are still ending.
      if (attempt < 50 && /Address already in use|shared memory block .* is still in use/.test(said)) {
        await Bun.sleep(200);
        continue;
      }
      const { message } = error as Error;
      throw new Error(message === NO_SPACE ? message : `fleetd's database didn't start. Postgres said:\n${said.split("\n").slice(-10).join("\n") || message}`);
    }
  }
}

/** The locks this process holds. Kept here because one that nothing refers to is garbage, and let go when that is collected. */
const held = new Set<Sqlite>();

/** One fleetd per folder. */
function hold(dir: string): Sqlite {
  const lock = new Sqlite(join(dir, "lock"));
  try {
    // Without a journal file nothing is written, so a full disk doesn't stand in the lock's way.
    lock.run("PRAGMA journal_mode = MEMORY");
    lock.run("BEGIN EXCLUSIVE");
    held.add(lock);
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    throw new Error(`fleetd already runs on ${dir}. Stop that one first, or start this one on another folder.`);
  }
}

function letGo(lock: Sqlite): void {
  held.delete(lock);
  lock.close();
}

/**
 * The database in `folder`, running: made first if there is none, its program fetched first if it isn't there yet.
 * `log` hears what takes long.
 */
export async function startDatabase(folder: string, log: (line: string) => void = console.error, program?: Build): Promise<Database> {
  if (process.getuid?.() === 0) {
    throw new Error(
      `fleetd's database can't run as root, by Postgres's own rule. Start fleetd as an ordinary user that owns ${folder}. On a server: useradd -m fleetd, then chown -R fleetd ${folder}, then start fleetd as that user (sudo -u fleetd ...). In a container: name a user the image has (USER) and keep the folder outside /root.`,
    );
  }
  const want = program ?? build();
  let lock: Sqlite | undefined;
  let dir = folder;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    dir = realpathSync(folder);
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    const mine = (lock = hold(dir));
    const data = join(dir, "data");
    const password = join(dir, "password");
    const there = made(data);
    if (there && !existsSync(password)) throw new Error(`${password} is missing, and the database in ${dir} doesn't open without it. Put the file back from a backup of the folder.`);
    const bin = await postgres(program ?? { ...want, dir: join(dir, "postgres", POSTGRES_VERSION) }, log);
    if (there) await clearLeft(bin, dir, data);
    else await make(bin, dir, data, password);
    // Read before Postgres runs: should that fail, nothing is left running.
    const secret = readFileSync(password, "utf8").trim();
    const port = await startServer(bin, dir, data);
    let stopping: Promise<void> | undefined;
    return {
      url: `postgres://owner:${secret}@127.0.0.1:${port}/postgres`,
      trouble() {
        const down = !running(data);
        if (full(dir)) return `The disk that holds ${dir} is full or almost full. Free some space on it: until then saving may fail. ${down ? "The database has stopped: start fleetd again once there is space." : "What is there can still be read."}`;
        if (down) return `fleetd's database has stopped. Start fleetd again; if it stops again, ${join(dir, "pg.log")} says why.`;
      },
      stop: () =>
        (stopping ??= (async () => {
          try {
            if (running(data)) await stopServer(bin, dir, data);
          } finally {
            letGo(mine);
          }
        })()),
    };
  } catch (error) {
    if (lock) letGo(lock);
    throw plain(error, dir);
  }
}

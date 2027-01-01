// `fleetd managed-commands --disk <name> --work <folder> [--existing]`: a `Place` on an agent's own computer, in a process of its own.
// The service calls it after every start, wake and cut of the computer, always the same way, and gets one line:
//
//   0  {"port": n, "key": "…"}  It runs, and is on this port of the loopback. What dials it sends the key and a line
//                               end, and then the link's bytes go both ways. A newer link takes the older one's place.
//   3  {"lost": "…"}            This disk can't be used under its name again: the service goes on with another.
//   1  {"error": "…"}           It didn't come up, or not yet: the same call may be made again.
//   2                           Called wrongly.
//
// One process runs on a computer, for one disk, and until the computer ends. The call that finds it for its disk
// changes nothing; one for another disk stops it first. So does one of a release whose messages are another protocol's,
// once the commands under it have ended: the process after it tells how they did. It is in a cgroup of its own, out of its
// caller's, so it lives past the call, and whether it runs is that cgroup's to say: no pid is kept that could be
// another's by now.
//
// Before the first call for a disk the work folder is made as the agent's record begins it, a commit of its repository.
// What is there then is no change: only what differs from that goes either way.
//
// Commands have a /tmp and a /var/tmp of the agent's own, on its disk: the machine's own go with every longer sleep. They
// are laid over those for this process and all it starts, and for nothing else on the computer.
//
// After such a sleep the computer is another machine with the same files. There home is a mount of its own, a stand-in at
// first, for which the disk itself is swapped once all files are back, a minute or two later. So nothing here goes by the
// mount that home is on, and this process and what it starts keep what they saw as it began.
//
// The service waits for commands-rested beside the notes. It is there only when nobody is connected and the disk
// has been written, ready for sleep.
//
//// It is root's, for the cgroups, and keeps what is its own where the commands' user can't write. The commands run as
// the user whose the work folder is.
import { timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { concat } from "../../shared/bytes.ts";
import { BASE, HOME, keepsHome, TMP, under } from "../../shared/managed/files.ts";
import { CHECKOUTS_MOST } from "../../shared/managed/parts.ts";
import { ID, PROTOCOL } from "../../shared/managed/wire.ts";
import { tryLock } from "../../node/flock.ts";
import { BOX_DIR } from "../../node/sandbox/remote/box_dir.ts";
import { BOX_ENV } from "../vm/pair.ts";
import { CONTAINERS } from "./containers.ts";
import { Leaf } from "./leaf.ts";
import { closeQuietly, folderBeneath, O_PATH, self } from "./libc.ts";
import { type Options, Place } from "./place.ts";
import { type Launch, launchHere } from "./run.ts";
import { onSocket } from "./socket.ts";
import { busy, hasRecord, Lost } from "./state.ts";
import { User } from "./user.ts";

/** What differs between a computer and a test. */
export type Parts = {
  /** What starts this program again, up to its arguments. */
  self: string[];
  /** Its cgroup, made here. */
  cgroup: string;
  /** Where it keeps its things, on the mount of the work folder: the same place on each machine the disk is on. */
  dir: (work: string) => string;
  /** Whether it needs root, and its commands another user. */
  root: boolean;
  /** Whether it may lay the agent's own /tmp and /var/tmp over the machine's. */
  tmp: boolean;
  /** Where the system names what everyone's session on it has: one NAME=value a line. */
  system: string;
  /** Whether to default pnpm to copies in the command user's config. */
  pnpmCopy?: boolean;
};

export const COMPUTER_STAYS = "holds too much for all of it to come along, so these stay on the computer. A command that names one runs there. If the computer is lost, these are gone";
const CGROUPS = "/sys/fs/cgroup";
export const computer = (self: string[]): Parts => ({ self, cgroup: join(CGROUPS, "fleetd-commands"), dir: (work) => join(under(work, [HOME]) ? realpathSync(HOME) : mountOf(work, readFileSync("/proc/self/mountinfo", "utf8")), ".fleetd-commands"), root: true, tmp: true, system: "/etc/environment", pnpmCopy: true });
/** Starts the rest of the words where the folder $0 is /tmp, but for fleetd's own there ($1), which stays the machine's, and
 * the folder $2 is /var/tmp. */
const OVER_TMP = `/usr/bin/mkdir -p "$1" "$0/\${1##*/}" && /usr/bin/mount --bind "$1" "$0/\${1##*/}" && /usr/bin/mount --rbind "$0" ${TMP} && /usr/bin/mount --bind "$2" /var/tmp && shift 2 && exec "$@"`;

/** The image's own variables, which every command on a computer has. */
const IMAGE_ENV = "/etc/fleetd/guest.env";
/** The service gives a call 20 s, but can't end one that is root's: it ends by itself before. */
const CALL_MS = 15_000;
const STOP_MS = 8_000;
const KEY_MS = 10_000;
/** How long one of another protocol may go on with what it runs. The service gives a computer it can't talk to up, and
 * its disk with it, after a quarter of an hour. */
const OTHER_MS = 10 * 60_000;
/** One watch for each folder, and one notice for each change until it is read. */
const NOTICES = { max_user_watches: 524_288, max_queued_events: 65_536 };

type Line = { port: number; key: string } | { lost: string } | { error: string };
/** A disk's /tmp. It lies where no command goes by its path. */
const tmpOf = (own: string): string => join(own, "tmp");
/** And its /var/tmp, which is only kept: no other place has it. */
const varTmpOf = (own: string): string => join(own, "var-tmp");
/** What the process says of itself, once it knows. One that names no protocol is from before they did, and speaks 1. */
type Said = { disk: string; work: string; line: Line; protocol?: number };

export async function main(argv: string[], parts: Parts): Promise<number> {
  const keep = argv[0] === "keep";
  const [a, disk = "", b, work = "", ...more] = keep ? argv.slice(1) : argv;
  const existing = more.length === 1 && more[0] === "--existing";
  if (a !== "--disk" || b !== "--work" || (more.length && !existing) || !ID.test(disk) || !work.startsWith("/")) {
    console.error("usage: fleetd managed-commands --disk <name> --work <folder> [--existing]");
    return 2;
  }
  if (parts.root && process.getuid?.() !== 0) return asRoot([...parts.self, ...argv]);
  let line: Line;
  try {
    const real = realpathSync(work);
    const dir = parts.dir(real);
    if (keep) return await run(disk, work, real, dir, parts);
    // A fresh database would answer "never begun" for an operation that might already have run on this disk.
    const file = join(dir, "disks", disk, "state/state.sqlite");
    if (existing && (!existsSync(file) || !hasRecord(file, disk))) line = { lost: "its record of commands is missing" };
    else line = await call(disk, work, dir, parts);
  } catch (e) {
    line = { error: (e as Error).message };
  }
  console.log(JSON.stringify(line));
  return "port" in line ? 0 : "lost" in line ? 3 : 1;
}

/** The same call through sudo, which a computer's user has. What sudo itself says is told only when the call says nothing. */
async function asRoot(argv: string[]): Promise<number> {
  const child = Bun.spawn(["sudo", "-n", ...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  process.stdout.write(out || `${JSON.stringify({ error: err.trim() || "sudo said nothing" })}\n`);
  return out ? await child.exited : 1;
}

/** The mount that the folder is on: files are moved into it whole, which only works within one. */
export function mountOf(folder: string, mountinfo: string): string {
  let mount = "/";
  for (const line of mountinfo.trim().split("\n")) {
    const at = line.split(" ")[4]!.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
    if (at === folder) throw new Error(`${folder} is a mount of its own`);
    if (at.length > mount.length && folder.startsWith(`${at}/`)) mount = at;
  }
  return mount;
}

// ---- The call

async function call(disk: string, work: string, dir: string, parts: Parts): Promise<Line> {
  const until = Date.now() + CALL_MS;
  // Commands may go through it to their whole outputs, and see nothing else of it.
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o711);
  // One call at a time. The lock is this process's, and goes with it.
  const lock = openSync(join(dir, "lock"), "a", 0o600);
  try {
    while (!tryLock(lock)) {
      if (Date.now() > until) throw new Error("another call is still at it");
      await Bun.sleep(20);
    }
    for (const at of [dirname(parts.cgroup), parts.cgroup]) {
      mkdirSync(at, { recursive: true });
      const children = join(at, "cgroup.subtree_control");
      if (!readFileSync(children, "utf8").split(/\s/).includes("memory")) writeFileSync(children, "+memory");
    }
    const helper = new Leaf(parts.cgroup, "helper");
    const said = join(dir, "said");
    /** Since when one of another protocol is waited for, by its time. */
    const other = join(dir, "other");
    const has = (): Said | undefined => {
      try {
        return JSON.parse(readFileSync(said, "utf8")) as Said;
      } catch {
        return undefined;
      }
    };
    /** What it says, for as long as it runs and this call may take. */
    const hear = async (): Promise<Said | undefined> => {
      for (;;) {
        const runs = helper.running();
        const now = has();
        if (now || !runs) return now;
        if (Date.now() > until) throw new Error("it is still reading the work folder");
        await Bun.sleep(20);
      }
    };
    if (helper.running()) {
      const now = await hear();
      if (now?.disk === disk && now.work === work && "port" in now.line && helper.running()) {
        if ((now.protocol ?? 1) === PROTOCOL) {
          // A helper started before the update keeps running. Supply its home defaults here too.
          if (parts.pnpmCopy) {
            const { uid, gid } = statSync(work);
            prepareCommands(uid, gid, work, parts);
          }
          return now.line;
        }
        if (!existsSync(other)) writeFileSync(other, "");
        const waits = Date.now() - statSync(other).mtimeMs < OTHER_MS;
        if (waits && busy(join(dir, "disks", disk, "state/state.sqlite"))) return { error: "a command still runs under another release of fleetd" };
      }
      helper.signal("SIGTERM");
      if (!(await helper.empty(STOP_MS))) helper.signal("SIGKILL");
      if (!(await helper.empty(STOP_MS))) throw new Error("the one before can't be stopped");
    }
    helper.remove();
    for (const file of [said, other]) rmSync(file, { force: true });
    helper.make();
    const own = join(dir, "disks", disk);
    // A disk that began without it goes on without: nobody knows what the keeper had for it meanwhile.
    const tmp = parts.tmp && (existsSync(tmpOf(own)) || !existsSync(own));
    if (tmp) {
      mkdirSync(own, { recursive: true, mode: 0o700 });
      for (const one of [tmpOf(own), varTmpOf(own)]) {
        mkdirSync(one, { recursive: true });
        chmodSync(one, 0o1777);
      }
    }
    const over = tmp ? ["/usr/bin/unshare", "--mount", "--propagation", "private", "/bin/sh", "-c", OVER_TMP, tmpOf(own), BOX_DIR, varTmpOf(own)] : [];
    const log = openSync(join(dir, "log"), "w", 0o600);
    // It is in its cgroup before it is this program: from then on that is what says whether it runs.
    let child: Bun.Subprocess<"ignore", "pipe", number>;
    try {
      // Bun rewrites its C headers on each start. Keep them out of the agent's synced /tmp.
      const env = tmp ? { ...process.env, TMPDIR: own } : undefined;
      child = Bun.spawn(["/bin/sh", "-c", 'echo 0 > "$0/cgroup.procs" && echo in && exec "$@" >&2', helper.dir, ...over, ...parts.self, "keep", "--disk", disk, "--work", work], { cwd: "/", env, stdin: "ignore", stdout: "pipe", stderr: log, detached: true });
    } finally {
      closeSync(log);
    }
    const started = await new Response(child.stdout).text();
    // Only now: this process waits for nothing that is let go of, and would end here without a word.
    child.unref();
    if (!started) throw new Error(`it can't be started in ${helper.dir}`);
    const now = await hear();
    return now?.line ?? { error: `it ended at once: ${readFileSync(join(dir, "log"), "utf8").slice(-1_000)}` };
  } finally {
    closeSync(lock);
  }
}

// ---- The process that stays

async function run(disk: string, work: string, real: string, dir: string, parts: Parts): Promise<number> {
  process.umask(0o022);
  const say = (line: Line) => {
    const file = join(dir, "said");
    writeFileSync(`${file}.new`, JSON.stringify({ disk, work, line, protocol: PROTOCOL } satisfies Said), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  };
  // One that a call started and didn't live to see may still be on its way in: the first of two stays.
  const running = openSync(join(dir, "running"), "a", 0o600);
  if (!tryLock(running)) {
    closeSync(running);
    return 0;
  }
  try {
    const commands = join(parts.cgroup, "run");
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, "cgroup.subtree_control"), "+memory");
    if (parts.root) {
      for (const [name, least] of Object.entries(NOTICES)) {
        const file = join("/proc/sys/fs/inotify", name);
        if (Number(readFileSync(file, "utf8")) < least) writeFileSync(file, String(least));
      }
    }
    const own = join(dir, "disks", disk);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    const output = join(dir, "output");
    const { uid, gid } = statSync(real);
    const placeOptions: Options = {
      disk,
      base: BASE,
      state: join(own, "state"),
      files: [{ path: work, dir: real }, ...(existsSync(tmpOf(own)) ? [{ path: TMP, dir: tmpOf(own) }] : []), ...(keepsHome(work) ? [{ path: HOME, dir: realpathSync(HOME) }] : [])],
      // Leave half an 8 GiB box for the filesystem, the program and new work. The computer doesn't know the box's size.
      workMost: CHECKOUTS_MOST,
      stays: COMPUTER_STAYS,
      rested: join(dir, "commands-rested"),
      cgroup: commands,
      containers: CONTAINERS,
      output: { path: output, dir: output },
      // No per-command limit on the files that go along.
      returnBytes: Number.POSITIVE_INFINITY,
      launch: prepareCommands(uid, gid, work, parts),
      ...(parts.root ? { owner: { uid, gid, sudo: true } } : {}),
    };
    let place = await Place.open(placeOptions);
    let reopening: Promise<Place> | undefined;
    let stopping = false;
    const currentPlace = (): Place | Promise<Place> => {
      if (!place.closed) return place;
      return (reopening ??= (async () => {
        await place.close();
        if (stopping) throw new Error("stopping");
        const next = await Place.open(placeOptions);
        if (stopping) {
          await next.close();
          throw new Error("stopping");
        }
        return (place = next);
      })().finally(() => {
        reopening = undefined;
      }));
    };
    const key = Buffer.from(crypto.randomUUID());
    const server = createServer((socket) => greet(socket, key, currentPlace));
    // The disk is good for the next one only when it is closed.
    const stop = () => {
      stopping = true;
      server.close();
      void (reopening?.catch(() => {}) ?? Promise.resolve()).then(() => place.close()).finally(() => process.exit(0));
    };
    process.once("SIGTERM", stop).once("SIGINT", stop);
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    say({ port: (server.address() as { port: number }).port, key: key.toString() });
    return await new Promise<number>(() => {});
  } catch (e) {
    console.error(e);
    say(e instanceof Lost ? { lost: e.message } : { error: (e as Error).message });
    return 1;
  }
}

/** Hands on a connection that begins with the key. Every other one is closed, without a word. */
export function greet(socket: Socket, key: Buffer, currentPlace: () => Place | Promise<Place>): void {
  let head = new Uint8Array(0) as Uint8Array;
  const late = setTimeout(() => socket.destroy(), KEY_MS);
  const read = (chunk: Uint8Array) => {
    head = concat(head, chunk);
    const end = head.indexOf(10);
    if (end < 0 && head.length <= key.length) return;
    clearTimeout(late);
    socket.off("data", read);
    if (end !== key.length || !timingSafeEqual(head.subarray(0, end), key)) return void socket.destroy();
    const rest = head.subarray(end + 1);
    const ready = currentPlace();
    if (ready instanceof Place) return ready.join(onSocket(socket, rest));
    socket.pause();
    void ready.then(
      (place) => {
        if (!socket.destroyed) {
          place.join(onSocket(socket, rest));
          if (!rest.length) socket.resume();
        }
      },
      () => socket.destroy(),
    );
  };
  socket.setNoDelay(true);
  socket.on("error", () => {}).on("close", () => clearTimeout(late)).on("data", read);
}

/** What such a file names, read and never run. A line that is nothing of the kind is none. */
function named(file: string): Record<string, string> {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {}
  return Object.fromEntries([...text.matchAll(/^([A-Za-z_]\w*)=(["']?)(.*)\2$/gm)].map(([, name, , value]) => [name, value]));
}

/** With what a command needs to find its way here, as BOX_ENV is in the command box, over what the system names: that
 * says where Rust, say, keeps its toolchains, and its folders come after ours in PATH. What the command came with stands
 * over both, and the image's variables over all, as in any session here. With `parts.root` as the user, too: what is
 * root's until then is found by its full path, never on the command's own. */
function prepareCommands(uid: number, gid: number, work: string, { root, system, pnpmCopy }: Parts): Launch {
  const user = readFileSync("/etc/passwd", "utf8").split("\n").map((line) => line.split(":")).find((row) => row[2] === String(uid));
  if (!user) throw new Error(`the work folder is of user ${uid}, whom this computer does not know`);
  // A session's home on a computer of ours, which needn't be its user's own.
  const its = named(system);
  const path = new Set([...BOX_ENV.PATH.split(":"), ...(its.PATH ?? "").split(":").filter((folder) => folder.startsWith("/"))]);
  const own = { ...its, ...BOX_ENV, PATH: [...path].join(":"), HOME: under(work, [HOME]) ? HOME : user[5]!, USER: user[0]!, LOGNAME: user[0]! };
  const image = named(IMAGE_ENV);
  const owner = pnpmCopy && root ? new User({ uid, gid }) : undefined;
  const prepare = (env: Record<string, string>) => {
    const write = () => pnpmDefaults(work, env);
    if (owner) owner.as(write);
    else write();
  };
  if (pnpmCopy) prepare({ ...own, ...image });
  return ({ argv, env, cwd, tty }, leaf) => {
    const all = { ...own, ...env, ...image };
    if (pnpmCopy && ("XDG_CONFIG_HOME" in env || "HOME" in env)) prepare(all);
    if (!root) return launchHere({ argv, env: all, cwd, tty }, leaf);
    return launchHere({ argv: [...(tty ? ["/usr/bin/setsid", "-c"] : []), "/usr/bin/setpriv", `--reuid=${uid}`, `--regid=${gid}`, "--init-groups", "--", ...argv], env: all, cwd, tty: false }, leaf);
  };
}

/** A computer's disk can return on a FUSE layer after a long rest, where unlinking thousands of names for one
 * file is slow. User settings (rc through pnpm 10, config.yaml since 11) yield to the project and CLI, unlike
 * environment variables. */
function pnpmDefaults(work: string, env: Record<string, string>): void {
  const dir = join(env.XDG_CONFIG_HOME || join(env.HOME!, ".config"), "pnpm");
  if (!dir.startsWith("/") || under(dir, [work])) return;
  let fd: number | undefined;
  try {
    // Hold each parent while making its child. Neither a directory nor a file may lead through a symlink.
    fd = openSync("/", O_PATH);
    for (const name of dir.slice(1).split("/")) {
      let child = folderBeneath(fd, name);
      if (child === undefined) {
        mkdirSync(join(self(fd), name), { mode: 0o700 });
        child = folderBeneath(fd, name);
        if (child === undefined) return;
      }
      closeQuietly(fd);
      fd = child;
    }
    for (const [file, text] of [["rc", "package-import-method=copy\n"], ["config.yaml", "packageImportMethod: copy\n"]] as const) {
      try {
        writeFileSync(join(self(fd), file), text, { flag: "wx", mode: 0o600 });
      } catch {
        // Leave any existing file alone, including settings made with pnpm config set.
      }
    }
  } catch {
    // An unwritable config directory must not prevent a command from starting.
  } finally {
    closeQuietly(fd);
  }
}

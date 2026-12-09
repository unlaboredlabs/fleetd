// `fleetd build-slot <node home> <cargo's arguments>`: an agent's cargo build
// takes one of the machine's build slots (a file under `<node home>/build-slots` it holds a flock on) while the real
// cargo runs; with every slot in use it queues, first come first served. Every other cargo command runs at once.
//
// In a hosted box the node's home isn't there, and a flock there would be the box's alone. So a build in a box asks
// the node for its slots instead, over the box's link
// (`FLEETD_BUILD_SLOT_SOCK`, where the box's guest listens): the node takes them here, in the same queue as every
// other agent's build, and holds them until the build's connection ends, however it ends (slotChannel).
import { closeSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { connect } from "node:net";
import { constants } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { lock, tryLock } from "./flock.ts";

export const COMMAND = "build-slot";
export const MEM_PER_SLOT_GB = 16;
const HEAVY = ["build", "b", "check", "c", "clippy", "test", "t", "bench", "doc", "d", "rustc", "rustdoc", "install", "fix", "nextest", "llvm-cov", "miri"];
const TESTS = ["test", "t", "bench", "nextest", "llvm-cov"];
const HELD = "FLEETD_BUILD_SLOT";
const POLL_MS = 500;
const PRINTS_ONLY = ["--version", "-V", "--help", "-h"];
const RUN_VALUES = ["-p", "--package", "--bin", "--example", "-F", "--features", "-j", "--jobs", "--profile", "--target", "--target-dir", "--manifest-path", "--message-format", "--color", "--config", "-Z", "-C", "--lockfile-path"];

export const dir = (home: string) => join(home, "build-slots");
export const binDir = (home: string) => join(dir(home), "bin");
/** Where a box's builds ask the node for slots: a path the box's guest listens at (never a file on this machine). */
export const slotSock = (home: string) => join(home, "build-slots.sock");
/** A box's commands carry slotSock in it. */
export const SLOT_SOCK_VAR = "FLEETD_BUILD_SLOT_SOCK";

/** The slots `memTotal` bytes fit: one per 16 GB (as sold), at least one; unknown: 2. */
export function slotsFit(memTotal: number | undefined): number {
  if (memTotal === undefined) return 2;
  return Math.max(1, Math.floor(Math.ceil(memTotal / 2 ** 30) / MEM_PER_SLOT_GB));
}

/** This machine's memory: /proc/meminfo's MemTotal, or macOS's hw.memsize. */
export function memTotal(): number | undefined {
  if (process.platform === "linux") {
    try {
      const kb = /^MemTotal:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
      return kb === undefined ? undefined : Number(kb) * 1024;
    } catch {
      return undefined;
    }
  }
  const out = Bun.spawnSync(["sysctl", "-n", "hw.memsize"], { stderr: "ignore" }).stdout.toString().trim();
  return /^\d+$/.test(out) ? Number(out) : undefined;
}

/** node.json's `buildSlots`, else what memory fits; undefined when `buildSlots` is 0: no turns. */
export function slotsHere(home: string): number | undefined {
  let set: number | undefined;
  try {
    const config = JSON.parse(readFileSync(join(home, "node.json"), "utf8"));
    // As the Rust node reads node.json: a file missing a field it needs counts as none.
    const valid =
      typeof config?.hub === "string" && typeof config.name === "string" && typeof config.enrolled === "boolean" &&
      typeof config.machineId === "string" && /^[a-z0-9-]{1,32}$/.test(config.machineId);
    if (valid && typeof config.buildSlots === "number") set = config.buildSlots;
  } catch {}
  if (set === 0) return undefined;
  return set ?? slotsFit(memTotal());
}

/** Where cargo's command is: the first argument neither a toolchain nor a flag (nor a global flag's value). */
function commandAt(args: string[]): number | undefined {
  let at = 0;
  while (at < args.length) {
    const arg = args[at]!;
    if (["-C", "--config", "-Z", "--color"].includes(arg)) at += 2;
    else if (arg.startsWith("-") || arg.startsWith("+")) at += 1;
    else return at;
  }
  return undefined;
}

const untilDashes = (args: string[]) => {
  const end = args.indexOf("--");
  return end < 0 ? args : args.slice(0, end);
};

export function heavy(args: string[]): boolean {
  const at = commandAt(args);
  return at !== undefined && HEAVY.includes(args[at]!) && !compilesNothing(args);
}

/** Two slots when a build may compile a lib's tests beside the lib, else one. */
export function slotsTaken(args: string[]): number {
  const at = commandAt(args);
  if (at === undefined) return 1;
  let [lib, others, both, packages] = [false, false, false, 0];
  for (const arg of untilDashes(args.slice(at + 1))) {
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (flag === "--lib") lib = true;
    else if (flag === "-p" || flag === "--package") packages += 1;
    else if (flag === "--workspace" || flag === "--all") packages += 2;
    else if (flag === "--all-targets" || flag === "--tests") both = true;
    else if (["--bin", "--bins", "--test", "--bench", "--benches", "--example", "--examples", "--doc"].includes(flag)) others = true;
  }
  const command = args[at]!;
  const two = TESTS.includes(command) ? both || lib === others || (lib && packages > 1) : both && (command === "build" || command === "b");
  return two ? 2 : 1;
}

/** Whether cargo's `args` compile nothing: no command, a version or help flag of the command's own, `install --list`. */
export function compilesNothing(args: string[]): boolean {
  const at = commandAt(args);
  if (at === undefined) return true;
  const command = args[at]!;
  const run = command === "run" || command === "r";
  const rest = untilDashes(args.slice(at + 1));
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (PRINTS_ONLY.includes(arg) || (command === "install" && arg === "--list")) return true;
    if (run && RUN_VALUES.includes(arg)) i++;
    else if (run && !arg.startsWith("-")) return false;
  }
  return false;
}

/** For a `cargo run`, the `cargo build` of what it runs. */
export function buildFirst(args: string[]): string[] | undefined {
  const at = commandAt(args);
  if (at === undefined || (args[at] !== "run" && args[at] !== "r")) return undefined;
  const build = [...args.slice(0, at), "build"];
  const rest = untilDashes(args.slice(at + 1));
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("-")) continue;
    build.push(arg);
    if (RUN_VALUES.includes(arg) && i + 1 < rest.length) build.push(rest[++i]!);
  }
  return build;
}

/** `'value'`, as the node's order_env quotes for a shell. */
const quoted = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/** Writes the cargo wrapper, which runs `exe` (fleetd's command line: the binary, or Bun with its entry), unless it
 * already says the same; its path. */
export function install(home: string, exe: string[]): string {
  return writeWrapper(home, "cargo", `#!/bin/sh\n${WRAPPER_LINE}\nexec ${exe.map(quoted).join(" ")} ${COMMAND} ${quoted(home)} "$@"\n`);
}

/** Writes `script` as `name` in `bin` (binDir by default), unless it already says the same; its path. */
export function writeWrapper(home: string, name: string, script: string, bin = binDir(home)): string {
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const wrapper = join(bin, name);
  let old: string | undefined;
  try {
    old = readFileSync(wrapper, "utf8");
  } catch {}
  if (old !== script) {
    const tmp = join(bin, `.${name}-${process.pid}`);
    writeFileSync(tmp, script);
    chmodSync(tmp, 0o755);
    renameSync(tmp, wrapper);
  }
  return wrapper;
}

/** The wrapper's folder first on `env`'s PATH (installed now), for an agent session's claude. Left as it is when the
 * wrapper can't be written: builds then run without turns. */
export function addToPath(home: string, exe: string[], env: Record<string, string>): void {
  try {
    install(home, exe);
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN agents' builds won't take turns: the cargo wrapper was not written: ${(error as Error).message}`);
    return;
  }
  // None set: the node's own, which the session would otherwise have searched.
  const path = env.PATH ?? process.env.PATH ?? "";
  env.PATH = path ? `${binDir(home)}:${path}` : binDir(home);
}

/** What a worker's standing rules say about build turns. */
export const briefLine = (slots: number) =>
  `- Cargo builds, tests, checks and clippy runs take turns for this machine's ${slots} build slots, one each; a \`cargo test\` takes two (a lib's tests beside the lib) unless it builds only \`--lib\` of one package or only named targets (\`--test <name>\`), so pick one of those when you can. One with too few free prints that it is queued for a build slot and starts by itself once they free, within the same command: give it Bash's longest timeout, since one stopped and started again goes to the back of the queue.\n`;

/** The wrapper's mark, its second line: how one fleet's wrapper knows another's. */
export const WRAPPER_LINE = "# fleetd's: an agent's cargo build waits its turn for one of the machine's build slots.";

/** Whether `bin` is a fleetd wrapper, this node's or another fleet's on the same PATH (a second fleet started from an
 * agent's shell): each would run the other as the real cargo, without end. */
function isWrapper(bin: string): boolean {
  try {
    const fd = openSync(bin, "r");
    try {
      const head = Buffer.alloc(256);
      const n = readSync(fd, head, 0, head.length, 0);
      return head.subarray(0, n).toString("utf8").split("\n")[1] === WRAPPER_LINE;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** The first `cargo` on `path` outside `skip` that isn't a fleetd wrapper. */
export function realCargo(path: string, skip: string): string | undefined {
  const canon = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const skipped = canon(skip);
  for (const d of path.split(":")) {
    if (canon(d) === skipped) continue;
    const bin = join(d, "cargo");
    try {
      const st = statSync(bin);
      if (st.isFile() && (st.mode & 0o111) !== 0 && !isWrapper(bin)) return bin;
    } catch {}
  }
  return undefined;
}

type Ticket = { path: string; fd: number };

let lastStamp = 0n;

/** The wall clock in nanoseconds, as finely as this process reads it, and always later than this process's last: a
 * ticket taken after another sorts after it. (The millisecond and the fraction of `performance.now()`, whose
 * milliseconds don't line up with the wall clock's, put a build queued just after another ahead of it.) */
function stamp(): bigint {
  const now = BigInt(Math.round(performance.timeOrigin * 1_000)) * 1_000n + BigInt(Math.floor(performance.now() * 1e6));
  lastStamp = now > lastStamp ? now : lastStamp + 1n;
  return lastStamp;
}

function ticket(queue: string): Ticket {
  mkdirSync(queue, { recursive: true, mode: 0o700 });
  const nanos = stamp().toString().padStart(20, "0");
  const name = `${nanos}-${process.pid}`;
  for (let n = 0; ; n++) {
    const tmp = join(queue, `.${name}-${n}`);
    let fd: number;
    try {
      fd = openSync(tmp, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    lock(fd);
    const path = join(queue, `${name}-${n}`);
    renameSync(tmp, path);
    return { path, fd };
  }
}

/** The live tickets that sort before `mine`; removes those whose owner is gone. */
function ahead(queue: string, mine: string): number {
  let count = 0;
  for (const name of readdirSync(queue)) {
    const path = join(queue, name);
    if (name.startsWith(".") || Buffer.compare(Buffer.from(path), Buffer.from(mine)) >= 0) continue;
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      continue;
    }
    try {
      if (tryLock(fd)) rmSync(path, { force: true });
      else count++;
    } finally {
      closeSync(fd);
    }
  }
  return count;
}

/** `need` free ones of `slots` slots (all of them if it needs more), if there are that many free: their fds. */
function freeSlot(d: string, slots: number, need: number): number[] | undefined {
  const locks: number[] = [];
  for (let i = 0; i < slots; i++) {
    const fd = openSync(join(d, `slot-${i}`), "a");
    if (tryLock(fd)) locks.push(fd);
    else closeSync(fd);
    if (locks.length === Math.min(need, slots)) return locks;
  }
  for (const fd of locks) closeSync(fd);
  return undefined;
}

/** A build's place in the machine's queue of builds, as its ticket holds it. */
export type Place = {
  /** Its slots' fds, once no build queued before it still waits and `need` of `slots` are free (all of them if it needs
   * more); else how many builds wait ahead of it. */
  attempt(slots: number, need: number): number[] | number;
  /** Gives up its place. */
  leave(): void;
};

/** Queues a build for `d`'s slots: it takes its place behind every build queued before it. */
export function queueFor(d: string): Place {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  const queue = join(d, "queue");
  const mine = ticket(queue);
  return {
    attempt(slots, need) {
      const n = ahead(queue, mine.path);
      return (n === 0 && freeSlot(d, slots, need)) || n;
    },
    leave() {
      rmSync(mine.path, { force: true });
      closeSync(mine.fd);
    },
  };
}

/** Takes `need` of `slots` slots after every build queued before this one; `queued` hears once how many are ahead.
 * `signal` gives up its place in the queue (it throws). */
export async function take(d: string, slots: number, need: number, pollMs: number, queued: (ahead: number) => void, signal?: AbortSignal): Promise<number[]> {
  const place = queueFor(d);
  let told = false;
  try {
    for (;;) {
      if (signal?.aborted) throw new Error("the build stopped waiting");
      const got = place.attempt(slots, need);
      if (typeof got !== "number") return got;
      if (!told) {
        queued(got);
        told = true;
      }
      await Bun.sleep(pollMs);
    }
  } finally {
    place.leave();
  }
}

export function queuedLine(slots: number, ahead: number): string {
  const place = ahead === 0 ? "next in line" : ahead === 1 ? "1 build ahead" : `${ahead} builds ahead`;
  return `fleetd: queued for a build slot (${place}; ${slots === 1 ? "1 slot" : `${slots} slots`} on this machine): it starts once one frees`;
}

/** Runs `bin` (cargo, or a heavy run: heavy_slots.ts) with inherited stdio and its signals passed on; its exit code,
 * 128+signal when a signal ended it. `started` hears its pid. */
export async function runInherited(bin: string, args: string[], env: Record<string, string | undefined>, started?: (pid: number) => void): Promise<number> {
  let proc;
  try {
    proc = Bun.spawn([bin, ...args], { stdio: ["inherit", "inherit", "inherit"], env });
  } catch (error) {
    process.stderr.write(`fleetd: cannot run ${bin}: ${(error as Error).message}\n`);
    return 126;
  }
  started?.(proc.pid);
  const forward = (s: NodeJS.Signals) => () => proc.kill(s);
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => [s, forward(s)] as const);
  for (const [s, h] of handlers) process.on(s, h);
  const code = await proc.exited;
  for (const [s, h] of handlers) process.off(s, h);
  if (proc.signalCode) {
    const n = (constants.signals as Record<string, number>)[proc.signalCode];
    return n === undefined ? 1 : 128 + n;
  }
  return code;
}

/**
 * The node's end of one box build's connection to slotSock: a line `{"need":n}` in; `{"queued":ahead,"slots":s}` out
 * while it waits, then `{"go":true,"slots":s}` once the slots are taken, held until the box's end of the connection
 * ends (the build is done, or killed, or the box went). `{"slots":0}`: no turns on this machine, build at once.
 */
export function slotChannel(home: string, pollMs = POLL_MS): Duplex {
  let buf = "";
  let asked = false;
  let fds: number[] = [];
  const stop = new AbortController();
  const release = () => {
    stop.abort();
    for (const fd of fds) closeSync(fd);
    fds = [];
  };
  const say = (m: Record<string, unknown>) => void channel.push(`${JSON.stringify(m)}\n`);
  const ask = (line: string) => {
    asked = true;
    let need = 1;
    try {
      const n = (JSON.parse(line) as { need?: unknown }).need;
      if (n === 2) need = 2;
    } catch {}
    const slots = slotsHere(home);
    if (slots === undefined) {
      say({ slots: 0 });
      channel.push(null);
      return;
    }
    take(dir(home), slots, need, pollMs, (ahead) => say({ queued: ahead, slots }), stop.signal).then(
      (got) => {
        if (stop.signal.aborted) for (const fd of got) closeSync(fd);
        else {
          fds = got;
          say({ go: true, slots });
        }
      },
      (error: Error) => {
        if (!stop.signal.aborted) say({ error: error.message });
        channel.push(null);
      },
    );
  };
  const channel = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (!asked) {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) ask(buf.slice(0, nl));
        else if (buf.length > 4096) ask("{}");
      }
      callback();
    },
    // The build's end of it ended: its slots go back.
    final(callback) {
      release();
      channel.push(null);
      callback();
    },
  });
  channel.on("close", release);
  return channel;
}

/** Asks the node at `sock` (a box's slotSock) for `need` slots: the connection to hold while the build runs, or
 * undefined for no turns. */
async function askNode(sock: string, need: number, queued: (slots: number, ahead: number) => void): Promise<{ end: () => void } | undefined> {
  return new Promise((resolve, reject) => {
    const s = connect(sock);
    let buf = "";
    s.once("connect", () => s.write(`${JSON.stringify({ need })}\n`));
    s.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m: { queued?: number; slots?: number; go?: boolean; error?: string };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.error !== undefined) {
          s.destroy();
          reject(new Error(m.error));
        } else if (m.go) resolve({ end: () => s.end() });
        else if (m.queued !== undefined) queued(m.slots ?? 0, m.queued);
        else if (m.slots === 0) {
          s.destroy();
          resolve(undefined);
        }
      }
    });
    s.on("error", reject);
    s.once("close", () => reject(new Error("the node ended the connection")));
  });
}

export async function main(argv: string[]): Promise<number> {
  const [home, ...args] = argv;
  if (home === undefined) {
    process.stderr.write(`fleetd: ${COMMAND} needs the node home, then cargo's arguments\n`);
    return 2;
  }
  const cargo = realCargo(process.env.PATH ?? "", binDir(home));
  if (cargo === undefined) {
    process.stderr.write("fleetd: no cargo on PATH beside fleetd's build-slot wrapper\n");
    return 127;
  }
  const held = process.env[HELD] !== undefined;
  const build = !held && !compilesNothing(args) ? buildFirst(args) : undefined;
  const waits = !held && (build !== undefined || heavy(args));
  // In a box: the machine's slots, through the node.
  const sock = process.env[SLOT_SOCK_VAR];
  if (waits && sock) {
    let held: { end: () => void } | undefined;
    try {
      held = await askNode(sock, slotsTaken(args), (slots, n) => process.stderr.write(`${queuedLine(slots, n)}\n`));
    } catch (error) {
      process.stderr.write(`fleetd: build slots unavailable (${(error as Error).message}): building without waiting\n`);
    }
    if (!held) return runInherited(cargo, args, process.env);
    const code = await runInherited(cargo, build ?? args, { ...process.env, [HELD]: "1" });
    held.end();
    if (build !== undefined && code === 0) return runInherited(cargo, args, process.env);
    return code;
  }
  const slots = waits ? slotsHere(home) : undefined;
  if (slots === undefined) return runInherited(cargo, args, process.env);
  let slot: number[] | undefined;
  try {
    slot = await take(dir(home), slots, slotsTaken(args), POLL_MS, (n) => process.stderr.write(`${queuedLine(slots, n)}\n`));
  } catch (error) {
    process.stderr.write(`fleetd: build slots unavailable (${(error as Error).message}): building without waiting\n`);
  }
  const code = await runInherited(cargo, build ?? args, { ...process.env, [HELD]: "1" });
  for (const fd of slot ?? []) closeSync(fd);
  if (build !== undefined && code === 0) return runInherited(cargo, args, process.env);
  return code;
}

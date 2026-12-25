// The emulators sessions get: `-read-only` copies of the node's virtual
// device, each booted from its Quick Boot snapshot (about 8 s on a KVM host) and thrown away with everything done in
// it, and a warm pool of booted ones so a session starts from one at once while the pool boots the next behind it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { adb, AVD, kvm, type KvmCheck, quoted, type Sdk, sdkEnv } from "./sdk.ts";
import { dropRun, endRun, newRun, type Owner, ownerOf, writeOwner } from "./runs.ts";
import { pushServer } from "./scrcpy.ts";
import { agentSpawn } from "../oom.ts";
import { command as scopeCommand, current as currentScope, failed as scopeFailed, memoryCap, type Scope, scopedHandover, swapTotal } from "../runner/scope.ts";

/** Rough RSS of one running local Android emulator (QEMU + SwiftShader + snapshot): ~3.5-4 GB measured on Linux. */
export const EMULATOR_MEM_BYTES = 4 * 1024 ** 3;

/** How many local Android emulators this machine fits at once (active sessions + warm standby), leaving at least half
 * of the agents' memory cap (`memoryCap`) for builds, tests and agents themselves. At least 1. */
export function maxEmulators(memTotalBytes = totalmem(), swapTotalBytes = swapTotal()): number {
  const cap = memoryCap(memTotalBytes, swapTotalBytes).max;
  return Math.max(1, Math.floor(cap / (2 * EMULATOR_MEM_BYTES)));
}

/** A copy from the snapshot boots in about 8 s; this allows a loaded machine. */
export const BOOT_TIMEOUT = 120_000;

/** The console ports adb finds emulators on by itself: 5554, 5556, ... 5584 (adb on each one's next port). */
const PORTS = { first: 5554, last: 5584 };

/** One running emulator in its own process group (the emulator starts qemu as a child): killed with it. */
export class Emulator {
  /** scrcpy's server is on it already (the pool pushed it while the copy waited). */
  pushed = false;
  readonly serial: string;
  /** Resolves when the emulator process exits, with a short reason (signal or exit code, and any error lines). */
  readonly exited: Promise<string>;
  /** The emulator's first error lines, to say why a boot failed. */
  private readonly said: string[] = [];

  constructor(
    private readonly child: Subprocess<"ignore", "pipe", "pipe">,
    readonly port: number,
    /** Its own temporary folder (runs.ts) and the node's record of it: removed once its process group is proven gone. */
    readonly run?: { dir: string; owner?: Owner; recorded?: Promise<void> },
  ) {
    this.serial = `emulator-${port}`;
    // Keep draining its output, or the emulator blocks once a pipe fills; its errors say why a boot failed.
    const drains = [child.stdout, child.stderr].map((out) => this.drain(out));
    this.exited = Promise.all([child.exited, ...drains]).then(async ([code]) => {
      await run?.recorded;
      if (run) await endRun(run.dir, run.owner);
      const how = child.signalCode ? `killed by ${child.signalCode}` : `exited with code ${code}`;
      const said = this.saidText();
      return said ? `${how}: ${said}` : how;
    });
  }

  private async drain(out: ReadableStream<Uint8Array>): Promise<void> {
    let rest = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of out) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) if ((line.includes("ERROR") || line.includes("FATAL")) && this.said.length < 3) this.said.push(line.trim());
      }
    } catch {
      // The emulator is gone.
    }
  }

  get pid(): number {
    return this.child.pid;
  }

  get proc(): Subprocess<"ignore", "pipe", "pipe"> {
    return this.child;
  }

  alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  kill(): void {
    try {
      process.kill(-this.child.pid, "SIGKILL");
    } catch {
      // Its group is gone already.
    }
    this.child.kill("SIGKILL");
  }

  saidText(): string {
    return this.said.join(" / ");
  }
}

/** Whether nothing listens on 127.0.0.1:`port` (it binds, then lets go). */
function bindable(port: number): boolean {
  try {
    const server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

/** An even console port no emulator of the node's holds (`taken`) and nothing else listens on. */
export function freePort(taken: Set<number>): number | undefined {
  for (let port = PORTS.first; port <= PORTS.last; port += 2) {
    if (!taken.has(port) && bindable(port) && bindable(port + 1)) return port;
  }
  return undefined;
}

/**
 * The emulator's flags: no window, no audio; a copy (`readOnly`) loads the snapshot and saves nothing, while the
 * node's one cold boot (sdk.ts) skips loading it so it can save it.
 */
export function emulatorArgs(port: number, readOnly: boolean): string[] {
  return [
    ...["-avd", AVD, "-no-window", "-no-audio", "-no-boot-anim", "-no-metrics", "-port", String(port)],
    ...(readOnly ? ["-read-only", "-no-snapshot-save"] : ["-no-snapshot-load"]),
  ];
}

/**
 * The command that starts the emulator: itself, or through `sg kvm` where the node's process lacks the group its user
 * has joined since. sg execs the shell, which execs the emulator: one process, its pid the child's, so its process
 * group is killed as ever.
 */
export function emulatorCommand(sdk: Sdk, args: string[], how: "direct" | "sg" | undefined): string[] {
  if (how === "sg") return ["sg", "kvm", "-c", `exec ${[sdk.emulator, ...args].map(quoted).join(" ")}`];
  return [sdk.emulator, ...args];
}

export async function spawnEmulator(sdk: Sdk, port: number, readOnly: boolean, kvmCheck: KvmCheck = kvm, scope?: Scope): Promise<Emulator> {
  const k = kvmCheck();
  const how = "ok" in k ? k.ok : undefined;
  const tmp = await newRun(sdk, port);
  let child: Subprocess<"ignore", "pipe", "pipe">;
  try {
    // At the agent OOM score, and in its own scope inside the shared agents slice (../runner/scope.ts) where systemd
    // answers, so emulators (~3.5-4 GB each) count toward the agents' cap instead of growing fleetd-node.service.
    const [exe, ...rest] = emulatorCommand(sdk, emulatorArgs(port, readOnly), how);
    const scoped = scope && existsSync(scope.program) ? scope : undefined;
    const [program, argv] = scoped ? scopeCommand(exe!, rest, scoped, `android-${port}`) : [exe!, rest];
    child = Bun.spawn(agentSpawn(program, argv).flat(), {
      env: { ...process.env, ...sdkEnv(sdk), ANDROID_TMP: tmp, ...(scoped ? scoped.env : {}) },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (e) {
    await dropRun(tmp);
    throw new Error(`cannot start ${sdk.emulator}: ${(e as Error).message}`);
  }
  // Its start time, boot and namespace, so a later node can tell it is gone rather than merely out of sight.
  const owner = ownerOf(child.pid);
  const recorded = owner && writeOwner(tmp, owner).catch((e: Error) => console.warn(`${tmp}: the emulator's record not written; its folder stays if the node stops first: ${e.message}`));
  return new Emulator(child, port, { dir: tmp, owner, recorded });
}

/** Waits until Android says it finished booting, or the emulator quits, or `timeoutMs` passes, or `stop` says so. */
export async function waitBooted(sdk: Sdk, serial: string, emulator: Emulator, timeoutMs: number, stop = () => false): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (stop()) throw new Error("the node is stopping");
    if (!emulator.alive()) {
      const said = emulator.saidText();
      throw new Error(said ? `the emulator quit: ${said}` : "the emulator quit");
    }
    const booted = await adb(sdk, serial, ["shell", "getprop", "sys.boot_completed"], 5_000).catch(() => undefined);
    if (booted?.stdout.trim() === "1") return;
    if (Date.now() > deadline) throw new Error(`Android did not finish booting in ${Math.round(timeoutMs / 1000)} s`);
    await Bun.sleep(100);
  }
}

/**
 * Whether a process's command line (NUL-separated) is an emulator of `ours` (the SDK's emulator directory) for the
 * node's AVD.
 */
export function isLeftover(cmdline: string, ours: string): boolean {
  const args = cmdline.split("\0");
  const program = args[0] ?? "";
  const under = program === ours || program.startsWith(`${ours.replace(/\/$/, "")}/`);
  return under && args.some((a, i) => a === "-avd" && args[i + 1] === AVD);
}

/**
 * Kills the emulators of this node's virtual device that run with no node holding them (one that died, or was killed,
 * leaves its copies running: about 2 GB each). Found by their command line: this SDK's emulator, this AVD. Returns how
 * many.
 */
export function killLeftovers(sdk: Sdk): number {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return 0;
  }
  const ours = join(sdk.root, "emulator");
  let killed = 0;
  for (const pid of pids) {
    let cmdline: string;
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, "latin1");
    } catch {
      continue;
    }
    if (!isLeftover(cmdline, ours)) continue;
    try {
      process.kill(Number(pid), "SIGKILL");
      killed++;
    } catch {
      // Gone meanwhile.
    }
  }
  return killed;
}

/** A copy a session holds: `release` kills it and gives its port back to the pool. One in an agent's hosted box
 * (../place/box_android.ts) also tells the box whose turn it is (`control`): the agent's agent-device runs there. */
export type Lent = {
  emulator: Pick<Emulator, "serial" | "pushed"> & { exited?: Promise<string> };
  release(): void;
  control?(human: boolean): void;
};

export type PoolOptions = {
  /** Maximum concurrent emulators (active + warm standby); defaults to `maxEmulators()`. */
  max?: number;
  /** How each emulator gets its systemd scope; defaults to `currentScope`. */
  scope?: () => Promise<Scope | undefined>;
};

/** Booted copies waiting for a session: taking one costs no boot, and the pool boots a new one behind it. */
export class Pool {
  private readonly warmCopies: Emulator[] = [];
  /** The ports of every copy the pool started that still runs, waiting or in a session. */
  private readonly ports = new Set<number>();
  private filling = false;
  /** The current background warm boot, so `take()` can claim it once ready instead of failing at `max` or double-booting. */
  private warmBoot: Promise<void> | undefined;
  /** Drained (the node stops): a boot still under way kills its copy instead of keeping it. */
  private closed = false;
  readonly max: number;
  private readonly getScope: () => Promise<Scope | undefined>;
  private readonly usesCurrentScope: boolean;

  constructor(
    readonly sdk: Sdk,
    private readonly size: number,
    private readonly kvmCheck: KvmCheck = kvm,
    options: PoolOptions = {},
  ) {
    this.max = Math.max(1, options.max ?? maxEmulators());
    this.usesCurrentScope = options.scope === undefined;
    this.getScope = options.scope ?? currentScope;
  }

  /** Boots a copy now, and puts scrcpy's server on it for its session's stream. */
  private async boot(): Promise<Emulator> {
    if (this.ports.size >= this.max) {
      throw new Error(`all ${this.max} Android emulator slots on this machine are in use (each takes ~4 GB); try again once another session ends`);
    }
    const port = freePort(this.ports);
    if (port === undefined) throw new Error("every emulator port adb watches (5554-5584) is in use");
    this.ports.add(port);
    let emulator: Emulator | undefined;
    try {
      const scope = await this.getScope().catch(() => undefined);
      if (scope) {
        if (!existsSync(scope.program)) {
          if (this.usesCurrentScope) scopeFailed(`systemd-run could not be run: ${scope.program} is gone`);
          emulator = await spawnEmulator(this.sdk, port, true, this.kvmCheck, undefined);
        } else {
          const k = this.kvmCheck();
          const [exe] = emulatorCommand(this.sdk, emulatorArgs(port, true), "ok" in k ? k.ok : undefined);
          emulator = await spawnEmulator(this.sdk, port, true, this.kvmCheck, scope);
          // Only fall back when systemd-run itself fails before handing over to the emulator; never after the emulator
          // enters its scope or is killed by a signal (such as a cgroup OOM SIGKILL).
          const why = await scopedHandover(emulator.proc, scope, exe!);
          if (why !== undefined) {
            emulator.kill();
            if (this.usesCurrentScope) scopeFailed(why);
            emulator = await spawnEmulator(this.sdk, port, true, this.kvmCheck, undefined);
          }
        }
      } else {
        emulator = await spawnEmulator(this.sdk, port, true, this.kvmCheck, undefined);
      }
      await waitBooted(this.sdk, emulator.serial, emulator, BOOT_TIMEOUT, () => this.closed);
    } catch (e) {
      emulator?.kill();
      this.ports.delete(port);
      throw e;
    }
    if (this.closed) {
      emulator.kill();
      this.ports.delete(port);
      throw new Error("the node is stopping");
    }
    try {
      await pushServer(this.sdk, emulator.serial);
      emulator.pushed = true;
    } catch (e) {
      if (!this.closed) console.warn(`${emulator.serial}: scrcpy's server not pushed ahead; the session pushes it: ${(e as Error).message}`);
    }
    return emulator;
  }

  /** Pops the next live copy from `warmCopies`, dropping any that died while waiting. */
  private popWarm(): Emulator | undefined {
    for (let next = this.warmCopies.shift(); next; next = this.warmCopies.shift()) {
      if (next.alive()) return next;
      this.ports.delete(next.port);
    }
    return undefined;
  }

  /** A booted copy, or one booted now when none waits; the pool refills behind it. */
  async take(): Promise<Lent> {
    let emulator = this.popWarm();
    if (!emulator && this.warmBoot) {
      await this.warmBoot;
      emulator = this.popWarm();
    }
    emulator ??= await this.boot();
    this.refill();
    const lent = emulator;
    return {
      emulator: lent,
      release: () => {
        lent.kill();
        this.ports.delete(lent.port);
        if (!this.closed) this.refill();
      },
    };
  }

  /** Boots copies in the background until the pool holds its size, staying within `max`. */
  refill(): void {
    if (this.filling) return;
    this.filling = true;
    void (async () => {
      try {
        while (this.warmCopies.length < this.size && this.ports.size < this.max && !this.closed) {
          const step = this.boot().then(
            (emulator) => {
              if (this.closed) {
                emulator.kill();
                this.ports.delete(emulator.port);
                return;
              }
              this.warmCopies.push(emulator);
            },
            (e) => {
              if (!this.closed) console.warn(`emulator pool not refilled: ${(e as Error).message}`);
              throw e;
            },
          );
          this.warmBoot = step.catch(() => {});
          try {
            await step;
          } finally {
            this.warmBoot = undefined;
          }
        }
      } catch {
        // Logged above; stop refilling until the next take or release.
      } finally {
        this.filling = false;
      }
    })();
  }

  warm(): number {
    return this.warmCopies.length;
  }

  /** Kills every waiting copy. */
  drain(): void {
    this.closed = true;
    for (const emulator of this.warmCopies.splice(0)) {
      emulator.kill();
      this.ports.delete(emulator.port);
    }
  }
}

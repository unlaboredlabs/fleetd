// Starts, resizes, freezes and ends workspace machines on one server, each a Cloud Hypervisor process of its own.
// This is all a server's program needs of a machine, and it is the same on a rented server and on one of our own:
// it needs /dev/kvm and nothing else of the server's Linux. What a machine is inside is ./guest.
//
// A machine's memory is a fixed first part (BOOT_MB) and a part that grows and shrinks while it runs. Growing is
// done when asked. Shrinking takes the machine's own Linux moving things out of the way first, so `memoryMb` says
// what the machine really still holds: the asked size at once after a grow, and after a shrink the old one until
// the machine confirms the new.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chownSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect as dial, type Socket } from "node:net";
import { join } from "node:path";

/** What every machine starts with, and never goes below. */
export const BOOT_MB = 256;
/** The hypervisor's own steps: of the part of a machine's memory that can grow, and of what is given or taken at once. */
const GROW_STEP_MB = 128;
const BLOCK_MB = 2;
/** The port on which a machine says whether it is ready and what memory it holds (one line, then closes). */
export const STATUS_PORT = 1;
/** The port of the one stream between a machine and our service. */
export const LINK_PORT = 2;

/** A stream of bytes to a port of a machine. */
export type Stream = {
  write(bytes: Uint8Array): Promise<void>;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
  close(): void;
};

/** A machine's disks in the order it knows them by (./guest/machine.ts, ../programs.ts): vda to vde. */
export function disks(vm: Pick<VmStart, "name" | "rootImage" | "code" | "dataDisk" | "tools" | "programs">): string[] {
  // Without the fourth, the fifth would be taken for it.
  if (vm.programs && !vm.tools) throw new Error(`machine ${vm.name}: the programs' disk needs the tools' disk before it`);
  const fixed = (path: string) => `path=${path},readonly=on,image_type=raw`;
  return [fixed(vm.rootImage), fixed(vm.code), `path=${vm.dataDisk},image_type=raw`, ...(vm.tools ? [fixed(vm.tools)] : []), ...(vm.programs ? [fixed(vm.programs)] : [])];
}

export type VmStart = {
  /** 1 to 32 of a-z 0-9: the caller's own name for it on this server. */
  name: string;
  /** Paths of the pinned files (./image/pins.ts), of the machine's program, and of its disk. */
  hypervisor: string;
  kernel: string;
  rootImage: string;
  code: string;
  /** A file as big as the disk is to be: the machine makes its file system on first use and keeps it after. */
  dataDisk: string;
  memoryMb: number;
  /** The most `resize` is to give this machine: any number from `memoryMb` up. */
  maxMemoryMb: number;
  cpus: number;
  /**
   * fleetd's own tools for the machine's command boxes: one bundled file as `code` is (./code.ts), of the same commit.
   * Without it the boxes have none.
   */
  tools?: string;
  /**
   * The coding programs' downloads as the server's image holds them: one tar, each download under its SHA-256
   * (../programs.ts). The machine looks there before it asks a maker's address. Only with `tools`: the machine knows
   * its disks by their place, and this one is the fifth.
   */
  programs?: string;
  /** Its way out: a tap device that exists and is the caller's to wall in. Without one it has no network. */
  net?: { tap: string; address: string; gateway: string; dns: string[] };
};

export interface Vms {
  /** Resolves once the machine's program is ready. A machine that doesn't get there is ended, and this throws. */
  start(vm: VmStart): Promise<void>;
  /** In the hypervisor's blocks of 2 MB: a size between two is the lower one. Safe to ask again. */
  resize(name: string, memoryMb: number): Promise<void>;
  /** What the machine holds now. */
  memoryMb(name: string): Promise<number>;
  /** Once this resolves nothing in the machine runs, until `resume`. */
  pause(name: string): Promise<void>;
  resume(name: string): Promise<void>;
  /** Ends it and removes all of it but the caller's files. At any time, also twice or for a name that isn't there. */
  stop(name: string): Promise<void>;
  list(): Promise<{ name: string; paused: boolean }[]>;
  /** `over`: nobody waits for the stream any more. */
  connect(name: string, port: number, over?: AbortSignal): Promise<Stream>;
}

const NAME = /^[a-z0-9]{1,32}$/;
const READY_MS = 30_000;

/** What a machine answers on STATUS_PORT. */
export type Status = { ready: boolean; memoryMb: number };

/**
 * The machines of one server, kept in `dir`: a folder per machine with its sockets and its boot log. With `user`
 * the machines run as that user, not as the caller: then no machine shares a user with the server's own program.
 * A machine gets no environment and no open file of the caller's.
 */
export function vms(opts: { dir: string; user?: { uid: number; gid: number } }): Vms {
  const at = (name: string) => {
    if (!NAME.test(name)) throw new Error(`not a machine's name: ${name}`);
    return join(opts.dir, name);
  };
  const stopping = new Map<string, Promise<void>>();

  /** The hypervisor's process, if it still runs: the pid in its folder only counts while it is that very program. */
  const pid = (name: string): number | null => {
    try {
      const pid = Number(readFileSync(join(at(name), "pid"), "utf8"));
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(join(at(name), "api")) ? pid : null;
    } catch {
      return null;
    }
  };
  const ask = async (name: string, call: string, body?: unknown): Promise<unknown> => {
    const got = await fetch(`http://localhost/api/v1/${call}`, {
      unix: join(at(name), "api"),
      method: body === undefined && call.endsWith(".info") ? "GET" : "PUT",
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { "content-type": "application/json" },
    });
    const text = await got.text();
    if (!got.ok) throw new Error(`machine ${name}: ${call}: ${got.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const connect = (name: string, port: number, over?: AbortSignal): Promise<Stream> =>
    new Promise((resolve, reject) => {
      const socket = dial(join(at(name), "vsock"));
      let head = Buffer.alloc(0);
      const failed = (error: Error) => reject(error);
      const first = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf(10);
        if (end < 0) return;
        socket.off("data", first).off("error", failed).off("close", closed);
        if (!head.subarray(0, end).toString().startsWith("OK ")) {
          socket.destroy();
          return reject(new Error(`machine ${name}: nothing listens on port ${port}`));
        }
        socket.pause();
        if (end + 1 < head.length) socket.unshift(head.subarray(end + 1));
        resolve(stream(socket));
      };
      const closed = () => reject(new Error(`machine ${name}: nothing listens on port ${port}`));
      socket.on("data", first).on("error", failed).on("close", closed);
      over?.addEventListener("abort", () => socket.destroy(), { once: true });
      socket.write(`CONNECT ${port}\n`);
    });
  const status = async (name: string): Promise<Status> => {
    const stream = await connect(name, STATUS_PORT);
    let text = "";
    for await (const chunk of stream) text += Buffer.from(chunk).toString();
    return JSON.parse(text) as Status;
  };
  /** The size last asked for, as the hypervisor itself holds it (also while the machine is frozen), and its state. */
  const asked = async (name: string): Promise<{ mb: number; paused: boolean }> => {
    const info = (await ask(name, "vm.info")) as { state: string; config: { memory: { size: number; hotplugged_size?: number } } };
    return { mb: (info.config.memory.size + (info.config.memory.hotplugged_size ?? 0)) / 1048576, paused: info.state === "Paused" };
  };

  /**
   * Whether anything of a process still runs. A killed hypervisor stops being recognisable at once, but holds its
   * machine's disk until its last thread is through: a machine started on that disk before then is refused. A
   * thread that is still listed counts as running, whatever it says of itself. The first one stays listed, over
   * (Z or X after its name), for as long as nobody asks after it; a state that can't be read isn't taken for that.
   */
  const runs = (process: number): boolean => {
    try {
      if (readdirSync(`/proc/${process}/task`).length > 1) return true;
      const stat = readFileSync(`/proc/${process}/stat`, "utf8");
      return !["Z", "X"].includes(stat.charAt(stat.lastIndexOf(")") + 2));
    } catch {
      return false;
    }
  };

  const stop = (name: string): Promise<void> => {
    const dir = at(name);
    let going = stopping.get(name);
    if (going) return going;
    going = (async () => {
      const process = pid(name);
      if (process !== null) {
        try {
          globalThis.process.kill(process, "SIGKILL");
        } catch {}
        while (runs(process)) await Bun.sleep(10);
      }
      rmSync(dir, { recursive: true, force: true });
    })().finally(() => stopping.delete(name));
    stopping.set(name, going);
    return going;
  };

  return {
    connect,
    stop,
    async start(vm) {
      const dir = at(vm.name);
      if (vm.memoryMb < BOOT_MB || vm.maxMemoryMb < vm.memoryMb) throw new Error(`machine ${vm.name}: memory below ${BOOT_MB} MB or above its most`);
      if (existsSync(dir)) throw new Error(`machine ${vm.name} is there already`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (opts.user) chownSync(dir, opts.user.uid, opts.user.gid);
      const net = vm.net ? ` fleetd.net=${vm.net.address},${vm.net.gateway},${vm.net.dns.join("+")}` : "";
      // The same network card address for a name each time, in the range that is nobody's product.
      const mac = [2, ...createHash("sha256").update(vm.name).digest().subarray(0, 5)].map((byte) => byte.toString(16).padStart(2, "0")).join(":");
      // The hypervisor takes the part that can grow in whole steps of its own: up to the next, which costs nothing unused.
      const more = Math.ceil((vm.maxMemoryMb - BOOT_MB) / GROW_STEP_MB) * GROW_STEP_MB;
      const argv = [
        ...[vm.hypervisor, "--api-socket", `path=${join(dir, "api")}`, "--kernel", vm.kernel],
        ...["--cmdline", `console=ttyS0 root=/dev/vda ro rootfstype=squashfs quiet memhp_default_state=online memory_hotplug.online_policy=auto-movable${net} init=/fleetd/init`],
        ...["--cpus", `boot=${vm.cpus}`],
        ...["--memory", more > 0 ? `size=${BOOT_MB}M,hotplug_method=virtio-mem,hotplug_size=${more}M` : `size=${BOOT_MB}M`],
        // Pages the machine has freed go back to the server without anyone asking.
        ...["--balloon", "size=0,free_page_reporting=on"],
        ...["--disk", ...disks(vm)],
        ...["--vsock", `cid=3,socket=${join(dir, "vsock")}`],
        ...(vm.net ? ["--net", `tap=${vm.net.tap},mac=${mac}`] : []),
        ...["--serial", `file=${join(dir, "console")}`, "--console", "off"],
      ];
      const as = opts.user ? ["setpriv", `--reuid=${opts.user.uid}`, `--regid=${opts.user.gid}`, "--clear-groups", "--"] : [];
      // What the hypervisor itself says goes beside the machine's boot log: the two are all a failed start leaves.
      const said = openSync(join(dir, "hypervisor"), "a", 0o600);
      const child = spawn([...as, ...argv][0]!, [...as, ...argv].slice(1), { detached: true, stdio: ["ignore", said, said], env: {} });
      closeSync(said);
      child.on("error", () => {});
      // A process just started doesn't show its command line yet, so the pid in the folder isn't recognised as this
      // machine's for a moment: whether a new one is gone, only the process itself says.
      let ended = false;
      child.on("exit", () => (ended = true));
      child.unref();
      if (child.pid === undefined) {
        await stop(vm.name);
        throw new Error(`machine ${vm.name}: the hypervisor did not start`);
      }
      writeFileSync(join(dir, "pid"), String(child.pid));
      const until = Date.now() + READY_MS;
      for (;;) {
        const ready = await status(vm.name).then((now) => now.ready, () => false);
        if (ready) break;
        if (ended || !existsSync(dir) || Date.now() > until || stopping.has(vm.name)) {
          const log = (await Promise.all(["hypervisor", "console"].map((file) => Bun.file(join(dir, file)).text().catch(() => "")))).join("\n");
          child.kill("SIGKILL");
          while (!ended && runs(child.pid)) await Bun.sleep(10);
          await stop(vm.name);
          throw new Error(`machine ${vm.name} did not get ready: ${log.trim().split("\n").slice(-12).join("\n") || "no word from it"}`);
        }
        await Bun.sleep(20);
      }
      // One that can't be given its memory isn't the machine asked for: it goes, like one that didn't get ready.
      if (vm.memoryMb > BOOT_MB) {
        await this.resize(vm.name, vm.memoryMb).catch(async (error: Error) => {
          await stop(vm.name);
          throw error;
        });
      }
    },
    async resize(name, memoryMb) {
      if (memoryMb < BOOT_MB) throw new Error(`machine ${name}: no machine goes below ${BOOT_MB} MB`);
      // Memory comes in blocks: a size between two is the lower one. Asked again for what it was asked, the
      // hypervisor refuses, and whoever asks can't know its last ask arrived: so that is done, with nothing asked.
      const mb = memoryMb - ((memoryMb - BOOT_MB) % BLOCK_MB);
      if ((await asked(name)).mb !== mb) await ask(name, "vm.resize", { desired_ram: mb * 1048576 });
    },
    async memoryMb(name) {
      const want = await asked(name);
      const held = join(at(name), "held");
      // A frozen machine answers nothing, and changes nothing: it holds what it held.
      const has = want.paused ? Number(readFileSync(held, "utf8")) : (await status(name)).memoryMb;
      writeFileSync(held, String(Math.max(want.mb, has)));
      return Math.max(want.mb, has);
    },
    async pause(name) {
      await this.memoryMb(name);
      await ask(name, "vm.pause");
    },
    async resume(name) {
      await ask(name, "vm.resume");
    },
    async list() {
      const all: { name: string; paused: boolean }[] = [];
      // By name: the folder's own order differs from disk to disk.
      for (const name of existsSync(opts.dir) ? readdirSync(opts.dir).sort() : []) {
        if (!NAME.test(name) || pid(name) === null) continue;
        const info = (await ask(name, "vm.info").catch(() => null)) as { state: string } | null;
        if (info) all.push({ name, paused: info.state === "Paused" });
      }
      return all;
    },
  };
}

function stream(socket: Socket): Stream {
  socket.on("error", () => {});
  return {
    write: (bytes) => new Promise((resolve, reject) => socket.write(bytes, (error) => (error ? reject(error) : resolve()))),
    close: () => void socket.destroy(),
    [Symbol.asyncIterator]: () => socket[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>,
  };
}

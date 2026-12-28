// What a server does with the service's orders (../../shared/managed/server.ts): it runs workspaces' virtual machines,
// each on a permit, and reports what it has. A server is only room: it knows no supplier and no size of its own
// beyond what its kernel tells it, and holds machines of as many workspaces as fit.
//
// An order only changes what is wanted of a machine: that it is there, its memory, how long its permit lasts, that it
// is to go. One loop per part then does the next thing that is missing, one at a time, until nothing is. So an order
// that comes twice or late finds nothing left to do, and a program that was killed goes on from what it kept
// (./kept.ts) and what still runs.
//
// The permit is what keeps a workspace from running on two servers. Its end counts on a clock that never jumps and
// goes on while the server sleeps. A machine past it is frozen, link or no link, and one that isn't known to be
// frozen FREEZE_WITHIN_MS after it is stopped: the service starts another only REPLACE_AFTER_MS after it last sent a
// run, which is later than both. That stop waits for nothing else, not for the loop, an order or a start of this
// program, and is tried again until it is done.
import { createHash } from "node:crypto";
import { PERMIT_MS, REPORT_EVERY_MS, type Poolward, type RefusedRun, type Report, type Run, type Serverward, type Vm } from "../../shared/managed/server.ts";
import { PROTOCOL } from "../../shared/managed/wire.ts";
import { type Kept, type KeptVm, load, save } from "./kept.ts";
import type { Vms, VmStart } from "./vms.ts";

/** How often it looks at the permits. */
export const TICK_MS = 250;
/** A machine that isn't frozen this long after its permit's end is stopped. */
export const FREEZE_WITHIN_MS = 5_000;
/** With no link and no order for this long, the server switches itself off: one that was forgotten can't cost on. */
export const QUIET_MS = 10 * 60_000;
/** Memory that is never given to machines: the server's own Linux and this program. Not measured yet. */
export const HOST_MB = 384;
/** What one machine takes beside its own memory, for its hypervisor. Not measured yet. */
export const VM_MB = 24;
/** A call to ../vm that hasn't answered by then has failed. */
const CALL_MS = 20_000;
/** A machine gets the server's processors, up to this many: they are shared, memory is what is reserved. */
const MOST_CPUS = 8;
const AGAIN_MS = 1_000;

/** Milliseconds that never jump and go on while the server sleeps, and which start of the server they count from. */
export interface Clock {
  readonly boot: string;
  now(): number;
}

/** What the server has, as its kernel says it now. */
export type Room = { memoryMb: number; availableMb: number; cpus: number; freeCpus: number; diskGb: number };

/** Where each part's own disk is. It outlives the machine as a cache, and is never the only copy of anything. */
export interface Disks {
  /** The part's disk, made empty when there is none. */
  path(part: string): Promise<string>;
  /** Removes disks of parts that aren't in `busy`, the longest unused first, while the space is needed. */
  spare(busy: Set<string>): void;
}

export type Options = {
  vms: Vms;
  clock: Clock;
  /** The file of ./kept.ts. */
  kept: string;
  room: () => Room;
  /** The pinned files every machine starts from, fetched when they aren't there (./files.ts). */
  files: () => Promise<Pick<VmStart, "hypervisor" | "kernel" | "rootImage" | "code">>;
  disks: Disks;
  powerOff: (why: string) => void;
  log: (line: string) => void;
};

type Machine = KeptVm & {
  /** What ../vm was last asked for. Not kept: a program that starts again asks again. */
  askedMb?: number;
  /** Not before then: the next look at its memory, or the next try to resize or stop it. */
  again?: number;
  /** Ends the wait of a start that got no further than the files. */
  dropped?: () => void;
};

export const partOf = (vm: Pick<Vm, "workspace" | "part">): string => `${vm.workspace}/${vm.part}`;
const label = (vm: Vm): string => `${partOf(vm)}#${vm.number}`;
/** What ../vm knows a machine by: short enough for a socket's path, and the same after a restart. */
const nameOf = (vm: Vm): string => `v${createHash("sha256").update(label(vm)).digest("hex").slice(0, 24)}`;
const reserved = (vm: Machine): number => Math.max(vm.wantMb, vm.holdsMb) + VM_MB;
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function within<T>(call: Promise<T>): Promise<T> {
  let timer: Timer;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${CALL_MS / 1000} s`)), CALL_MS)));
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

export class Server {
  readonly #o: Options;
  #kept!: Kept;
  /** By part: the machine that is to run, and older ones on their way out. */
  readonly #parts = new Map<string, Machine[]>();
  /** The server's id, as the link that is open names it. */
  #id = "";
  #send: ((message: Poolward) => void) | undefined;
  #dirty = false;
  #telling = false;
  #round = -Infinity;
  #off = false;
  readonly #working = new Set<string>();
  readonly #more = new Set<string>();

  constructor(options: Options) {
    this.#o = options;
  }

  /** Takes back what a program before this one left, and waits for nothing: every machine it kept goes on by its
   * permit from this moment. One that was starting or ending is stopped, and stays listed until that is done. What
   * runs without anybody answering for it, and what died meanwhile, the first look finds (`#look`). */
  start(): void {
    const { clock, log } = this.#o;
    this.#kept = load(this.#o.kept, clock.boot) ?? { boot: clock.boot, n: Date.now(), reports: [], order: 0, heard: clock.now(), newest: {}, vms: [] };
    let over = 0;
    for (const vm of this.#kept.vms as Machine[]) {
      // One that was starting when the program died never said it was ready.
      if (vm.state === "starting") vm.state = "ending";
      if (vm.state === "ending") over += 1;
      this.#parts.set(partOf(vm), [...(this.#parts.get(partOf(vm)) ?? []), vm]);
    }
    if (this.#kept.vms.length) log(`started again: ${this.#kept.vms.length - over} machines taken back, ${over} to stop`);
    this.#dirty = true;
    this.tick();
  }

  /** The link is open: the first word on it is a report. */
  opened(server: string, send: (message: Poolward) => void): void {
    this.#id = server;
    this.#send = send;
    this.#report();
  }

  closed(): void {
    this.#send = undefined;
    this.#kept.heard = this.#o.clock.now();
  }

  order(m: Serverward): void {
    const kept = this.#kept;
    if (m.order <= kept.order) return;
    kept.order = m.order;
    kept.heard = this.#o.clock.now();
    this.#dirty = true;
    const part = partOf(m);
    const newest = kept.newest[part] ?? { number: 0, ended: false };
    if (m.t === "end") {
      if (m.number >= newest.number) kept.newest[part] = { number: m.number, ended: true };
      this.#end(part, m.number);
    } else {
      const refused = this.#run(m, part, newest);
      if (refused) this.#send?.({ t: "refused", why: refused, workspace: m.workspace, part: m.part, number: m.number, order: m.order });
    }
    void this.#work(part);
  }

  /** Every TICK_MS. */
  tick(): void {
    const now = this.#o.clock.now();
    for (const vm of this.#all()) {
      if (!vm.runs || now < vm.until + FREEZE_WITHIN_MS) continue;
      if (vm.state !== "ending") {
        this.#o.log(`${label(vm)} wasn't frozen in time after its permit: stopped`);
        this.#ending(vm);
        this.#flush();
      }
      // Not through the part's loop, which may be what holds it up.
      if (now >= (vm.again ?? 0)) void this.#stop(partOf(vm), vm);
    }
    for (const part of this.#parts.keys()) void this.#work(part);
    if (this.#send) this.#kept.heard = now;
    else if (now - this.#kept.heard >= QUIET_MS && !this.#off) {
      this.#off = true;
      this.#o.powerOff("no link and no order for ten minutes");
    }
    if (now - this.#round >= REPORT_EVERY_MS) {
      this.#round = now;
      void this.#look().then(() => this.#report());
    }
    this.#flush();
  }

  // ---- What an order changes

  #run(m: Run, part: string, newest: { number: number; ended: boolean }): RefusedRun["why"] | undefined {
    if (m.number < newest.number || (m.number === newest.number && newest.ended)) return "number";
    this.#kept.newest[part] = { number: m.number, ended: false };
    this.#end(part, m.number - 1);
    const sent = this.#kept.reports.find(([n]) => n === m.report)?.[1];
    if (sent === undefined || this.#o.clock.now() >= sent + PERMIT_MS) return "permit";
    const vm = this.#parts.get(part)?.find((vm) => vm.number === m.number);
    // One that is being stopped, its permit long over: the report shows it going, and the service orders again.
    if (vm?.state === "ending") return;
    const more = m.memoryMb + VM_MB - (vm ? reserved(vm) : 0);
    if (more > 0 && more > this.#free().memoryMb) return "room";
    if (vm) {
      if (vm.wantMb !== m.memoryMb) vm.again = 0;
      vm.wantMb = m.memoryMb;
      vm.until = Math.max(vm.until, sent + PERMIT_MS);
      return;
    }
    const { workspace, number } = m;
    const made: Machine = { workspace, part: m.part, number, name: nameOf(m), state: "starting", runs: true, wantMb: m.memoryMb, hasMb: m.memoryMb, holdsMb: m.memoryMb, until: sent + PERMIT_MS };
    this.#parts.set(part, [...(this.#parts.get(part) ?? []), made]);
    this.#changed();
  }

  #end(part: string, upTo: number): void {
    for (const vm of this.#parts.get(part) ?? []) if (vm.number <= upTo && vm.state !== "ending") this.#ending(vm);
  }

  #ending(vm: Machine): void {
    vm.state = "ending";
    vm.again = undefined;
    vm.dropped?.();
    this.#changed();
  }

  // ---- Doing what is missing

  async #work(part: string): Promise<void> {
    if (this.#working.has(part)) return void this.#more.add(part);
    this.#working.add(part);
    try {
      do {
        this.#more.delete(part);
        for (let step = this.#next(part); step; step = this.#next(part)) {
          this.#flush();
          await step();
        }
      } while (this.#more.has(part));
    } finally {
      this.#working.delete(part);
    }
  }

  /** The next thing to do for a part. Each one changes what it was chosen by, so it isn't chosen again for nothing. */
  #next(part: string): (() => Promise<void>) | undefined {
    const vms = this.#parts.get(part) ?? [];
    const now = this.#o.clock.now();
    // An older one goes before a newer one starts: they share the part's disk.
    const ending = vms.find((vm) => vm.state === "ending");
    if (ending) return now >= (ending.again ?? 0) ? () => this.#stop(part, ending) : undefined;
    const vm = vms[0];
    if (!vm) return;
    if (vm.state === "starting") return () => this.#start(part, vm);
    if (vm.state === "ready" && now >= vm.until) return () => this.#turn(vm, "frozen");
    if (vm.state === "frozen" && now < vm.until) return () => this.#turn(vm, "ready");
    // One that was let go on and never said it did.
    if (vm.state === "frozen" && vm.runs) return () => this.#turn(vm, "frozen");
    // A resize that failed is tried again, and a memory that isn't what was asked yet is read again, a moment later.
    if (vm.state !== "ready" || now < (vm.again ?? 0)) return;
    if (vm.askedMb !== vm.wantMb) return () => this.#resize(vm);
    if (vm.hasMb !== vm.wantMb || vm.holdsMb !== vm.wantMb) return () => this.#measure(vm);
  }

  async #start(part: string, vm: Machine): Promise<void> {
    const memoryMb = vm.wantMb;
    // An end doesn't wait for the files or for the start: the stop that follows it wins over both.
    const dropped = new Promise<undefined>((done) => (vm.dropped = () => done(undefined)));
    try {
      const got = await Promise.race([Promise.all([this.#o.files(), this.#o.disks.path(part)]), dropped]);
      if (!got || vm.state !== "starting") return;
      const [files, dataDisk] = got;
      const room = this.#o.room();
      vm.askedMb = memoryMb;
      await Promise.race([within(this.#o.vms.start({ name: vm.name, ...files, dataDisk, memoryMb, maxMemoryMb: Math.max(memoryMb, room.memoryMb - HOST_MB), cpus: Math.min(room.cpus, MOST_CPUS) })), dropped]);
      if (vm.state !== "starting") return;
      vm.state = "ready";
      vm.hasMb = memoryMb;
      vm.holdsMb = memoryMb;
      this.#changed();
    } catch (e) {
      // The stop clears what the start left. The report then lacks it, and the service orders again.
      this.#o.log(`${label(vm)} didn't start: ${why(e)}`);
      if (vm.state === "starting") this.#ending(vm);
    }
  }

  /** Freezes one whose permit ran out, or lets one go on that has a new one. One that does neither is stopped. A
   * machine counts as running from before it is let go on until its freezing is confirmed. */
  async #turn(vm: Machine, to: "frozen" | "ready"): Promise<void> {
    const from = vm.state;
    try {
      if (to === "ready") {
        vm.runs = true;
        this.#dirty = true;
        this.#flush();
      }
      await within(to === "frozen" ? this.#o.vms.pause(vm.name) : this.#o.vms.resume(vm.name));
      if (to === "frozen") {
        vm.runs = false;
        this.#dirty = true;
      }
      if (vm.state !== from) return;
      vm.state = to;
      this.#changed();
    } catch (e) {
      this.#o.log(`${label(vm)} isn't ${to}: ${why(e)}`);
      if (vm.state === from) this.#ending(vm);
    }
  }

  /** What it may hold is reserved from before it is asked to grow until a reading says it holds less. */
  async #resize(vm: Machine): Promise<void> {
    const memoryMb = vm.wantMb;
    if (memoryMb > vm.holdsMb) {
      vm.holdsMb = memoryMb;
      this.#changed();
    }
    this.#flush();
    try {
      await within(this.#o.vms.resize(vm.name, memoryMb));
      vm.askedMb = memoryMb;
      vm.again = 0;
    } catch (e) {
      this.#o.log(`${label(vm)} isn't resized: ${why(e)}`);
      vm.again = this.#o.clock.now() + AGAIN_MS;
    }
  }

  /** Only what is confirmed counts: a shrink frees its memory here, and nowhere before. */
  async #measure(vm: Machine): Promise<void> {
    vm.again = this.#o.clock.now() + AGAIN_MS;
    const asked = vm.askedMb ?? vm.wantMb;
    const has = await within(this.#o.vms.memoryMb(vm.name)).catch(() => undefined);
    if (has === undefined) return;
    const holds = Math.max(has, asked);
    if (has === vm.hasMb && holds === vm.holdsMb) return;
    vm.hasMb = has;
    vm.holdsMb = holds;
    this.#changed();
  }

  /** Also called beside the part's loop, when a permit is long over. */
  async #stop(part: string, vm: Machine): Promise<void> {
    vm.again = this.#o.clock.now() + AGAIN_MS;
    try {
      await within(this.#o.vms.stop(vm.name));
      this.#gone(part, vm);
    } catch (e) {
      this.#o.log(`${label(vm)} isn't stopped: ${why(e)}`);
      vm.again = this.#o.clock.now() + AGAIN_MS;
    }
  }

  #gone(part: string, vm: Machine): void {
    const all = this.#parts.get(part) ?? [];
    if (!all.includes(vm)) return;
    const rest = all.filter((other) => other !== vm);
    if (rest.length) this.#parts.set(part, rest);
    else this.#parts.delete(part);
    this.#changed();
  }

  /** What died by itself is no longer reported, and what runs without anybody answering for it is stopped. */
  async #look(): Promise<void> {
    const before = new Map([...this.#all()].map((vm) => [vm, vm.state]));
    const running = await within(this.#o.vms.list()).catch((e) => void this.#o.log(`can't list the machines: ${why(e)}`));
    if (!running) return;
    const names = new Map(running.map((vm) => [vm.name, vm]));
    // One that went while the list was read was answered for.
    const known = new Set([...before.keys()].map((vm) => vm.name));
    for (const vm of this.#all()) {
      known.add(vm.name);
      if (before.get(vm) !== vm.state || (vm.state !== "ready" && vm.state !== "frozen")) continue;
      const runs = names.get(vm.name);
      if (!runs) {
        this.#o.log(`${label(vm)} is gone by itself`);
        this.#gone(partOf(vm), vm);
      } else if (vm.state === "ready" && runs.paused) {
        // A program before this one froze it and died before it could keep that.
        vm.state = "frozen";
        vm.runs = false;
        this.#changed();
      }
    }
    for (const name of names.keys()) if (!known.has(name)) this.#o.vms.stop(name).catch(() => {});
    this.#o.disks.spare(new Set(this.#parts.keys()));
  }

  // ---- Telling

  *#all(): Generator<Machine> {
    for (const vms of this.#parts.values()) yield* vms;
  }

  /** True free room: what isn't reserved for a machine, and never more than the kernel can really give. */
  #free(): Report["free"] {
    const room = this.#o.room();
    let taken = HOST_MB;
    for (const vm of this.#all()) taken += reserved(vm);
    return { memoryMb: Math.max(0, Math.floor(Math.min(room.memoryMb - taken, room.availableMb))), cpus: room.freeCpus, diskGb: room.diskGb };
  }

  /** A machine changed: one report for all that changed in this moment. */
  #changed(): void {
    this.#dirty = true;
    if (this.#telling) return;
    this.#telling = true;
    queueMicrotask(() => {
      this.#telling = false;
      this.#report();
    });
  }

  #report(): void {
    if (!this.#send) return;
    const kept = this.#kept;
    const now = this.#o.clock.now();
    kept.n += 1;
    kept.reports = [...kept.reports.filter(([, sent]) => now < sent + PERMIT_MS), [kept.n, now]];
    kept.heard = now;
    this.#dirty = true;
    this.#flush();
    const vms = [...this.#all()].map(({ workspace, part, number, hasMb, state }) => ({ workspace, part, number, memoryMb: hasMb, state }));
    this.#send({ t: "report", protocol: PROTOCOL, server: this.#id, n: kept.n, order: kept.order, free: this.#free(), vms });
  }

  /** Writes what changed. Before anything is done to a machine and before a report leaves; a longer permit alone
   * waits for the next tick, since one lost with the program only freezes its machine sooner. */
  #flush(): void {
    if (!this.#dirty) return;
    this.#dirty = false;
    this.#kept.vms = [...this.#all()].map(({ askedMb: _, again: __, dropped: ___, ...vm }) => vm);
    save(this.#o.kept, this.#kept);
  }
}

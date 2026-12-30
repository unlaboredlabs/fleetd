// What a server does with the service's orders (../../shared/managed/server.ts): it runs workspaces' virtual machines,
// each on a permit, and reports what it has. A server is only room: it knows no supplier and no size of its own
// beyond what its kernel tells it, and holds machines of as many workspaces as fit.
//
// An order only changes what is wanted of a machine: that it is there, its memory, how long its permit lasts, that it
// is to go. One queue per part then does the next thing that is missing, one at a time, until nothing is. So an order
// that comes twice or late finds nothing left to do, and a program that was killed goes on from what it kept
// (./kept.ts) and what still runs.
//
// Four rules keep that true when the part that runs the machines (../vm) answers late, not at all, or for a machine
// that is no longer meant:
// 1. Every start of a machine has a name of its own, kept before it is used and never used again. So a call that
//    lands late can only reach the machine it was made for.
// 2. All that is done to a machine goes through its part's queue, in order: start, freeze, go on, resize, stop. What a
//    list says of a machine counts only if nothing was done to that machine since the list was asked for.
// 3. A machine's memory counts as the most it was asked to have since a reading confirmed a size, from before it is
//    asked. It counts as less only by a reading taken after the last size was accepted; a resize that failed or got
//    no answer is sent again.
// 4. A program that starts takes no order before one list has come whole, and has no room to give while a machine it
//    doesn't know isn't stopped for certain, whether its kept file is there or not.
//
// The permit is what keeps a workspace from running on two servers. Its end counts on a clock that never jumps and
// goes on while the server sleeps. A machine past it is frozen, link or no link, and one that isn't known to be
// frozen FREEZE_WITHIN_MS after it is stopped: the service starts another only REPLACE_AFTER_MS after it last sent a
// run, which is later than both. Nothing holds that up: a call that is still out for the machine is given up, and the
// stop is tried again until it is done. The permits are looked at all along, whatever else waits.
//
// A server that is rented also has a time to stay: when it is over, it ends its machines and switches itself off,
// so one that nobody reaches any more costs nothing on. That time is the only thing that turns a server off, but for
// the service saying it no longer knows it (./link.ts).
import { randomBytes } from "node:crypto";
import { PERMIT_MS, REPORT_EVERY_MS, SAID_CHARS, SAID_MS, type Poolward, type RefusedRun, type Report, type Run, type Serverward, type Vm } from "../../shared/managed/server.ts";
import { PROTOCOL } from "../../shared/managed/wire.ts";
import { type Kept, type KeptVm, load, save } from "./kept.ts";
import type { Nets } from "./net.ts";
import type { Vms, VmStart } from "../vm/hypervisor.ts";

/** How often it looks at the permits. */
export const TICK_MS = 250;
/** A machine that isn't frozen this long after its permit's end is stopped. */
export const FREEZE_WITHIN_MS = 5_000;
/** Its time to stay over, a server ends its machines and switches itself off once they are gone, or after this long. */
export const LEAVE_WITHIN_MS = 20_000;
/** Memory that is never given to machines: the server's own Linux and this program. Not measured yet. */
export const HOST_MB = 384;
/** What a machine's hypervisor takes of the machine's memory: an order's memory is all a machine takes on the server,
 * so the machine itself gets this much less. Not measured yet. */
export const VM_MB = 24;
/** A call to ../vm that hasn't answered by then has failed. A stop or a list is tried again sooner. */
const CALL_MS = 20_000;
const SOON_MS = 5_000;
/** A start gets longer: it waits for the machine to say it is ready and gives up by itself after 30 s, with what the
 * machine said last (../vm/hypervisor.ts). Cut short before that, a machine that never got ready would leave no reason.
 * The pinned files get no time of ours at all: a download fails by itself once nothing comes (./files.ts), and one
 * that is slow but coming is no reason to lose the machine. */
export const START_MS = 45_000;
/** A machine gets the server's processors, up to this many: they are shared, memory is what is reserved. */
const MOST_CPUS = 8;
const AGAIN_MS = 1_000;

/** Milliseconds that never jump and go on while the server sleeps, and which start of the server they count from. */
export interface Clock {
  readonly boot: string;
  now(): number;
}

/** What the server has, as its kernel says it now. */
export type Room = { memoryMb: number; availableMb: number; cpus: number; freeCpus: number };

/** Where each part's own disk is. It outlives the machine as a cache, and is never the only copy of anything. */
export interface Disks {
  /** The part's disk, made empty when there is none. */
  path(part: string, busy: Set<string>): Promise<string>;
  readonly sizeGb: number;
  /** Uncommitted GiB including idle caches, zero when another whole disk won't fit. */
  free(busy: Set<string>): number;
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
  files: () => Promise<Pick<VmStart, "hypervisor" | "kernel" | "rootImage" | "code" | "tools" | "programs">>;
  disks: Disks;
  /** Until when it stays, on its clock, as it was joined: FIRST_STAY_MS after its start, the time the joining line
   * gave, or null for a server of our own, which has none. A `stay` order gives another. */
  stay: number | null;
  nets: Nets;
  /** Joins a ready machine's own stream to the service (./vmlink.ts); what it returns ends that. */
  linked: (vm: Vm, name: string) => () => void;
  powerOff: (why: string) => void;
  log: (line: string) => void;
};

/** A call that is out, and until when it is waited for, on the server's clock. */
type Out = { until: number; fail: (e: Error) => void };

type Machine = KeptVm & {
  /** The size ../vm last accepted, if nothing was asked of it since. Not kept: a program that starts again asks again. */
  sentMb?: number;
  /** Not before then: the next look at its memory, or the next try to resize or stop it. */
  again?: number;
  /** The call that is out for it. */
  out?: Out;
  /** The count at which the last call ended that changes what a list says of it: whether it is there, and frozen.
   * Without end while one is out. */
  acted?: number;
  /** Ends its stream to the service. Not kept: a program that starts again joins it again. */
  unlink?: () => void;
};

export const partOf = (vm: Pick<Vm, "workspace" | "part">): string => `${vm.workspace}/${vm.part}`;
const label = (vm: Vm): string => `${partOf(vm)}#${vm.number}`;
/** What ../vm knows one start of a machine by: short enough for a socket's path, and never the same twice. */
const newName = (): string => `v${randomBytes(12).toString("hex")}`;
const reserved = (vm: Machine): number => Math.max(vm.wantMb, vm.holdsMb);
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A call that was given up for its time. */
const LATE = "no answer in time";
/** The most machines a report says something of: the newest. */
const MOST_SAID = 32;
/** As it goes to the service: one line, of an address only whose it is, never its path or what follows, and no longer
 * than allowed. */
const plain = (text: string): string =>
  text
    .replace(/\p{Cc}+/gu, " ")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/?#]+)\S*/gi, "$1")
    .slice(0, SAID_CHARS);
/** Why a call is given up when its machine is to go. */
const ENDED = new Error("it is to end");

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
  /** Since when it is leaving: its time to stay was over. */
  #left: number | undefined;
  #off = false;
  readonly #working = new Set<string>();
  readonly #more = new Set<string>();
  /** Every call that is out, and a count that goes up when one for a machine begins or ends. */
  readonly #outs = new Set<Out>();
  #count = 0;
  /** One list has come whole since this program started, and the orders that came before it did. */
  #listed = false;
  readonly #early: Serverward[] = [];
  /** No machine it doesn't know is left, by the last list. */
  #sure = false;
  #looking = false;
  #looked = -Infinity;
  /** What there is to say of a machine, and since when (`Report.said`). */
  #said = new Map<string, { vm: Vm; why: string; at: number }>();
  /** The machines whose start waits for the pinned files, and the last reason one of those didn't come. */
  #fetching = new Set<Machine>();
  #missing: { why: string; at: number } | undefined;
  /** The walls as they were last put up: a machine starts behind them or not at all. */
  #walled: Promise<void> = Promise.resolve();

  constructor(options: Options) {
    this.#o = options;
  }

  /** Takes back what a program before this one left, and waits for nothing: every machine it kept goes on by its
   * permit from this moment. One that was starting or ending is stopped, and stays listed until that is done. What
   * runs without anybody answering for it, and what died meanwhile, the first look finds (`#look`): until it has,
   * orders wait, and until nothing unknown is left there is no room. */
  start(): void {
    const { clock, nets, log } = this.#o;
    this.#kept = load(this.#o.kept, clock.boot) ?? { boot: clock.boot, n: Date.now(), reports: [], order: 0, stay: this.#o.stay, newest: {}, vms: [] };
    // A machine that still runs has its walls back, and none starts without them.
    this.#walled = nets.walls();
    this.#walled.catch((e) => log(`the machines' walls aren't up: ${why(e)}`));
    // Fetched as the program starts, not when the first machine is asked for. What fails is tried again then.
    this.#o.files().catch((e) => log(`the machines' files aren't here: ${why(e)}`));
    let over = 0;
    for (const vm of this.#kept.vms as Machine[]) {
      // One that was starting when the program died never said it was ready.
      if (vm.state === "starting") vm.state = "ending";
      if (vm.state === "ending") over += 1;
      else vm.unlink = this.#o.linked(vm, vm.name);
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
  }

  /** A pinned file didn't come and is asked for again (./files.ts): the machines that wait for it say so. */
  missing(why: string): void {
    this.#o.log(`a file isn't here: ${why}`);
    this.#missing = { why, at: this.#o.clock.now() };
    if (this.#fetching.size) this.#changed();
  }

  order(m: Serverward): void {
    if (this.#left !== undefined) return;
    if (!this.#listed) return void this.#early.push(m);
    const kept = this.#kept;
    if (m.order <= kept.order) return;
    kept.order = m.order;
    this.#dirty = true;
    if (m.t === "stay") {
      // Counted from when its report was sent, like a permit. Of a report that isn't known any more it says nothing.
      const sent = kept.reports.find(([n]) => n === m.report)?.[1];
      if (sent !== undefined) kept.stay = sent + m.forMs;
      return;
    }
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
    for (const out of this.#outs) if (now >= out.until) out.fail(new Error(LATE));
    for (const vm of this.#all()) {
      if (!vm.runs || vm.state === "ending" || now < vm.until + FREEZE_WITHIN_MS) continue;
      this.#o.log(`${label(vm)} wasn't frozen in time after its permit: stopped`);
      this.#ending(vm);
    }
    if (this.#kept.stay !== null && now >= this.#kept.stay) this.#leave(now);
    for (const part of this.#parts.keys()) void this.#work(part);
    if (now - this.#looked >= (this.#sure ? REPORT_EVERY_MS : AGAIN_MS)) {
      this.#looked = now;
      void this.#look();
    }
    if (now - this.#round >= REPORT_EVERY_MS) {
      this.#round = now;
      this.#report();
    }
    this.#flush();
  }

  /** Its time to stay is over, whatever runs and whether the link is open: no order is taken any more, every machine
   * is ended, and the power goes once none is left, or after LEAVE_WITHIN_MS. */
  #leave(now: number): void {
    if (this.#left === undefined) {
      this.#left = now;
      this.#o.log("its time to stay is over: ending its machines");
      for (const vm of this.#all()) this.#ending(vm);
    }
    if (this.#off || (this.#all().next().done !== true && now < this.#left + LEAVE_WITHIN_MS)) return;
    this.#off = true;
    this.#o.powerOff("its time to stay is over");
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
    const more = m.memoryMb - (vm ? reserved(vm) : 0);
    if (more > 0) {
      const free = this.#free();
      if (more > free.memoryMb || (!this.#parts.has(part) && !free.diskGb)) return "room";
    }
    if (vm) {
      if (vm.wantMb !== m.memoryMb) vm.again = 0;
      vm.wantMb = m.memoryMb;
      vm.until = Math.max(vm.until, sent + PERMIT_MS);
      return;
    }
    const { workspace, number } = m;
    const made: Machine = { workspace, part: m.part, number, name: newName(), state: "starting", runs: true, wantMb: m.memoryMb, hasMb: m.memoryMb, holdsMb: m.memoryMb, until: sent + PERMIT_MS };
    this.#parts.set(part, [...(this.#parts.get(part) ?? []), made]);
    this.#changed();
  }

  #unlink(vm: Machine): void {
    vm.unlink?.();
    vm.unlink = undefined;
  }

  #end(part: string, upTo: number): void {
    for (const vm of this.#parts.get(part) ?? []) if (vm.number <= upTo && vm.state !== "ending") this.#ending(vm);
  }

  /** The stop is next in its queue: what is still out for it is waited for no longer. */
  #ending(vm: Machine): void {
    vm.state = "ending";
    vm.again = undefined;
    vm.out?.fail(ENDED);
    this.#unlink(vm);
    this.#changed();
  }

  /** Waits for a call to ../vm, on the server's clock, and for a machine's only while it isn't to end. `listed`: it
   * changes what a list says of the machine. */
  #ask<T>(call: Promise<T>, vm?: Machine, until = this.#o.clock.now() + CALL_MS, listed = true): Promise<T> {
    let out!: Out;
    const answer = new Promise<T>((done, fail) => {
      out = { until, fail };
      call.then(done, fail);
    });
    this.#outs.add(out);
    if (vm) vm.out = out;
    if (vm && listed) vm.acted = Infinity;
    return answer.finally(() => {
      this.#outs.delete(out);
      if (vm) vm.out = undefined;
      if (vm && listed) vm.acted = ++this.#count;
    });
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
    if (vm.sentMb !== vm.wantMb) return () => this.#resize(vm);
    if (vm.hasMb !== vm.wantMb || vm.holdsMb !== vm.wantMb) return () => this.#measure(vm);
  }

  async #start(part: string, vm: Machine): Promise<void> {
    const memoryMb = vm.wantMb;
    vm.holdsMb = memoryMb;
    this.#dirty = true;
    this.#flush();
    let step = "files";
    try {
      const made = Promise.all([this.#o.disks.path(part, new Set(this.#parts.keys())), this.#walled.then(() => this.#o.nets.up(vm.name))]);
      made.catch(() => {});
      this.#fetching.add(vm);
      const files = await this.#ask(this.#o.files(), vm, Infinity).finally(() => this.#fetching.delete(vm));
      // They are here: what was missing no longer is, for the next machine either.
      this.#missing = undefined;
      step = "disk, network";
      const [dataDisk, net] = await this.#ask(made, vm);
      step = "machine";
      const room = this.#o.room();
      const most = Math.max(memoryMb, room.memoryMb - HOST_MB) - VM_MB;
      await this.#ask(this.#o.vms.start({ name: vm.name, ...files, dataDisk, net, memoryMb: memoryMb - VM_MB, maxMemoryMb: most, cpus: Math.min(room.cpus, MOST_CPUS) }), vm, this.#o.clock.now() + START_MS);
      if (vm.state !== "starting") return;
      vm.state = "ready";
      // It waited, and that is over.
      this.#said.delete(label(vm));
      vm.sentMb = memoryMb;
      vm.hasMb = memoryMb;
      vm.unlink = this.#o.linked(vm, vm.name);
      this.#changed();
    } catch (e) {
      // The stop clears what the start left. The report then lacks it, and the service orders again.
      if (e !== ENDED) {
        this.#o.log(`${label(vm)} didn't start: ${why(e)}`);
        // What a machine's start says holds the machine's own last lines: those stay in this server's log.
        this.#say(vm, `${step}: ${step !== "machine" || why(e) === LATE ? why(e) : "it didn't get ready"}`);
      }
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
      await this.#ask(to === "frozen" ? this.#o.vms.pause(vm.name) : this.#o.vms.resume(vm.name), vm);
      if (to === "frozen") {
        vm.runs = false;
        this.#dirty = true;
      }
      if (vm.state !== from) return;
      vm.state = to;
      this.#changed();
    } catch (e) {
      if (e !== ENDED) this.#o.log(`${label(vm)} isn't ${to}: ${why(e)}`);
      if (vm.state === from) this.#ending(vm);
    }
  }

  /** A freeze doesn't wait for a resize or a reading: they are given up at the permit's end. */
  #soon(vm: Machine): number {
    return Math.min(this.#o.clock.now() + CALL_MS, vm.until);
  }

  /** What it is asked to grow to is reserved from before it is asked. */
  async #resize(vm: Machine): Promise<void> {
    const memoryMb = vm.wantMb;
    vm.sentMb = undefined;
    if (memoryMb > vm.holdsMb) {
      vm.holdsMb = memoryMb;
      this.#changed();
    }
    this.#flush();
    try {
      await this.#ask(this.#o.vms.resize(vm.name, memoryMb - VM_MB), vm, this.#soon(vm), false);
      vm.sentMb = memoryMb;
      vm.again = 0;
    } catch (e) {
      if (e !== ENDED) this.#o.log(`${label(vm)} isn't resized: ${why(e)}`);
      vm.again = this.#o.clock.now() + AGAIN_MS;
    }
  }

  /** Only what is confirmed counts: a shrink frees its memory here, and nowhere before. It is read only once the
   * size that is wanted was accepted, so what it reads is on its way to that size and no other. */
  async #measure(vm: Machine): Promise<void> {
    vm.again = this.#o.clock.now() + AGAIN_MS;
    const sent = vm.sentMb ?? vm.holdsMb;
    const machine = await this.#ask(this.#o.vms.memoryMb(vm.name), vm, this.#soon(vm), false).catch(() => undefined);
    if (machine === undefined) return;
    const has = machine + VM_MB;
    const holds = Math.max(has, sent);
    if (has === vm.hasMb && holds === vm.holdsMb) return;
    vm.hasMb = has;
    vm.holdsMb = holds;
    this.#changed();
  }

  async #stop(part: string, vm: Machine): Promise<void> {
    const now = this.#o.clock.now();
    try {
      await this.#ask(this.#o.vms.stop(vm.name), vm, now + SOON_MS);
      this.#gone(part, vm);
      await this.#taps();
    } catch (e) {
      this.#o.log(`${label(vm)} isn't stopped: ${why(e)}`);
      vm.again = this.#o.clock.now() + AGAIN_MS;
    }
  }

  #gone(part: string, vm: Machine): void {
    this.#unlink(vm);
    const rest = (this.#parts.get(part) ?? []).filter((other) => other !== vm);
    if (rest.length) this.#parts.set(part, rest);
    else this.#parts.delete(part);
    this.#changed();
  }

  /** A machine that is gone leaves no tap. One that isn't removed now is at the next look. */
  async #taps(): Promise<void> {
    await this.#o.nets.only(() => [...this.#all()].map((vm) => vm.name)).catch((e) => this.#o.log(`a tap isn't removed: ${why(e)}`));
  }

  /** What died by itself is no longer reported, and what runs without anybody answering for it is stopped. A list
   * says nothing of a machine that something was done to since it was asked for: the next one does. */
  async #look(): Promise<void> {
    if (this.#looking) return;
    this.#looking = true;
    try {
      const asked = this.#count;
      // One that goes while the list is read was answered for.
      const known = new Set([...this.#all()].map((vm) => vm.name));
      const running = await this.#ask(this.#o.vms.list(), undefined, this.#o.clock.now() + SOON_MS).catch((e) => void this.#o.log(`can't list the machines: ${why(e)}`));
      if (!running) return;
      const names = new Map(running.map((vm) => [vm.name, vm]));
      for (const vm of this.#all()) {
        known.add(vm.name);
        if ((vm.acted ?? 0) > asked || (vm.state !== "ready" && vm.state !== "frozen")) continue;
        const runs = names.get(vm.name);
        if (!runs) {
          this.#o.log(`${label(vm)} is gone by itself`);
          this.#say(vm, "machine: it ended by itself");
          this.#gone(partOf(vm), vm);
        } else if (vm.state === "ready" && runs.paused) {
          // A program before this one froze it and died before it could keep that.
          vm.state = "frozen";
          vm.runs = false;
          this.#changed();
        }
      }
      const stopped = [...names.keys()]
        .filter((name) => !known.has(name))
        .map((name) => this.#ask(this.#o.vms.stop(name), undefined, this.#o.clock.now() + SOON_MS).then(() => true, (e) => (this.#o.log(`a machine nobody answers for isn't stopped: ${why(e)}`), false)));
      const sure = (await Promise.all(stopped)).every((gone) => gone);
      if (sure !== this.#sure) this.#changed();
      this.#sure = sure;
      if (sure) this.#o.disks.spare(new Set(this.#parts.keys()));
      if (!this.#listed) {
        this.#listed = true;
        for (const m of this.#early.splice(0)) this.order(m);
      }
      this.#walled = this.#o.nets.walls();
      await this.#walled.catch((e) => this.#o.log(`the machines' walls aren't put up again: ${why(e)}`));
      await this.#taps();
    } finally {
      this.#looking = false;
    }
  }

  // ---- Telling

  *#all(): Generator<Machine> {
    for (const vms of this.#parts.values()) yield* vms;
  }

  /** True free room: what isn't reserved for a machine, and never more than the kernel can really give. None while
   * a machine it doesn't know may hold some. */
  #free(): Report["free"] {
    if (!this.#sure) return { memoryMb: 0, cpus: 0, diskGb: 0 };
    const room = this.#o.room();
    let taken = HOST_MB;
    for (const vm of this.#all()) taken += reserved(vm);
    return { memoryMb: Math.max(0, Math.floor(Math.min(room.memoryMb - taken, room.availableMb))), cpus: room.freeCpus, diskGb: this.#o.disks.free(new Set(this.#parts.keys())) };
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
    this.#dirty = true;
    this.#flush();
    const vms = [...this.#all()].map(({ workspace, part, number, hasMb, state }) => ({ workspace, part, number, memoryMb: hasMb, state }));
    const said = this.#saying(now);
    this.#send({ t: "report", protocol: PROTOCOL, server: this.#id, n: kept.n, order: kept.order, free: this.#free(), vms, ...(said.length ? { said } : {}) });
  }

  #say({ workspace, part, number }: Vm, text: string): void {
    const vm = { workspace, part, number };
    this.#said.delete(label(vm));
    this.#said.set(label(vm), { vm, why: plain(text), at: this.#o.clock.now() });
  }

  /** What a report says beside its list: of each machine the newest, while it is news. */
  #saying(now: number): NonNullable<Report["said"]> {
    const missing = this.#missing;
    if (missing && now - missing.at < SAID_MS) for (const vm of this.#fetching) this.#say(vm, `files: ${missing.why}`);
    for (const [key, { at }] of this.#said) if (now - at >= SAID_MS) this.#said.delete(key);
    return [...this.#said.values()].slice(-MOST_SAID).map(({ vm, why }) => ({ ...vm, why }));
  }

  /** Writes what changed. Before anything is done to a machine and before a report leaves; a longer permit alone
   * waits for the next tick, since one lost with the program only freezes its machine sooner. */
  #flush(): void {
    if (!this.#dirty) return;
    this.#dirty = false;
    this.#kept.vms = [...this.#all()].map(({ sentMb: _, again: __, out: ___, acted: ____, unlink: _____, ...vm }) => vm);
    save(this.#o.kept, this.#kept);
  }
}

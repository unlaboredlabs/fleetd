// A stand-in for the part that starts virtual machines, for the tests of src/managed/server: it keeps what "runs" in
// memory, or in a file when given one, so that machines outlive a program that is killed as real ones do.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Nets } from "../src/managed/server/net.ts";
import type { Stream, Vms, VmStart } from "../src/managed/vm/hypervisor.ts";

/** What becomes of one call, for a test that decides each: when it is done (as it is made, as its answer comes, or
 * never), and its answer: whether it worked, or none ever. One made before `sever` never answers. */
export type Fate = { done: "now" | "answer" | "never"; answer?: Promise<boolean> };

type Running = { name: string; paused: boolean; memoryMb: number; askedMb: number; dataDisk: string; tap?: string };

/** The machines' network as a list of what was asked: "walls", "up v12ab 0", and the taps that are there. */
export class FakeNets implements Nets {
  readonly calls: string[] = [];
  readonly taps = new Set<string>();
  async walls(): Promise<void> {
    this.calls.push("walls");
  }
  async up(name: string, slot: number): Promise<NonNullable<VmStart["net"]>> {
    this.calls.push(`up ${name} ${slot}`);
    this.taps.add(name);
    return { tap: `tap-${name}`, address: `10.0.${slot}.2/30`, gateway: `10.0.${slot}.1`, dns: [] };
  }
  async only(names: () => Iterable<string>): Promise<void> {
    const kept = new Set(names());
    for (const tap of this.taps) if (!kept.has(tap)) this.taps.delete(tap);
  }
}

/** The machine's end of a stream, in the test's hands. */
export class FakeStream implements Stream {
  /** What the machine was given, in order. */
  readonly got: Uint8Array[] = [];
  /** While set, the machine takes nothing: a write waits. */
  stuck = false;
  closed = false;
  readonly #out: Uint8Array[] = [];
  #wake: (() => void) | undefined;
  #turn(): void {
    this.#wake?.();
    this.#wake = undefined;
  }
  /** The machine says this. */
  say(bytes: Uint8Array): void {
    this.#out.push(bytes);
    this.#turn();
  }
  async write(bytes: Uint8Array): Promise<void> {
    while (this.stuck && !this.closed) await Bun.sleep(5);
    if (this.closed) throw new Error("the stream is over");
    this.got.push(bytes);
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      const next = this.#out.shift();
      if (next) yield next;
      else if (this.closed) return;
      else await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
  close(): void {
    this.closed = true;
    this.#turn();
  }
}

export class FakeVms implements Vms {
  /** Every stream that was connected, in order, with "name port". */
  readonly streams: { to: string; stream: FakeStream }[] = [];
  /** Every call, in order: "start v12ab", "pause v12ab" … */
  readonly calls: string[] = [];
  /** Calls of these names never answer: "pause", "start" … */
  readonly hangs = new Set<string>();
  /** Calls of these names fail. */
  readonly fails = new Set<string>();
  /** The next start fails. */
  failStart = false;
  /** A machine has grown, or shrunk, only once these say so. */
  grows = true;
  shrinks = true;
  /** Decides each call that neither hangs nor fails by the above. */
  fate: ((what: string, name: string) => Fate | undefined) | undefined;
  #program = 0;
  #waiting = new Set<() => void>();
  readonly #file: string | undefined;
  #running = new Map<string, Running>();

  constructor(file?: string) {
    this.#file = file;
    if (file && existsSync(file)) this.#running = new Map((JSON.parse(readFileSync(file, "utf8")) as Running[]).map((vm) => [vm.name, vm]));
  }

  /** What runs, as the system would show it. */
  get running(): Running[] {
    return [...this.#running.values()];
  }
  /** A machine that nobody started through this program, or one that dies by itself. */
  plant(name: string): void {
    this.#running.set(name, { name, paused: false, memoryMb: 256, askedMb: 256, dataDisk: "" });
    this.#keep();
  }
  kill(name: string): void {
    this.#running.delete(name);
    this.#keep();
  }

  /** The program that made the calls died: none of them answers any more. What was to be done as an answer came is
   * done now. */
  sever(): void {
    this.#program += 1;
    for (const done of [...this.#waiting]) done();
  }

  start(vm: VmStart): Promise<void> {
    return this.#call("start", vm.name, undefined, () => {
      if (this.failStart) {
        this.failStart = false;
        throw new Error("the hypervisor didn't come up");
      }
      if (this.#running.has(vm.name)) throw new Error(`${vm.name} runs already`);
      this.#running.set(vm.name, { name: vm.name, paused: false, memoryMb: vm.memoryMb, askedMb: vm.memoryMb, dataDisk: vm.dataDisk, tap: vm.net?.tap });
    });
  }
  resize(name: string, memoryMb: number): Promise<void> {
    return this.#call("resize", name, memoryMb, () => void (this.#one(name).askedMb = memoryMb));
  }
  memoryMb(name: string): Promise<number> {
    return this.#call("memoryMb", name, undefined, () => {
      const vm = this.#one(name);
      if (vm.askedMb > vm.memoryMb ? this.grows : this.shrinks) vm.memoryMb = vm.askedMb;
      return vm.memoryMb;
    });
  }
  pause(name: string): Promise<void> {
    return this.#call("pause", name, undefined, () => void (this.#one(name).paused = true));
  }
  resume(name: string): Promise<void> {
    return this.#call("resume", name, undefined, () => void (this.#one(name).paused = false));
  }
  stop(name: string): Promise<void> {
    return this.#call("stop", name, undefined, () => void this.#running.delete(name));
  }
  list(): Promise<{ name: string; paused: boolean }[]> {
    const list = () => this.running.map(({ name, paused }) => ({ name, paused }));
    return this.fate ? this.#call("list", "", undefined, list) : Promise.resolve(list());
  }

  async connect(name: string, port: number): Promise<Stream> {
    if (!this.#running.has(name)) throw new Error(`${name} isn't there`);
    const stream = new FakeStream();
    this.streams.push({ to: `${name} ${port}`, stream });
    return stream;
  }

  async #call<T>(what: string, name: string, more: number | undefined, does: () => T): Promise<T> {
    if (what !== "list") this.calls.push(more === undefined ? `${what} ${name}` : `${what} ${name} ${more}`);
    if (this.fails.has(what)) throw new Error(`${what} failed`);
    if (this.hangs.has(what)) return new Promise(() => {});
    const fate = this.fate?.(what, name);
    const done = (): T => {
      try {
        return does();
      } finally {
        this.#keep();
      }
    };
    if (!fate) {
      await undefined;
      return done();
    }
    const program = this.#program;
    let did: { it: T } | { failed: unknown } | undefined;
    const once = () => {
      this.#waiting.delete(once);
      if (did) return;
      try {
        did = { it: done() };
      } catch (failed) {
        did = { failed };
      }
    };
    if (fate.done === "now") once();
    else if (fate.done === "answer") this.#waiting.add(once);
    const ok = fate.answer ? await fate.answer : await new Promise<never>(() => {});
    if (program !== this.#program) return new Promise(() => {});
    if (fate.done === "answer") once();
    if (!ok || !did) throw new Error(`${what} failed`);
    if ("failed" in did) throw did.failed;
    return did.it;
  }
  #one(name: string): Running {
    const vm = this.#running.get(name);
    if (!vm) throw new Error(`${name} isn't there`);
    return vm;
  }
  #keep(): void {
    if (this.#file) writeFileSync(this.#file, JSON.stringify(this.running));
  }
}

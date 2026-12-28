// A stand-in for the part that starts virtual machines, for the tests of src/managed/server: it keeps what "runs" in
// memory, or in a file when given one, so that machines outlive a program that is killed as real ones do.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Vms, VmStart } from "../src/managed/server/vms.ts";

/** What becomes of one call, for a test that decides each: when it is done (as it is made, as its answer comes, or
 * never), and its answer: whether it worked, or none ever. One made before `sever` never answers. */
export type Fate = { done: "now" | "answer" | "never"; answer?: Promise<boolean> };

type Running = { name: string; paused: boolean; memoryMb: number; askedMb: number; dataDisk: string };

export class FakeVms implements Vms {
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
      this.#running.set(vm.name, { name: vm.name, paused: false, memoryMb: vm.memoryMb, askedMb: vm.memoryMb, dataDisk: vm.dataDisk });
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

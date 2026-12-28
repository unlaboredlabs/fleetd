// A stand-in for the part that starts virtual machines, for the tests of src/managed/server: it keeps what "runs" in
// memory, or in a file when given one, so that machines outlive a program that is killed as real ones do.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Vms, VmStart } from "../src/managed/server/vms.ts";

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

  async start(vm: VmStart): Promise<void> {
    await this.#call("start", vm.name);
    if (this.failStart) {
      this.failStart = false;
      throw new Error("the hypervisor didn't come up");
    }
    if (this.#running.has(vm.name)) throw new Error(`${vm.name} runs already`);
    this.#running.set(vm.name, { name: vm.name, paused: false, memoryMb: vm.memoryMb, askedMb: vm.memoryMb, dataDisk: vm.dataDisk });
    this.#keep();
  }
  async resize(name: string, memoryMb: number): Promise<void> {
    await this.#call("resize", name, memoryMb);
    this.#one(name).askedMb = memoryMb;
    this.#keep();
  }
  async memoryMb(name: string): Promise<number> {
    await this.#call("memoryMb", name);
    const vm = this.#one(name);
    if (vm.askedMb > vm.memoryMb ? this.grows : this.shrinks) vm.memoryMb = vm.askedMb;
    this.#keep();
    return vm.memoryMb;
  }
  async pause(name: string): Promise<void> {
    await this.#call("pause", name);
    this.#one(name).paused = true;
    this.#keep();
  }
  async resume(name: string): Promise<void> {
    await this.#call("resume", name);
    this.#one(name).paused = false;
    this.#keep();
  }
  async stop(name: string): Promise<void> {
    await this.#call("stop", name);
    this.#running.delete(name);
    this.#keep();
  }
  async list(): Promise<{ name: string; paused: boolean }[]> {
    return this.running.map(({ name, paused }) => ({ name, paused }));
  }

  #call(what: string, name: string, more?: number): Promise<void> {
    this.calls.push(more === undefined ? `${what} ${name}` : `${what} ${name} ${more}`);
    if (this.fails.has(what)) return Promise.reject(new Error(`${what} failed`));
    return this.hangs.has(what) ? new Promise(() => {}) : Promise.resolve();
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

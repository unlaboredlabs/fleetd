// A command's own cgroup: all it starts is in it and can't leave it, whatever it does to its environment, session or
// parent. So "does anything of it still run", "stop everything it started", its memory limit and the clean-up after a
// crash of ours are each one file of the kernel's.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "op-";
/** A line of a process's memory maps, for a file that still has a name. */
const MAPPED = /^\S+ .w.s \S+ \S+ ([1-9]\d*) (?!.* \(deleted\)$)/gm;
const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
/** `dir` and the cgroups in it, the innermost first: a command may make some of its own. */
const tree = (dir: string): string[] => {
  let names: string[] = [];
  try {
    names = readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : []));
  } catch {}
  return [...names.flatMap((name) => tree(join(dir, name))), dir];
};

export class Leaf {
  readonly name: string;
  readonly dir: string;

  constructor(parent: string, op: string) {
    this.name = PREFIX + op;
    this.dir = join(parent, this.name);
  }

  /** Those a helper before this one left. */
  static left(parent: string): Leaf[] {
    return readdirSync(parent).flatMap((name) => (name.startsWith(PREFIX) ? [new Leaf(parent, name.slice(PREFIX.length))] : []));
  }

  make(memory?: number): void {
    mkdirSync(this.dir);
    // Out of memory, the whole command goes, not one process of it.
    writeFileSync(join(this.dir, "memory.oom.group"), "1");
    if (!memory) return;
    writeFileSync(join(this.dir, "memory.max"), String(memory));
    // What is over the limit would go to the disk instead, and the command on, very slowly. No such file without swap.
    const swap = join(this.dir, "memory.swap.max");
    if (existsSync(swap)) writeFileSync(swap, "0");
  }

  running(): boolean {
    return read(join(this.dir, "cgroup.events")).includes("populated 1");
  }

  outOfMemory(): boolean {
    return /^oom_kill [1-9]/m.test(read(join(this.dir, "memory.events")));
  }

  /** To every process in it; SIGKILL reaches also those that start meanwhile. */
  signal(name: string): void {
    if (name === "SIGKILL") {
      try {
        writeFileSync(join(this.dir, "cgroup.kill"), "1");
      } catch {}
      return;
    }
    for (const pid of this.#pids()) {
      try {
        process.kill(pid, name as NodeJS.Signals);
      } catch {}
    }
  }

  #pids(): number[] {
    return tree(this.dir).flatMap((dir) => read(join(dir, "cgroup.procs")).split("\n").map(Number)).filter((pid) => pid > 1);
  }

  /** The numbers of the files that are in a memory map of one of its processes, shared and to write to. */
  mapped(): number[] {
    return this.#pids().flatMap((pid) => [...read(`/proc/${pid}/maps`).matchAll(MAPPED)].map((line) => Number(line[1])));
  }

  /** Whether nothing of it runs any more, after `ms` at most. */
  async empty(ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.running()) {
      if (Date.now() >= until) return false;
      await Bun.sleep(5);
    }
    return true;
  }

  remove(): void {
    try {
      for (const dir of tree(this.dir)) rmdirSync(dir);
    } catch {}
  }
}

// One command, from its start to the end of all that it started. It runs in a cgroup of its own (./leaf.ts) on pipes or
// a terminal of its own, and what it writes goes to a file each for its two streams as it comes: nothing of it is held
// here.
//
// A command has ended when its first process has, though something it started may still hold the pipes open. What was
// written by then is its output: as the process ends, a mark that nobody else knows is put into each pipe, and what
// comes before it is the command's. The rest is read on, so that the one who writes it isn't stopped, and dropped.
import { closeSync, fchownSync, fstatSync, openSync, readdirSync, readlinkSync, statfsSync, statSync, writeSync } from "node:fs";
import { concat } from "../../shared/bytes.ts";
import { type Command, fresh, type Result, type Two } from "../../shared/managed/operation.ts";
import { LIMITS } from "../../shared/managed/wire.ts";
import { type Container, containersSince, stillRuns, uptime } from "./containers.ts";
import { Leaf } from "./leaf.ts";
import { another, closeQuietly, pipe } from "./libc.ts";
import type { Owner } from "./user.ts";

/** What to start for a command, so that it is in its box and in the cgroup `leaf` before anything of it runs. It must
 * hand on the three streams, take the command's place, or end as it does. With `tty` they are a terminal, and the
 * command must have it as its own, or Ctrl-C does nothing: `setsid -c`. Throws when it can't be started. */
export type Launch = (command: { argv: string[]; env: Record<string, string>; cwd: string; tty: boolean }, leaf: Leaf) => { argv: string[]; env: Record<string, string>; cwd?: string };

/** Straight on this machine, for a computer that is all the agent's own. */
export const launchHere: Launch = ({ argv, env, cwd, tty }, leaf) => {
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`there is no folder ${cwd}`);
  return { argv: ["/bin/sh", "-c", 'echo 0 > "$0/cgroup.procs" && exec "$@"', leaf.dir, ...(tty ? ["setsid", "-c"] : []), ...argv], env, cwd };
};

/** How much input may wait for a command that doesn't read it. */
const INPUT_WAITS = 1 << 20;
/** From asking all of it to end, at the end of its time, to ending it. */
const TERM_MS = 3_000;
/** For what is on its way out as the command ends. */
const GRACE_MS = 50;
const END_OF_INPUT = 4;
/** Fixed output budget per command when user space is full, both streams together. */
export const FULL_OUTPUT = 256 << 10;

export type Ended = { result: Result; limit?: "time" | "memory" | "output" };

export class Run {
  readonly leaf: Leaf;
  /** How much of each stream is in its file, and how much of that is passed on: the first LIMITS.outputBytes, of whichever. */
  readonly sizes: Two = [0, 0];
  readonly passed: Two = [0, 0];
  /** Its end. Something it started may still run, unless a limit ended it. */
  readonly ended: Promise<Ended>;
  /** What came for it so far. */
  input = 0;
  closed: boolean;
  seq = 0;
  diskFull = false;
  #seen = 0;
  #limit: Ended["limit"];
  #stdin: Stdin | undefined;
  #terminal: Bun.Terminal | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #began = uptime();
  /** The containers that were started while it ran, once it has ended. */
  #containers: Container[] = [];

  /** Starts it. Throws if it can't be, and then nothing of it runs. */
  constructor(
    readonly command: Command,
    readonly options: {
      cgroup: string;
      launch: Launch;
      owner?: Owner;
      /** The files for its output. */
      files: [string, string];
      memory?: number;
      /** The names of the processes that each stand for a container (./containers.ts), where commands can start any. */
      containers?: readonly string[];
      /** The most it may write, both streams together. */
      outputBytes: number;
      /** More output is there. */
      more: () => void;
      /** Input can be taken again, after some couldn't. */
      room: () => void;
      /** From here on nothing more is passed on. Called before the first byte that isn't is in its file. */
      full: (passed: Two) => void;
    },
  ) {
    this.closed = !command.input;
    this.leaf = new Leaf(options.cgroup, command.op);
    this.leaf.make(options.memory);
    try {
      this.ended = command.tty ? this.#onTerminal(command.tty) : this.#onPipes();
    } catch (e) {
      this.leaf.signal("SIGKILL");
      this.leaf.remove();
      throw e;
    }
    if (command.timeoutMs) this.#timer = setTimeout(() => this.#stop("time"), command.timeoutMs);
  }

  /** Its bytes from `at` on. False when they can't be taken yet: `room` is called when they can. */
  write(at: number, data: Uint8Array, last: boolean): boolean {
    if (this.closed) return true;
    if (this.#stdin && this.#stdin.waiting >= INPUT_WAITS) return false;
    const some = fresh(at, data, this.input);
    if (!some) return true;
    this.input += some.length;
    this.closed = last;
    if (this.#terminal) {
      if (some.length) this.#terminal.write(some as Uint8Array<ArrayBuffer>);
      if (last) this.#terminal.write(new Uint8Array([END_OF_INPUT]));
    } else this.#stdin?.write(some, last);
    return true;
  }

  signal(seq: number, name: string): void {
    if (this.#next(seq)) this.leaf.signal(name);
  }
  resize(seq: number, cols: number, rows: number): void {
    if (this.#next(seq) && this.#terminal && !this.#terminal.closed) this.#terminal.resize(cols, rows);
  }
  #next(seq: number): boolean {
    if (seq !== this.seq + 1) return false;
    this.seq = seq;
    return true;
  }

  /** Ends all of it for good. */
  async kill(): Promise<void> {
    this.leaf.signal("SIGKILL");
    await this.leaf.empty(TERM_MS);
  }

  #stop(limit: Ended["limit"]): void {
    if (this.#limit) return;
    this.#limit = limit;
    this.leaf.signal("SIGTERM");
    this.#timer = setTimeout(() => this.leaf.signal("SIGKILL"), TERM_MS);
  }

  #start(io: { stdio: ["ignore" | number, number, number] } | { terminal: Bun.Terminal }): Bun.Subprocess {
    const { argv, env, cwd } = this.options.launch({ argv: this.command.argv, env: this.command.env, cwd: this.command.cwd, tty: !!this.command.tty }, this.leaf);
    // A session of its own, which `setsid` makes for one with a terminal.
    return Bun.spawn(argv, { env, cwd, detached: !this.command.tty, ...io });
  }

  /** The file for a stream, as one that takes its bytes. */
  #file(i: 0 | 1): Sink {
    const fd = openSync(this.options.files[i], "a", 0o600);
    const { sizes, passed, options } = this;
    return {
      take: (bytes) => {
        if (!bytes.length || this.#limit === "output") return;
        this.#seen += bytes.length;
        if (this.#seen > options.outputBytes) return this.#stop("output");
        if (this.diskFull) return;
        let write = bytes;
        let cut = false;
        let some = 0;
        try {
          // We own the file as root, but command output must stop at the user's limit. Leave the
          // reserved blocks for records while still giving each command a small fixed budget so
          // every command runs on to its own end and can still be read.
          const { bavail, bsize } = statfsSync(options.files[i]);
          const block = bsize || 4096;
          if (bavail * block < bytes.length + 4 * block) {
            const allow = Math.min(bytes.length, Math.max(0, FULL_OUTPUT - sizes[0] - sizes[1]));
            cut = allow < bytes.length;
            if (!allow) {
              this.diskFull = true;
              return;
            }
            write = bytes.subarray(0, allow);
          }
          const room = LIMITS.outputBytes - passed[0] - passed[1];
          some = Math.min(write.length, room);
          const full = some < write.length && sizes[0] === passed[0] && sizes[1] === passed[1];
          if (full) options.full(i ? [passed[0], passed[1] + some] : [passed[0] + some, passed[1]]);
          for (let at = 0; at < write.length; ) at += writeSync(fd, write, at);
        } catch {
          this.diskFull = true;
        }
        sizes[i] = fstatSync(fd).size;
        passed[i] = Math.min(passed[i] + some, sizes[i]);
        if (cut) this.diskFull = true;
        options.more();
      },
      end: () => closeSync(fd),
    };
  }

  #onPipes(): Promise<Ended> {
    const { merge, input } = this.command;
    const mine: number[] = [];
    const theirs: number[] = [];
    try {
      const make = (toCommand: boolean): number => {
        const { read, write } = pipe();
        const [here, there] = toCommand ? [write, read] : [read, write];
        mine.push(here);
        theirs.push(there);
        // It opens /dev/stdout and the like anew, by its own right.
        if (this.options.owner) fchownSync(there, this.options.owner.uid, this.options.owner.gid);
        return there;
      };
      const out = make(false);
      const err = merge ? out : make(false);
      const outputs = merge ? [out] : [out, err];
      const stdin = input ? make(true) : ("ignore" as const);
      const ends = outputs.map((fd) => another(fd));
      mine.push(...ends);
      const child = this.#start({ stdio: [stdin, out, err] });
      if (input) {
        // One that never waits, whatever the command does with its own end.
        const write = mine[outputs.length]!;
        this.#stdin = new Stdin(another(write), this.options.room);
        closeSync(write);
      }
      const marks = outputs.map((_, i) => {
        const cut = new Cut(this.#file(i as 0 | 1));
        void cut.read(mine[i]!);
        return cut.markBy((mark) => putMark(ends[i]!, mark), child.exited);
      });
      return this.#end(child, marks);
    } catch (e) {
      for (const fd of mine) closeQuietly(fd);
      throw e;
    } finally {
      for (const fd of theirs) closeQuietly(fd);
    }
  }

  #onTerminal({ cols, rows }: { cols: number; rows: number }): Promise<Ended> {
    const cut = new Cut(this.#file(0));
    const before = new Set(terminals());
    const terminal = new Bun.Terminal({ cols, rows, data: (_, bytes) => cut.push(bytes.slice()), exit: () => cut.end() });
    this.#terminal = terminal;
    // Its own end, to put the mark there: the command may have something else in its streams by the time it ends.
    let end: number | undefined;
    try {
      end = another(terminals().find((one) => !before.has(one))!);
      const child = this.#start({ terminal });
      return this.#end(child, [cut.markBy((mark, came) => putMark(end!, mark, came), child.exited)]);
    } catch (e) {
      closeQuietly(end);
      terminal.close();
      throw e;
    }
  }

  async #end(child: Bun.Subprocess, marks: Promise<void>[]): Promise<Ended> {
    await child.exited;
    clearTimeout(this.#timer);
    this.#stdin?.close();
    if (this.leaf.outOfMemory()) this.#limit ??= "memory";
    if (this.#limit) await this.kill();
    await Promise.all(marks);
    const { signalCode, exitCode } = child;
    return { result: signalCode ? { how: "signal", signal: typeof signalCode === "number" ? `SIG${signalCode}` : signalCode } : { how: "exit", code: exitCode ?? 255 }, ...(this.#limit ? { limit: this.#limit } : {}) };
  }

  /** Whether something it started is still there, a moment after its end. */
  async left(): Promise<boolean> {
    await this.leaf.empty(GRACE_MS);
    const { containers } = this.options;
    if (containers) this.#containers = containersSince(this.#began, containers);
    return this.running();
  }

  /** Whether any of it runs, once `left` has looked. */
  running(): boolean {
    return this.leaf.running() || this.#containers.some((one) => stillRuns(one, this.options.containers!));
  }

  /** Nothing of it runs any more. */
  over(): void {
    this.leaf.remove();
    this.#terminal?.close();
  }
}

/** The terminals this process has the inner end of. */
const terminals = (): string[] =>
  readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const at = readlinkSync(`/proc/self/fd/${fd}`);
      return at.startsWith("/dev/pts/") ? [at] : [];
    } catch {
      return [];
    }
  });

/** Puts the mark into a pipe or terminal once there is room, and lets go of it. A terminal can lose it: Ctrl-C empties one
 * right after its signal, when the command may have ended already. So there it goes in again until it `came`. */
async function putMark(fd: number, mark: Uint8Array, came?: () => boolean): Promise<void> {
  try {
    do {
      for (let at = 0; at < mark.length; ) {
        const some = tryWrite(fd, mark.subarray(at));
        at += some;
        if (!some) await Bun.sleep(2);
      }
      if (came) await Bun.sleep(20);
    } while (came && !came());
  } catch {
    // Nobody reads there any more.
  } finally {
    closeQuietly(fd);
  }
}

/** How much went in; 0 when there is no room. */
function tryWrite(fd: number, bytes: Uint8Array): number {
  try {
    return writeSync(fd, bytes);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EAGAIN") return 0;
    throw e;
  }
}

type Sink = { take(bytes: Uint8Array): void; end(): void };

/** Passes a stream on up to the mark. */
class Cut {
  /** Letters, as a terminal changes other bytes. */
  readonly #mark = new TextEncoder().encode(`<${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex")}>`);
  #marked = false;
  #held: Uint8Array = new Uint8Array(0);
  #over = false;
  readonly #found = Promise.withResolvers<void>();

  constructor(readonly sink: Sink) {}

  /** Reads a pipe to its end, long after the mark if something still writes there. */
  async read(fd: number): Promise<void> {
    try {
      for await (const bytes of Bun.file(fd).stream()) this.push(bytes);
    } catch {
    } finally {
      closeQuietly(fd);
      this.end();
    }
  }

  push(bytes: Uint8Array): void {
    if (this.#over) return;
    if (!this.#marked) return this.sink.take(bytes);
    const all = concat(this.#held, bytes);
    const at = Buffer.from(all.buffer, all.byteOffset, all.length).indexOf(this.#mark);
    if (at >= 0) {
      this.#held = all.subarray(0, at);
      return this.end();
    }
    // The mark may come in two halves.
    const sure = Math.max(all.length - this.#mark.length + 1, 0);
    this.sink.take(all.subarray(0, sure));
    this.#held = all.slice(sure);
  }

  /** That was all. */
  end(): void {
    if (this.#over) return;
    this.#over = true;
    this.sink.take(this.#held);
    this.sink.end();
    this.#found.resolve();
  }

  /** Once `when` is: puts the mark in, and waits until it came through. */
  async markBy(put: (mark: Uint8Array, came: () => boolean) => Promise<void>, when: Promise<unknown>): Promise<void> {
    await when;
    this.#marked = true;
    void put(this.#mark, () => this.#over);
    await this.#found.promise;
  }
}

/** A command's input, which waits here while the command doesn't read it. */
class Stdin {
  waiting = 0;
  #parts: Uint8Array[] = [];
  #last = false;
  #open = true;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly fd: number,
    /** There is room again. */
    readonly room: () => void,
  ) {}

  write(bytes: Uint8Array, last: boolean): void {
    if (!this.#open) return;
    if (bytes.length) this.#parts.push(bytes);
    this.waiting += bytes.length;
    this.#last = last;
    if (this.#timer === undefined) this.#go();
  }

  #go(): void {
    this.#timer = undefined;
    const full = this.waiting >= INPUT_WAITS;
    try {
      for (let next = this.#parts[0]; next; next = this.#parts[0]) {
        const n = tryWrite(this.fd, next);
        this.waiting -= n;
        if (n < next.length) this.#parts[0] = next.subarray(n);
        else this.#parts.shift();
        if (!n) {
          this.#timer = setTimeout(() => this.#go(), 5);
          break;
        }
      }
    } catch {
      // It closed its input, and hears nothing more.
      this.close();
    }
    if (this.#last && !this.#parts.length) this.close();
    if (full && this.waiting < INPUT_WAITS) this.room();
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    clearTimeout(this.#timer);
    this.#parts = [];
    this.waiting = 0;
    closeQuietly(this.fd);
  }
}

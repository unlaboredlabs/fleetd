// The node's own thread's side of `sessions.sqlite`: what it changed goes to one worker in order, what it reads comes
// from another (./disk-worker.ts). Nothing here waits on the disk.
import type { DiskReply, DiskRequest } from "./disk-worker.ts";
import type { Args, Reads, Write } from "./disk-ops.ts";

/** From source, the worker file beside this one; in a compiled binary, which embeds it as an entry point of its own
 * (package.json `compile`), its path from the build's root. */
const WORKER = Bun.main.startsWith("/$bunfs/") ? "./src/node/sessions/disk-worker.ts" : new URL("./disk-worker.ts", import.meta.url).href;
/** Writes between two checkpoints: about the thousand pages SQLite itself waits for. */
const CHECKPOINT_EVERY = 300;
/** How long a stopping node waits for its last writes, then for the file to close. What a full or stuck disk keeps
 * from being stored was told to nobody (`saved`). */
const CLOSE_MS = 10_000;

type Waiting = { resolve: (value: never) => void; reject: (e: Error) => void };

export class Disk {
  readonly #writer = new Worker(WORKER);
  readonly #reader = new Worker(WORKER);
  readonly #reads = new Map<number, Waiting>();
  #nextRead = 0;
  /** The last batch handed over, and the last one stored. */
  #posted = 0;
  #stored = 0;
  readonly #waiting: { seq: number; fn: () => void }[] = [];
  #sinceCheckpoint = 0;
  #checkpointing = false;
  /** Why nothing is stored now: the disk is full or the database damaged. Cleared once a write goes through. */
  #refused: (Error & { code: string }) | undefined;
  #closed = false;
  #writerClosed: (() => void) | undefined;

  private constructor() {}

  static async open(path: string): Promise<Disk> {
    const disk = new Disk();
    await disk.#open(disk.#writer, path, true);
    await disk.#open(disk.#reader, path, false);
    disk.#writer.onmessage = ({ data }: MessageEvent<DiskReply>) => disk.#wrote(data);
    disk.#reader.onmessage = ({ data }: MessageEvent<DiskReply>) => disk.#read(data);
    disk.#writer.onerror = (event) => {
      disk.#refused = Object.assign(new Error(`the node's database thread stopped: ${event.message}`), { code: "SQLITE_IOERR" });
      console.error(`${new Date().toISOString()} ERROR ${disk.#refused.message}`);
    };
    disk.#reader.onerror = (event) => {
      for (const read of disk.#reads.values()) read.reject(new Error(`the node's database wasn't read: ${event.message}`));
      disk.#reads.clear();
    };
    disk.#writer.unref();
    disk.#reader.unref();
    return disk;
  }

  #open(worker: Worker, path: string, writes: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const failed = (why: string) => {
        this.#writer.terminate();
        this.#reader.terminate();
        reject(new Error(`${path} was not opened: ${why}`));
      };
      worker.onmessage = ({ data }: MessageEvent<DiskReply>) => ("failed" in data ? failed(data.failed) : resolve());
      worker.onerror = (event) => failed(event.message);
      worker.postMessage({ open: path, writes } satisfies DiskRequest);
    });
  }

  /** Why a change can't be stored now, if it can't. */
  get refused(): Error | undefined {
    return this.#refused;
  }

  write(batch: Write[]): void {
    if (this.#closed) return;
    if (this.#posted === this.#stored) this.#writer.ref();
    this.#writer.postMessage({ seq: ++this.#posted, batch } satisfies DiskRequest);
    this.#sinceCheckpoint += batch.length;
  }

  #wrote(reply: DiskReply): void {
    if ("refused" in reply) {
      if (!this.#refused) console.error(`${new Date().toISOString()} ERROR the node's database takes no writes: ${reply.refused.message}`);
      this.#refused = Object.assign(new Error(reply.refused.message), { code: reply.refused.code });
      return;
    }
    if ("closed" in reply) return this.#writerClosed?.();
    if (!("stored" in reply)) return;
    this.#refused = undefined;
    this.#stored = reply.stored;
    if (this.#stored === this.#posted) this.#writer.unref();
    this.#release();
    if (this.#sinceCheckpoint < CHECKPOINT_EVERY || this.#checkpointing) return;
    this.#sinceCheckpoint = 0;
    this.#checkpointing = true;
    this.#ask("checkpoint", [])
      .catch((error) => this.#closed || console.warn(`${new Date().toISOString()} WARN the node's database log wasn't moved into it: ${(error as Error).message}`))
      .finally(() => (this.#checkpointing = false));
  }

  #release(): void {
    while (this.#waiting.length && this.#waiting[0]!.seq <= this.#stored) {
      try {
        this.#waiting.shift()!.fn();
      } catch (error) {
        console.warn(`${new Date().toISOString()} WARN what waited for the node's database failed: ${error}`);
      }
    }
  }

  /** Whether everything handed over is stored. */
  get idle(): boolean {
    return this.#stored === this.#posted;
  }

  /** Runs `fn` once everything handed over is stored, in the order asked; at once when it is. `more`: a change is still
   * to be handed over that it rests on too. */
  saved(fn: () => void, more = false): void {
    const seq = this.#posted + (more ? 1 : 0);
    if (this.#closed || (seq <= this.#stored && !this.#waiting.length)) fn();
    else this.#waiting.push({ seq, fn });
  }

  /** One read, of the file as it is once everything handed over before it is stored; without that while nothing is. */
  read<K extends keyof Reads>(name: K, ...args: Args<Reads[K]>): Promise<ReturnType<Reads[K]>> {
    return new Promise<void>((resolve) => (this.#refused ? resolve() : this.saved(resolve))).then(() => this.#ask(name, args) as Promise<ReturnType<Reads[K]>>);
  }

  #ask(name: string, args: unknown[]): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("the node's database is closed"));
    return new Promise((resolve, reject) => {
      const id = ++this.#nextRead;
      if (!this.#reads.size) this.#reader.ref();
      this.#reads.set(id, { resolve, reject });
      this.#reader.postMessage({ id, read: name, args } satisfies DiskRequest);
    });
  }

  #read(reply: DiskReply): void {
    if (!("id" in reply)) return;
    const read = this.#reads.get(reply.id);
    this.#reads.delete(reply.id);
    if (!this.#reads.size) this.#reader.unref();
    if ("error" in reply) read?.reject(new Error(reply.error));
    else read?.resolve(reply.value as never);
  }

  /** Stores what is left and lets go of the file. */
  async close(): Promise<void> {
    if (this.#closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)));
    await Promise.race([new Promise<void>((resolve) => this.saved(resolve)), late]);
    this.#closed = true;
    // What waits for a write that never went through isn't told it did.
    this.#waiting.length = 0;
    for (const read of this.#reads.values()) read.reject(new Error("the node's database is closed"));
    this.#reads.clear();
    this.#reader.postMessage({ close: true } satisfies DiskRequest);
    // The last connection to close moves the log into the database, which a busy disk can make long: the next node reads
    // the log as well as this one would have.
    const closed = new Promise<void>((resolve) => (this.#writerClosed = resolve));
    this.#writer.ref();
    this.#writer.postMessage({ close: true } satisfies DiskRequest);
    await Promise.race([closed, late]);
    clearTimeout(timer);
    this.#reader.terminate();
    this.#writer.terminate();
  }
}

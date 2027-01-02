// A new box's files, built aside by a thread of the place's own. A checkout's packages are tens of thousands of files:
// one by one into their places, each with a look at what is there, that is most of a minute of the one thread that all
// agents of a machine share. A folder that isn't there at all needs none of it: it is built whole where no command can
// reach it, and the place moves it in with one rename (./in.ts).
//
// The thread knows nothing of the index or the folders. It takes the pieces in their order, and says at the end what it
// made. It ends only between two files, when it is told to: a thread ended from outside leaves files open.
import { appendFileSync, chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, futimesSync, lstatSync, mkdirSync, openSync, readlinkSync, symlinkSync } from "node:fs";
import os from "node:os";
import { isMainThread, type MessagePort, parentPort, Worker, workerData } from "node:worker_threads";
import { type Entry, LATE } from "../../shared/managed/files.ts";
import { closeQuietly, O_CLOEXEC, self, tagError, traced } from "./libc.ts";
import { ContentHash, hashBytes } from "./out.ts";
import { type Owner, User } from "./user.ts";

/** One thing it made: where, below its folder (`""` for that itself), and what an `lstat` says of it. `mode`: what it has
 * now. `want`: of a folder, the one the lot says, if it says any. One that its owner couldn't work in gets that last, from
 * the place. */
export type Made = { at: string; kind: "dir" | "file" | "link"; ino: number; size: number; mode: number; mtime: number; ctime: number; hash?: string | null; want?: number };
/** What a folder holds, as `Made[]` in JSON: as objects, several agents' would keep the garbage collector busy. */
export type Built = { dirs: string[]; rest: string[] };
/** An entry of a piece: in which folder, where below it, and where in the piece its bytes begin. */
export type Apart = { folder: number; at: string; entry: Entry; from: number };
/** The entries are `Apart[]` in JSON, which costs a fraction of as many objects. */
type Ask = { entries: string; data: Uint8Array } | { finish: true };
type Said = { done: true } | { built: Built[] } | { failed: { message: string; code?: string } };
/** `late`: everything else on the machine goes before it. */
type Given = { unpack: { fd: number; owner?: Owner; shared: SharedArrayBuffer; late?: boolean } };
/** What both ends see at once: whether it is to stop, whether someone waits for it, and the thread's number for the system. */
const [STOP, HURRY, THREAD] = [0, 1, 2];

const ROWS = 1_000;
/** A folder built aside is named so there, with its number. */
export const folderName = (folder: number): string => `t${folder}`;

const HOLE = Buffer.alloc(64 << 10);
/** Writes the next bytes of a file opened to append to, which has `start` so far. Long runs of zeros stay holes: a file
 * of mostly empty space takes as little of this disk as it did where it was made, which may be far less than its size. */
export function fill(fd: number, content: Uint8Array, start: number): void {
  const hole = (at: number) => at + HOLE.length <= content.length && HOLE.equals(content.subarray(at, at + HOLE.length));
  for (let at = 0; at < content.length; ) {
    if (hole(at)) {
      do at += HOLE.length;
      while (hole(at));
      ftruncateSync(fd, start + at);
      continue;
    }
    let end = at;
    do end = Math.min(end + HOLE.length, content.length);
    while (end < content.length && !hole(end));
    appendFileSync(fd, content.subarray(at, end));
    at = end;
  }
}

/** The place's end. */
export class Unpacking {
  readonly #worker: Worker;
  readonly #shared = new Int32Array(new SharedArrayBuffer(12));
  readonly #exited = Promise.withResolvers<void>();
  #answer = Promise.withResolvers<Said>();
  /** The piece before, or what was said instead. */
  #before: Promise<unknown> = Promise.resolve();
  /** How many it isn't through with. */
  #pieces = 0;
  #finished: Promise<Built[]> | undefined;
  #failed: Error | undefined;

  /** `program`: a file that imports this one. `fd`: the folder to build in, which is this thread's to close. */
  constructor(program: string, private readonly fd: number, owner: Owner | undefined, private readonly late = false) {
    this.#worker = new Worker(program, { workerData: { unpack: { fd, owner, shared: this.#shared.buffer, late } } satisfies Given });
    this.#worker.on("message", (said: Said) => this.#answer.resolve(said));
    const over = (error: Error) => {
      this.#failed ??= error;
      this.#answer.reject(this.#failed);
    };
    this.#worker.on("error", (error) => over(Object.assign(new Error(String(error)), { code: "EWORKER" })));
    this.#worker.on("exit", () => {
      over(Object.assign(new Error("the thread that unpacks files ended"), { code: "EWORKER" }));
      closeQuietly(this.fd);
      this.#exited.resolve();
    });
  }

  async #ask(ask: Ask, move: ArrayBuffer[] = []): Promise<Said> {
    if (this.#failed) throw this.#failed;
    this.#answer = Promise.withResolvers<Said>();
    this.#worker.postMessage(ask, move);
    const said = await this.#answer.promise;
    if (!("failed" in said)) return said;
    throw (this.#failed = tagError(Object.assign(new Error(said.failed.message), { code: said.failed.code }), "unpack", "aside"));
  }

  /** Takes one more piece, once there are few enough before it: two are in memory at most, and of a late lot as many as
   * its sender has on the way. Its data is gone here. */
  async add(entries: readonly Apart[], data: Uint8Array): Promise<void> {
    if (this.#pieces >= (this.late ? LATE : 1)) await this.#before;
    if (this.#failed) throw this.#failed;
    const own = data.length === data.buffer.byteLength ? data : data.slice();
    const ask = { entries: JSON.stringify(entries), data: own };
    this.#pieces++;
    this.#before = this.#before.then(() => this.#ask(ask, [own.buffer as ArrayBuffer])).finally(() => this.#pieces--);
    // Whoever asks next hears of it.
    this.#before.catch(() => {});
  }

  /** When it is through with every piece it has, one way or the other. */
  idle(): Promise<unknown> {
    return this.#before.catch(() => {});
  }

  /** All of the folders are there, as they are to be but for `want`. */
  finish(): Promise<Built[]> {
    return (this.#finished ??= this.#before.then(async () => ((await this.#ask({ finish: true })) as { built: Built[] }).built));
  }

  /** Someone waits for a late lot after all: it goes as fast as any other from here on. Raised from this side, as the
   * thread itself may not get a turn for long, and has its owner's rights while it works. */
  hurry(): void {
    if (!this.late || Atomics.exchange(this.#shared, HURRY, 1)) return;
    const thread = Atomics.load(this.#shared, THREAD);
    try {
      if (thread) os.setPriority(thread, os.constants.priority.PRIORITY_NORMAL);
    } catch {}
  }

  /** Once it returns, nothing more is made. */
  stop(): Promise<void> {
    Atomics.store(this.#shared, STOP, 1);
    this.hurry();
    this.#worker.postMessage({ finish: true } satisfies Ask);
    return this.#exited.promise;
  }
}

/** The thread's end: one folder's things in the order they came. */
class Folder {
  readonly dirs = new Map<string, number | undefined>();
  readonly rest: string[] = [];
  #rows: Made[] = [];
  /** A file that comes in parts, and has more to come. */
  #open: { at: string; fd: number; hash: ContentHash } | undefined;

  constructor(readonly path: string) {}

  /** Its own folders are the only ones it makes things in: nothing that came as a link is followed. */
  #dir(at: string): void {
    if (this.dirs.has(at)) return;
    if (at) this.#dir(at.slice(0, at.lastIndexOf("/")));
    traced("mkdir", "aside", () => mkdirSync(this.path + at, 0o700));
    this.dirs.set(at, undefined);
  }

  #row(row: Made): void {
    if (this.#rows.push(row) === ROWS) this.#flush();
  }
  #flush(): void {
    if (this.#rows.length) this.rest.push(JSON.stringify(this.#rows));
    this.#rows = [];
  }

  add(at: string, entry: Entry, content: Uint8Array): void {
    if (entry.kind === "dir") {
      this.#dir(at);
      this.dirs.set(at, entry.mode!);
      return;
    }
    const path = this.path + at;
    const [part, parts] = entry.part ?? [0, 1];
    if (!part) this.#dir(at.slice(0, at.lastIndexOf("/")));
    if (entry.kind === "link") {
      traced("symlink", "aside", () => symlinkSync(Buffer.from(content), path));
      const { ino, size, mode, mtimeMs, ctimeMs } = traced("lstat", "aside", () => lstatSync(path));
      this.#row({ at, kind: "link", ino, size, mode: mode & 0o777, mtime: mtimeMs, ctime: ctimeMs, hash: Buffer.from(content).toString("base64") });
      return;
    }
    if (part && this.#open?.at !== at) throw new Error(`part ${part} of a file follows no part`);
    const fd = part ? this.#open!.fd : traced("open", "aside", () => openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC, 0o600));
    if (parts > 1 && !part) this.#open = { at, fd, hash: new ContentHash() };
    try {
      traced("write", "aside", () => fill(fd, content, part ? fstatSync(fd).size : 0));
      this.#open?.hash.push(content);
      if (part < parts - 1) return;
      traced("chmod", "aside", () => fchmodSync(fd, entry.mode!));
      traced("utimes", "aside", () => futimesSync(fd, entry.mtime! / 1000, entry.mtime! / 1000));
      const { ino, size, mode, mtimeMs, ctimeMs } = traced("fstat", "aside", () => fstatSync(fd));
      this.#row({ at, kind: "file", ino, size, mode: mode & 0o777, mtime: mtimeMs, ctime: ctimeMs, hash: this.#open ? this.#open.hash.finish() : hashBytes(content) });
      this.#open = undefined;
    } finally {
      if (!this.#open) closeSync(fd);
    }
  }

  built(stopped: () => boolean): Built {
    this.#flush();
    const dirs: string[] = [];
    let some: Made[] = [];
    for (const [at, want] of this.dirs) {
      if (stopped()) throw new Error("stopped");
      const path = this.path + at;
      const now = want ?? 0o755;
      if ((now & 0o700) === 0o700) traced("chmod", "aside", () => chmodSync(path, now));
      const { ino, mode, mtimeMs, ctimeMs } = traced("lstat", "aside", () => lstatSync(path));
      some.push({ at, kind: "dir", ino, size: 0, mode: mode & 0o777, mtime: mtimeMs, ctime: ctimeMs, ...(want === undefined ? {} : { want }) });
      if (some.length === ROWS) dirs.push(JSON.stringify(some.splice(0)));
    }
    if (some.length) dirs.push(JSON.stringify(some));
    return { dirs, rest: this.rest };
  }

  close(): void {
    closeQuietly(this.#open?.fd);
    this.#open = undefined;
  }
}

function serve(port: MessagePort, { fd, owner, shared, late }: Given["unpack"]): void {
  const both = new Int32Array(shared);
  if (late) {
    // The collector's own threads start with the first collection, at the priority of whoever asks for it, and the
    // place's thread waits for them too.
    Bun.gc(true);
    Atomics.store(both, THREAD, Number(readlinkSync("/proc/thread-self").split("/").at(-1)));
    os.setPriority(os.constants.priority.PRIORITY_LOW);
    // Said before the other end knew which thread it is.
    try {
      if (Atomics.load(both, HURRY)) os.setPriority(os.constants.priority.PRIORITY_NORMAL);
    } catch {}
  }
  const stopped = () => Atomics.load(both, STOP) === 1;
  const user = owner && new User(owner);
  const folders: Folder[] = [];
  const work = (ask: Ask): Said => {
    if ("finish" in ask) return { built: folders.map((folder) => folder.built(stopped)) };
    for (const { folder, at, entry, from } of JSON.parse(ask.entries) as Apart[]) {
      if (stopped()) break;
      (folders[folder] ??= new Folder(`${self(fd)}/${folderName(folder)}`)).add(at, entry, ask.data.subarray(from, from + entry.size));
    }
    return { done: true };
  };
  port.on("message", (ask: Ask) => {
    if (stopped()) {
      for (const folder of folders) folder?.close();
      return port.close();
    }
    let said: Said;
    try {
      said = user ? user.as(() => work(ask)) : work(ask);
    } catch (error) {
      const { message, code } = error as NodeJS.ErrnoException;
      said = { failed: { message, code } };
    }
    port.postMessage(said);
  });
}

const given = isMainThread ? undefined : (workerData as Partial<Given> | undefined)?.unpack;
if (given && parentPort) serve(parentPort, given);

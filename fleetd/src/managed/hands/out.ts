// Our lots on their way out. None is kept: a lot is a number and what the index says has changed since the one the keeper
// has, read from the disk as it goes. So a file that a command wrote ten times goes once, and after a cut link one lot
// has all that the keeper lacks.
import { readSync } from "node:fs";
import type { Entry, Lot } from "../../shared/managed/files.ts";
import { type Framed, LIMITS } from "../../shared/managed/wire.ts";
import type { Files, Row } from "./files.ts";
import { type CallKind, closeAfter, denied, isBadFd, shortFd, traced } from "./libc.ts";
import { split, type Tree } from "./tree.ts";

/** Chunk size for file content hashes; kept fixed so hashes stay stable across piece sizes. */
const HASH_BYTES = 4 << 20;
/** Up to a message's data limit so large transfers produce fewer pieces and store objects. */
const PIECE_BYTES = LIMITS.dataBytes;
const PIECE_HEAD = LIMITS.headBytes >> 1;
/** An entry's head but for its path. */
const ENTRY_HEAD = 120;
const TURN_MS = 8;

const EMPTY = Buffer.alloc(0);

/** Up to `size` bytes from where the file is. */
function read(fd: number, size: number, kind: CallKind): Uint8Array {
  const bytes = Buffer.allocUnsafe(size);
  let n = 0;
  while (n < size) {
    const more = traced("read", kind, () => readSync(fd, bytes, n, size - n, null), shortFd(fd));
    if (!more) break;
    n += more;
  }
  return bytes.subarray(0, n);
}

const hashed = (bytes: Uint8Array, seed: bigint): bigint => Bun.hash.wyhash(bytes, seed);

/** The hash of a single-piece file's bytes, matching `hashOf`. Null for empty files. */
export function hashBytes(bytes: Uint8Array): string | null {
  if (!bytes.length) return null;
  let hash = 0n;
  for (let at = 0; at < bytes.length; at += HASH_BYTES) hash = hashed(bytes.subarray(at, at + HASH_BYTES), hash);
  return hash.toString(16);
}

/** Computes the same `HASH_BYTES`-chunked wyhash as `hashOf` as multi-part pieces arrive. */
export class ContentHash {
  #hash = 0n;
  #size = 0;
  #buf: Buffer = Buffer.allocUnsafe(0);

  push(bytes: Uint8Array): void {
    if (!bytes.length) return;
    this.#size += bytes.length;
    if (!this.#buf.length && bytes.length === HASH_BYTES) {
      this.#hash = hashed(bytes, this.#hash);
      return;
    }
    let all: Uint8Array = this.#buf.length ? Buffer.concat([this.#buf, bytes]) : bytes;
    while (all.length >= HASH_BYTES) {
      this.#hash = hashed(all.subarray(0, HASH_BYTES), this.#hash);
      all = all.subarray(HASH_BYTES);
    }
    this.#buf = all.length ? Buffer.from(all) : Buffer.allocUnsafe(0);
  }

  finish(): string | null {
    if (!this.#size) return null;
    if (this.#buf.length) {
      this.#hash = hashed(this.#buf, this.#hash);
      this.#buf = Buffer.allocUnsafe(0);
    }
    return this.#hash.toString(16);
  }
}

/** What nobody may look at is told of by the next look. */
function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (e) {
    if (denied(e)) return undefined;
    throw e;
  }
}

function* hashFile(file: { fd: number; stat: { size: number } } | undefined, kind: CallKind): Generator<void, string | undefined> {
  if (!file) return undefined;
  let err: unknown;
  try {
    let hash = 0n;
    for (let left = file.stat.size; left > 0; left -= HASH_BYTES) {
      hash = hashed(read(file.fd, Math.min(left, HASH_BYTES), kind), hash);
      yield;
    }
    return hash.toString(16);
  } catch (e) {
    err = e;
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  } finally {
    closeAfter(file.fd, kind, err);
  }
}

/** The hash of a file's bytes, as `outgoing` makes it, a piece at a time. */
export function* hashOf(tree: Tree, path: string): Generator<void, string | undefined> {
  return yield* hashFile(tree.open(path), "file");
}

/** The same for a file already moved out of the watched folders (e.g. in `bin`). */
export function* hashAt(tree: Tree, at: string): Generator<void, string | undefined> {
  return yield* hashFile(tree.openAt(at), "bin");
}

/** The pieces of a lot with everything that changed after the lot `after`. */
export function* outgoing(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">): Generator<Framed<Lot>, void> {
  let caught: unknown;
  try {
    yield* outgoingLot(files, tree, lot);
  } catch (e) {
    caught = e;
    throw e;
  } finally {
    try {
      if (!isBadFd(caught)) files.heal();
      else tree.forget();
    } catch (e) {
      tree.forget();
      if (caught === undefined) throw e;
    }
  }
}

function* outgoingLot(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">): Generator<Framed<Lot>, void> {
  let piece = 0;
  let entries: Entry[] = [];
  let data: Uint8Array[] = [];
  let bytes = 0;
  let head = 0;
  /** What this lot has said is no folder: that takes along what was in it. */
  const none = new Set<string>();
  const hashes: { row: Row; hash: string }[] = [];
  let until = 0;
  const cut = (last: boolean): Framed<Lot> => {
    files.heal();
    if (hashes.length) {
      files.sentMany(hashes);
      hashes.length = 0;
    }
    const out = { message: { t: "lot" as const, ...lot, piece: piece++, last, entries }, data: Buffer.concat(data) };
    entries = [];
    data = [];
    bytes = head = 0;
    return out;
  };
  const resume = (): void => {
    files.markSlice();
    until = performance.now() + TURN_MS;
  };
  const send = function* (): Generator<Framed<Lot>, void> {
    yield cut(false);
    resume();
  };
  const entryHead = (path: string): number => Buffer.byteLength(JSON.stringify(path)) + ENTRY_HEAD;
  const needsCut = (path: string, contentBytes = 0): boolean =>
    entries.length > 0 &&
    (entries.length >= LIMITS.entries || head + entryHead(path) > PIECE_HEAD || bytes + contentBytes > PIECE_BYTES);
  const add = (entry: Entry, content: Uint8Array = EMPTY): void => {
    entries.push(entry);
    if (content.length) data.push(content);
    bytes += content.length;
    head += entryHead(entry.path);
  };

  resume();
  for (const path of files.changes(lot.after)) {
    if (performance.now() >= until) {
      files.heal();
      resume();
    }
    // As it is by now: what changed once more comes again with its next lot.
    const row = files.get(path);
    const goes = row && files.goes(row);
    if (!goes) continue;
    if (entries.length >= LIMITS.entries || head >= PIECE_HEAD || bytes >= PIECE_BYTES) {
      yield* send();
    }
    if (goes === "gone") {
      if (!none.has(split(path).dir)) {
        if (needsCut(path)) yield* send();
        add({ path, kind: "gone", size: 0 });
      }
      none.add(path);
    } else if (row.kind === "dir") {
      if (needsCut(path)) yield* send();
      add({ path, kind: "dir", mode: row.mode, size: 0 });
    } else if (row.kind === "link") {
      const target = attempt(() => tree.link(path));
      if (target) {
        if (needsCut(path, target.length)) yield* send();
        add({ path, kind: "link", size: target.length }, target);
        none.add(path);
      }
      if (attempt(() => tree.stat(path))?.ino !== row.ino) files.unsure(row);
      else if (target?.length) hashes.push({ row, hash: target.toString("base64") });
    } else if (row.bytes <= lot.after) {
      if (needsCut(path)) yield* send();
      add({ path, kind: "same", mode: row.mode, mtime: Math.round(row.mtime), size: 0 });
    } else {
      const file = tree.open(path);
      if (file?.stat.ino !== row.ino || file.stat.mtimeMs !== row.mtime || file.stat.size !== row.size) files.unsure(row);
      if (!file) continue;
      let err: unknown;
      let sentPart = false;
      try {
        const { size, mtimeMs, mode } = file.stat;
        // A running build can outgrow its share between the scan and this open. The next look weighs it again.
        if (files.work && size > row.size) continue;
        const entry = { path, kind: "file" as const, mode: mode & 0o777, mtime: Math.round(mtimeMs) };
        const parts = Math.max(Math.ceil(size / PIECE_BYTES), 1);
        if (needsCut(path, size)) yield* send();
        const keep = files.hashed(row, size);
        let hash: string | null = null;
        if (parts === 1) {
          const some = read(file.fd, size, "file");
          if (keep) hash = hashBytes(some);
          add({ ...entry, size: some.length }, some);
        } else {
          const hasher = keep ? new ContentHash() : undefined;
          for (let part = 0; part < parts; part++) {
            // One that shrinks meanwhile has emptier parts, and comes again.
            const some = read(file.fd, Math.min(size - part * PIECE_BYTES, PIECE_BYTES), "file");
            hasher?.push(some);
            add({ ...entry, size: some.length, part: [part, parts] }, some);
            if (part < parts - 1) {
              sentPart = true;
              yield* send();
            }
          }
          hash = hasher?.finish() ?? null;
        }
        none.add(path);
        if (hash) hashes.push({ row, hash });
      } catch (e) {
        err = e;
        if (!sentPart && (e as NodeJS.ErrnoException).code === "ENOENT") {
          files.unsure(row);
          continue;
        }
        throw e;
      } finally {
        closeAfter(file.fd, "file", err);
      }
    }
  }
  yield cut(true);
}

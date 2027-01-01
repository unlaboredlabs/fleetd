// Our lots on their way out. None is kept: a lot is a number and what the index says has changed since the one the keeper
// has, read from the disk as it goes. So a file that a command wrote ten times goes once, and after a cut link one lot
// has all that the keeper lacks.
import { fstatSync, readSync, type Stats } from "node:fs";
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

/** Up to `size` bytes from `offset` (or the current file offset when null). */
function read(fd: number, size: number, kind: CallKind, offset: number | null = null): Uint8Array {
  const bytes = Buffer.allocUnsafe(size);
  let n = 0;
  while (n < size) {
    const more = traced("read", kind, () => readSync(fd, bytes, n, size - n, offset === null ? null : offset + n), shortFd(fd));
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

function readPiece(file: { fd: number; stat: Stats }, offset: number, want: number, kind: CallKind, stat: boolean): { bytes: Uint8Array; post?: Stats } | undefined {
  let err: unknown;
  try {
    const bytes = read(file.fd, want, kind, offset);
    return { bytes, post: stat && bytes.length === want ? traced("fstat", kind, () => fstatSync(file.fd), shortFd(file.fd)) : undefined };
  } catch (e) {
    err = e;
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  } finally {
    closeAfter(file.fd, kind, err);
  }
}

function* hashChunks(open: () => { fd: number; stat: Stats } | undefined, kind: CallKind): Generator<void, string | undefined> {
  let ino: number | undefined;
  let size = 0;
  let post0: Stats | undefined;
  let hash = 0n;
  for (let offset = 0; ; ) {
    const file = open();
    if (!file) return undefined;
    if (ino === undefined) {
      ({ ino, size } = file.stat);
      if (size === 0) {
        closeAfter(file.fd, kind, undefined);
        return "0";
      }
    } else if (
      file.stat.ino !== ino ||
      (post0 && (file.stat.size !== size || file.stat.mtimeMs !== post0.mtimeMs || file.stat.ctimeMs !== post0.ctimeMs))
    ) {
      closeAfter(file.fd, kind, undefined);
      return undefined;
    }
    const want = Math.min(size - offset, HASH_BYTES);
    const more = offset + want < size;
    const got = readPiece(file, offset, want, kind, (offset === 0 && more) || (!more && offset > 0));
    if (!got || got.bytes.length !== want) return undefined;
    if (offset === 0 && more) {
      if (got.post!.size !== size) return undefined;
      post0 = got.post;
    } else if (!more && post0 && (got.post!.size !== size || got.post!.mtimeMs !== post0.mtimeMs || got.post!.ctimeMs !== post0.ctimeMs)) {
      return undefined;
    }
    hash = hashed(got.bytes, hash);
    offset += want;
    if (!more) return hash.toString(16);
    yield;
  }
}

/** The hash of a file's bytes, as `outgoing` makes it, a piece at a time. */
export function* hashOf(tree: Tree, path: string): Generator<void, string | undefined> {
  return yield* hashChunks(() => tree.open(path), "file");
}

/** The same for a file already moved out of the watched folders (e.g. in `bin`). */
export function* hashAt(tree: Tree, at: string): Generator<void, string | undefined> {
  return yield* hashChunks(() => tree.openAt(at), "bin");
}

export type OutgoingOptions = {
  /** Stop copying files in resting folders on FUSE while writers are active. */
  pause?: (path: string) => boolean;
  /** Called before a piece goes out with rows deferred back to `LATER`. */
  onPause?: (rows: readonly Row[]) => void;
  /** Yield `undefined` between time slices so a caller can handle new commands or output. */
  slice?: boolean;
};

/** The pieces of a lot with everything that changed after the lot `after`. */
export function outgoing(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">): Generator<Framed<Lot>, void>;
export function outgoing(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">, options: OutgoingOptions & { slice: true }): Generator<Framed<Lot> | undefined, void>;
export function outgoing(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">, options?: OutgoingOptions): Generator<Framed<Lot>, void>;
export function* outgoing(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">, options?: OutgoingOptions): Generator<Framed<Lot> | undefined, void> {
  let caught: unknown;
  try {
    yield* outgoingLot(files, tree, lot, options);
  } catch (e) {
    caught = e;
    throw e;
  } finally {
    try {
      if (!isBadFd(caught)) files.heal();
      else tree.forget(caught);
    } catch (e) {
      tree.forget(caught ?? e);
      if (caught === undefined) throw e;
    }
  }
}

function* outgoingLot(files: Files, tree: Tree, lot: Pick<Lot, "no" | "after" | "seen">, options?: OutgoingOptions): Generator<Framed<Lot> | undefined, void> {
  let piece = 0;
  let entries: Entry[] = [];
  let data: Uint8Array[] = [];
  let bytes = 0;
  let head = 0;
  /** What this lot has said is no folder: that takes along what was in it. */
  const none = new Set<string>();
  const hashes: { row: Row; hash: string }[] = [];
  const deferred: Row[] = [];
  let until = 0;
  const cut = (last: boolean): Framed<Lot> => {
    files.heal();
    files.notices.read();
    if (hashes.length) {
      files.sentMany(hashes);
      hashes.length = 0;
    }
    if (deferred.length) options?.onPause?.(deferred.splice(0));
    const out = { message: { t: "lot" as const, ...lot, piece: piece++, last, entries }, data: Buffer.concat(data) };
    entries = [];
    data = [];
    bytes = head = 0;
    return out;
  };
  const resume = (): void => {
    until = performance.now() + TURN_MS;
  };
  const send = function* (): Generator<Framed<Lot>, void> {
    yield cut(false);
    tree.forget();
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

  const shouldPause = (row: Row, path: string): boolean => {
    if (row.held !== 0 || !options?.pause?.(path)) return false;
    tree.forget();
    deferred.push(row);
    return true;
  };

  tree.forget();
  resume();
  for (const path of files.changes(lot.after)) {
    if (performance.now() >= until) {
      if (options?.slice) {
        if (deferred.length) options.onPause?.(deferred.splice(0));
        tree.forget();
        yield undefined;
        tree.forget();
      } else {
        files.heal();
      }
      resume();
    }
    // As it is by now: what changed once more comes again with its next lot.
    const row = files.get(path);
    const goes = row && files.goes(row);
    if (!goes) continue;
    if (goes === "gone" && none.has(split(path).dir)) {
      none.add(path);
      continue;
    }
    if (shouldPause(row, path)) continue;
    if (entries.length >= LIMITS.entries || head >= PIECE_HEAD || bytes >= PIECE_BYTES) {
      yield* send();
      if (shouldPause(row, path)) continue;
    }
    if (goes === "gone") {
      if (needsCut(path)) {
        yield* send();
        if (shouldPause(row, path)) continue;
      }
      add({ path, kind: "gone", size: 0 });
      none.add(path);
    } else if (row.kind === "dir") {
      if (needsCut(path)) {
        yield* send();
        if (shouldPause(row, path)) continue;
      }
      add({ path, kind: "dir", mode: row.mode, size: 0 });
    } else if (row.kind === "link") {
      if (needsCut(path)) {
        yield* send();
        if (shouldPause(row, path)) continue;
      }
      const target = attempt(() => tree.link(path));
      if (target) {
        if (needsCut(path, target.length)) {
          yield* send();
          if (shouldPause(row, path)) continue;
        }
        add({ path, kind: "link", size: target.length }, target);
        none.add(path);
      }
      if (!target || attempt(() => tree.stat(path))?.ino !== row.ino) files.unsure(row);
      else if (target.length) hashes.push({ row, hash: target.toString("base64") });
    } else if (row.bytes <= lot.after) {
      if (needsCut(path)) {
        yield* send();
        if (shouldPause(row, path)) continue;
      }
      add({ path, kind: "same", mode: row.mode, mtime: Math.round(row.mtime), size: 0 });
    } else {
      if (needsCut(path, row.size)) {
        yield* send();
        if (shouldPause(row, path)) continue;
      }
      const first = tree.open(path);
      if (first?.stat.ino !== row.ino || first.stat.mtimeMs !== row.mtime || first.stat.size !== row.size) files.unsure(row);
      if (!first) continue;
      const { ino, mtimeMs, mode } = first.stat;
      if (files.work && (ino !== Math.abs(row.ino) || first.stat.size < row.size)) {
        closeAfter(first.fd, "file", undefined);
        continue;
      }
      // A growing log can change at every open. Send only what fit at the scan and leave the rest for the next look.
      const size = files.work ? row.size : first.stat.size;
      const parts = Math.max(Math.ceil(size / PIECE_BYTES), 1);
      const want0 = Math.min(size, PIECE_BYTES);
      const got0 = readPiece(first, 0, want0, "file", parts > 1);
      if (!got0) {
        files.unsure(row);
        continue;
      }
      const entry = { path, kind: "file" as const, mode: mode & 0o777, mtime: Math.round(mtimeMs) };
      if (needsCut(path, size)) yield* send();
      const keep = row.ino > 0 && size === first.stat.size && files.hashed(row, size);
      let changed = got0.bytes.length < want0;
      if (changed) files.unsure(row);
      let hash: string | null = null;
      if (parts === 1) {
        if (keep && !changed) hash = hashBytes(got0.bytes);
        add({ ...entry, size: got0.bytes.length }, got0.bytes);
      } else {
        const post0 = got0.post;
        let hashOk = keep && !changed && post0?.size === size;
        const hasher = hashOk ? new ContentHash() : undefined;
        hasher?.push(got0.bytes);
        add({ ...entry, size: got0.bytes.length, part: [0, parts] }, got0.bytes);
        got0.bytes = EMPTY;
        yield* send();
        for (let part = 1; part < parts; part++) {
          const want = Math.min(size - part * PIECE_BYTES, PIECE_BYTES);
          let some: Uint8Array = EMPTY;
          if (!changed) {
            if (row.held === 0 && options?.pause?.(path)) {
              tree.forget();
              changed = true;
              files.unsure(row);
              deferred.push(row);
            } else {
              const next = tree.open(path);
              if (!next || next.stat.ino !== ino) {
                if (next) closeAfter(next.fd, "file", undefined);
                changed = true;
                files.unsure(row);
              } else {
                const got = readPiece(next, part * PIECE_BYTES, want, "file", part === parts - 1 && hashOk);
                if (!got || got.bytes.length < want) {
                  changed = true;
                  files.unsure(row);
                  some = got?.bytes ?? EMPTY;
                } else {
                  some = got.bytes;
                  if (got.post && post0 && (got.post.size !== post0.size || got.post.mtimeMs !== post0.mtimeMs || got.post.ctimeMs !== post0.ctimeMs)) hashOk = false;
                }
              }
            }
          }
          // One that changes or shrinks meanwhile has emptier parts, and comes again.
          if (!changed && hashOk) hasher?.push(some);
          add({ ...entry, size: some.length, part: [part, parts] }, some);
          if (part < parts - 1) yield* send();
        }
        if (!changed && hashOk) hash = hasher?.finish() ?? null;
      }
      none.add(path);
      if (hash) hashes.push({ row, hash });
    }
  }
  yield cut(true);
}

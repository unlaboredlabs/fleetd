// Our lots on their way out. None is kept: a lot is a number and what the index says has changed since the one the keeper
// has, read from the disk as it goes. So a file that a command wrote ten times goes once, and after a cut link one lot
// has all that the keeper lacks.
import { readSync, type Stats } from "node:fs";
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

type Identity = Pick<Stats, "ino" | "size" | "mtimeMs" | "ctimeMs">;
const sameIdentity = (a: Identity, b: Identity): boolean =>
  a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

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

function* hashChunks(open: () => { fd: number; stat: Stats } | undefined, kind: CallKind): Generator<void, string | undefined> {
  let ident: Identity | undefined;
  let hash = 0n;
  let offset = 0;
  for (;;) {
    const file = open();
    if (!file) return undefined;
    let err: unknown;
    let more = false;
    try {
      const { stat } = file;
      if (!ident) {
        ident = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
        if (ident.size === 0) return "0";
      } else if (!sameIdentity(ident, stat)) {
        return undefined;
      }
      const want = Math.min(ident.size - offset, HASH_BYTES);
      const some = read(file.fd, want, kind, offset);
      if (some.length !== want) return undefined;
      hash = hashed(some, hash);
      offset += some.length;
      more = offset < ident.size;
    } catch (e) {
      err = e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    } finally {
      closeAfter(file.fd, kind, err);
    }
    yield;
    if (!more) return hash.toString(16);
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
      if (needsCut(path, row.size)) yield* send();
      const first = tree.open(path);
      if (first?.stat.ino !== row.ino || first.stat.mtimeMs !== row.mtime || first.stat.size !== row.size) files.unsure(row);
      if (!first) continue;
      const { ino, size, mtimeMs, ctimeMs, mode } = first.stat;
      const ident: Identity = { ino, size, mtimeMs, ctimeMs };
      const parts = Math.max(Math.ceil(size / PIECE_BYTES), 1);
      const want0 = Math.min(size, PIECE_BYTES);
      let firstBytes: Uint8Array = EMPTY;
      let err: unknown;
      let skipped = false;
      try {
        // A running build can outgrow its share between the scan and this open. The next look weighs it again.
        if (files.work && size > row.size) skipped = true;
        else firstBytes = read(first.fd, want0, "file", 0);
      } catch (e) {
        err = e;
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          files.unsure(row);
          skipped = true;
        } else throw e;
      } finally {
        closeAfter(first.fd, "file", err);
      }
      if (skipped) continue;
      const entry = { path, kind: "file" as const, mode: mode & 0o777, mtime: Math.round(mtimeMs) };
      if (needsCut(path, size)) yield* send();
      const keep = files.hashed(row, size);
      let changed = firstBytes.length < want0;
      if (changed) files.unsure(row);
      let hash: string | null = null;
      if (parts === 1) {
        if (keep && !changed) hash = hashBytes(firstBytes);
        add({ ...entry, size: firstBytes.length }, firstBytes);
      } else {
        const hasher = keep && !changed ? new ContentHash() : undefined;
        hasher?.push(firstBytes);
        add({ ...entry, size: firstBytes.length, part: [0, parts] }, firstBytes);
        firstBytes = EMPTY;
        yield* send();
        for (let part = 1; part < parts; part++) {
          const want = Math.min(size - part * PIECE_BYTES, PIECE_BYTES);
          let some: Uint8Array = EMPTY;
          if (!changed) {
            const next = tree.open(path);
            if (!next) {
              changed = true;
              files.unsure(row);
            } else {
              let nextErr: unknown;
              try {
                if (!sameIdentity(ident, next.stat)) {
                  changed = true;
                  files.unsure(row);
                } else {
                  some = read(next.fd, want, "file", part * PIECE_BYTES);
                  if (some.length < want) {
                    changed = true;
                    files.unsure(row);
                  }
                }
              } catch (e) {
                nextErr = e;
                if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                  changed = true;
                  files.unsure(row);
                  some = EMPTY;
                } else throw e;
              } finally {
                closeAfter(next.fd, "file", nextErr);
              }
            }
          }
          // One that changes or shrinks meanwhile has emptier parts, and comes again.
          if (!changed) hasher?.push(some);
          add({ ...entry, size: some.length, part: [part, parts] }, some);
          if (part < parts - 1) yield* send();
        }
        if (!changed) hash = hasher?.finish() ?? null;
      }
      none.add(path);
      if (hash) hashes.push({ row, hash });
    }
  }
  yield cut(true);
}

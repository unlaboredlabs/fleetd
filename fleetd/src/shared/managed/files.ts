// The files, which have one owner at a time: the command box, where the coding program edits them, or the computer,
// while a command there works on them. Whoever isn't the owner has a copy, kept in step by lots.
//
// A lot is every change since the one before it, in one or more pieces. Ours are numbered by their line in the
// record. A place counts its own, on its disk, and never gives a number twice. A receiver holds each side's lots up
// to one number, and `take` says what to do with the next. It keeps the pieces of a lot aside and moves them into
// place only when the last one is in: a hand-over cut halfway changed nothing, and is sent again from its start.
import { BadMessage, LIMITS, list, oneOf, record, whole, yes } from "./wire.ts";

/** Who owns the files. The computer does from the saved `begin` of an operation there until its end is saved with
 * all its lots, or, if it `left` something, until the computer says that is gone. The record holds these facts and
 * nothing else says who owns them, so a link that breaks moves nothing. */
export function owner(onComputer: Iterable<{ ended: boolean; left: boolean }>): "box" | "computer" {
  for (const op of onComputer) if (!op.ended || op.left) return "computer";
  return "box";
}

/** One file as it is now. Everything named `path` that isn't this is gone: a folder's place taken by a file, say. */
export type Entry = {
  /** Absolute, the same on both sides, in UTF-8. */
  path: string;
  kind: "gone" | "dir" | "file" | "link";
  /** The permission bits, 0 to 0o777, of a dir or file. */
  mode?: number;
  /** Milliseconds, of a file. */
  mtime?: number;
  /** Its bytes in this message's data, which holds the entries' bytes one after the other: a file's content, a link's target. */
  size: number;
  /** A file too large for one message: which part this is, from 0, of how many. Its parts follow each other. */
  part?: [number, number];
};

/** A piece of a lot; the entries' bytes come as its data. Goes either way. */
export type Lot = {
  t: "lot";
  no: number;
  /** The lot this one builds on. 0: on nothing, the whole of the files, and what isn't in it goes. */
  after: number;
  /** From 0. Piece 0 begins the lot anew. */
  piece: number;
  last: boolean;
  entries: Entry[];
};

/** The answer to a lot: it is kept (our side: in the record; a place: on its disk, applied). */
export type Got = {
  t: "got";
  no: number;
  /** Paths that changed here since: these stay as they are here, and the sender's version isn't applied. */
  refused: string[];
};

/** What a receiver that holds lots up to `held` does with one. "again": it has it, and says `got` as it did then.
 * "gap": one before it is missing, so it isn't taken; the sender starts again after the next `ready`. */
export function take(lot: Pick<Lot, "no" | "after">, held: number): "take" | "again" | "gap" {
  if (lot.no <= held) return "again";
  return lot.after <= held ? "take" : "gap";
}

const PATH_BYTES = 4_096;
const text = new TextEncoder();

/** An absolute path with nothing in it to resolve. Whether it is one the lot may touch is for `under`. */
export function path(v: unknown, what: string): string {
  if (typeof v !== "string" || !v.startsWith("/") || v.includes("\0") || !v.isWellFormed() || text.encode(v).length > PATH_BYTES) throw new BadMessage(`${what} isn't an absolute path`);
  if (v.slice(1).split("/").some((name) => name === "" || name === "." || name === "..")) throw new BadMessage(`${what} isn't a plain path`);
  return v;
}

/** Whether `path` is one of `roots` or in it. By name only: a receiver also never goes through a link to write. */
export const under = (path: string, roots: readonly string[]): boolean => roots.some((root) => path === root || path.startsWith(`${root}/`));

function entry(v: unknown, what: string): Entry {
  const e = record(v, what);
  const kind = oneOf(e.kind, ["gone", "dir", "file", "link"], `${what}.kind`);
  const out: Entry = { path: path(e.path, `${what}.path`), kind, size: whole(e.size, `${what}.size`, 0, LIMITS.dataBytes) };
  if (kind !== "file" && kind !== "link" && out.size) throw new BadMessage(`${what} is a ${kind} with bytes`);
  if (kind === "link" && (!out.size || out.size > PATH_BYTES)) throw new BadMessage(`${what} is a link to nothing`);
  if (kind === "file" || kind === "dir") out.mode = whole(e.mode, `${what}.mode`, 0, 0o777);
  if (kind === "file") {
    out.mtime = whole(e.mtime, `${what}.mtime`, Number.MIN_SAFE_INTEGER);
    if (e.part !== undefined) {
      const [part, of] = list(e.part, `${what}.part`, whole, 2);
      if (part === undefined || of === undefined || part >= of) throw new BadMessage(`${what}.part is none`);
      out.part = [part, of];
    }
  }
  return out;
}

export function lot(m: Record<string, unknown>, data: Uint8Array): Lot {
  const entries = list(m.entries, "entries", entry);
  if (entries.reduce((sum, e) => sum + e.size, 0) !== data.length) throw new BadMessage("a lot whose sizes aren't its data's");
  const no = whole(m.no, "no", 1);
  return { t: "lot", no, after: whole(m.after, "after", 0, no - 1), piece: whole(m.piece, "piece"), last: yes(m.last, "last"), entries };
}

export const got = (m: Record<string, unknown>): Got => ({ t: "got", no: whole(m.no, "no", 1), refused: list(m.refused, "refused", path) });

// The files, which have one owner at a time: the command box, where the coding program edits them, or the computer,
// while a command there works on them. Whoever isn't the owner has a copy, kept in step by lots. Both are places
// (./operation.ts): each collects every change in its folder, whoever made it, and our side passes the one's lots on to the
// other.
//
// A lot is every change since the one before it, in one or more pieces. Ours are numbered by their line in the
// record. A place counts its own, on its disk, and never gives a number twice. A receiver holds each side's lots up
// to one number, and `take` says what to do with the next. It keeps the pieces of a lot aside and moves them into
// place only when the last one is in: a hand-over cut halfway changed nothing, and is sent again from its start.
//
// A new disk either starts from what the agent's record builds on, a commit of its repository, and says it holds our
// lots up to that line; or its first lot is the whole of the files. Every command there needs that first.
//
// When both places changed the same files (`meets`), the computer's version stands, whichever came first. The record
// decides that, as it saves a lot whose sender hadn't `seen` the other's change: the other version is kept there to be
// read, and the agent is told. What our side passes on is what stands. A place decides only one thing: it refuses a
// path where it has a change that the lot's sender hadn't seen. That whole path then belongs to its next lot, though
// nothing else changed, since what stayed there can be more than the change alone says, and both sides have to end the
// same. It is read as that lot is made: until then only what was really changed there refuses anything, and from then on
// all that the lot says does, until it was seen. A folder that is there goes as a `dir`, which removes nothing in it.
//
// A path that both made the same isn't refused, but the place still has a change there that the sender hadn't seen, and
// refuses the next one made without it. A folder that went there and was made again counts as removed. Nothing is taken
// in a file that stays.
import { BadMessage, LIMITS, list, maybe, oneOf, record, whole, yes } from "./wire.ts";

/** Who owns the files. The computer does from the saved `begin` of an operation there until its end is saved with
 * all its lots, or, if it `left` something, until the computer says that is gone. The record holds these facts and
 * nothing else says who owns them, so a link that breaks moves nothing. */
export function owner(onComputer: Iterable<{ ended: boolean; left: boolean }>): "box" | "computer" {
  for (const op of onComputer) if (!op.ended || op.left) return "computer";
  return "box";
}

/** Folders that are kept in step besides the working folder: the temporary one, and `$TMPDIR` on both sides; and for a bot
 * the home its commands have, with its sign-ins and settings. Their files are passed on only between two ends that both
 * name the folder (`also` in `hello` and `ready`), and only a few of them: what is too large stays where it was made
 * (`End.stays`), and is gone for the other side. */
export const TMP = "/tmp";
export const HOME = "/home/fleetd";
export const ALSO = [TMP, HOME] as const;
/** Whether whoever works in this folder has the home kept in step: a bot, whose own folder is its for good. An agent's is
 * below `work`, made for one job. */
export const keepsHome = (work: string): boolean => work.startsWith(`${HOME}/`) && !work.startsWith(`${HOME}/work/`);

/** The record's first line: what its files are built on. A new disk that is made with that holds our lots up to here. */
export const BASE = 1;

/** One file as it is now. Everything named `path` that isn't this is gone: a folder's place taken by a file, say. A lot's
 * entries are applied in their order, and one path may come twice: a folder `gone`, then what is in it now. */
export type Entry = {
  /** Absolute, the same on both sides, in UTF-8. */
  path: string;
  /** "same": a file whose bytes haven't changed, only its mode or mtime (git does that to a pack it writes again). A
   * receiver without that file leaves this out if its own side removed it in a lot past `seen`: the file then comes
   * whole in a later lot. Otherwise it has another copy than the sender thinks: it throws, and makes no empty one. */
  kind: "gone" | "dir" | "file" | "same" | "link";
  /** The permission bits, 0 to 0o777, of a dir, file or same. */
  mode?: number;
  /** Milliseconds, of a file or same. */
  mtime?: number;
  /** Its bytes in this message's data, which holds the entries' bytes one after the other: a file's content, a link's target. */
  size: number;
  /** A file too large for one message: which part this is, from 0, of how many. Its parts follow each other. */
  part?: [number, number];
};

/** A piece of a lot, within LIMITS in entries, head and data alike; the entries' bytes come as its data. Goes either way. */
export type Lot = {
  t: "lot";
  no: number;
  /** The lot this one builds on. 0 is none. For a lot of ours that means the whole of the files, and what isn't in it goes. */
  after: number;
  /** The newest of the receiver's own lots the sender had when it made these changes. */
  seen: number;
  /** From 0. Piece 0 begins the lot anew. */
  piece: number;
  last: boolean;
  /** True only for a fresh disk's first replay, before any agent has run on it. */
  initial?: boolean;
  /** To a place that said so in `ready`: files the program there doesn't wait for, as installed packages. Whole folders of
   * them are built beside everything else and after it, and the lot counts once they are in. Each piece has its `piece` in
   * answer: a sender with more than LATE of them on the way keeps the place from the rest of its work. */
  late?: boolean;
  entries: Entry[];
};

export const LATE = 2;

/** From a place: it is through with this piece of a `late` lot, though the lot doesn't count yet. */
export type Piece = { t: "piece"; no: number; piece: number };

/** The answer to a lot: it is kept (our side: in the record; a place: on its disk, applied). It goes in pieces as a lot
 * does (`answer`), and counts once the last is in. A place gives it again after `ready`, for lots past hello's `us`. */
export type Got = {
  t: "got";
  no: number;
  /** It answers every lot past this one up to `no`, of which only `no` had paths refused. `take` says whether it is next. */
  after: number;
  piece: number;
  last: boolean;
  /** Paths of the lot that meet a change a place made in a lot of its own past `seen`, or since: they stay as they are
   * there. Our side refuses none. */
  refused: string[];
  /** With the last piece of the answer to a new disk's first lot, or to a `late` one: where its time went, for our log. */
  spent?: Spent;
};

/** From a lot's first piece to its answer, in milliseconds, and the machine it was on: its processors' time in the
 * place's program, with nothing to do but wait for the disk, and given to others by their host. */
export type Spent = { entries: number; ms: number; program: number; disk: number; stolen: number; processors: number; places: number };

/** Whether two changes, one of each side, can't both stand: they are of one path, or one is in a folder that the other
 * removed or put something else in the place of. The caller leaves out two that made the same of a path. */
export function meets(a: Pick<Entry, "path" | "kind">, b: Pick<Entry, "path" | "kind">): boolean {
  return a.path === b.path || (a.kind !== "dir" && under(b.path, [a.path])) || (b.kind !== "dir" && under(a.path, [b.path]));
}

/** What a receiver that holds lots up to `held` does with one. "again": it has it, and says `got` as it did then.
 * "gap": one before it is missing, so it isn't taken; the sender starts again after the next `ready`. */
export function take(lot: Pick<Lot, "no" | "after">, held: number): "take" | "again" | "gap" {
  if (lot.no <= held) return "again";
  return lot.after <= held ? "take" : "gap";
}

const PATH_BYTES = 4_096;
const text = new TextEncoder();

/** The pieces of an answer, each within LIMITS however many paths were refused. */
export function* answer({ no, after }: Pick<Lot, "no" | "after">, refused: readonly string[], spent?: Spent): Generator<Got> {
  let piece = 0;
  let some: string[] = [];
  let size = 0;
  for (const path of refused) {
    const more = text.encode(JSON.stringify(path)).length + 1;
    if (some.length === LIMITS.entries || size + more > LIMITS.headBytes / 2) {
      yield { t: "got", no, after, piece: piece++, last: false, refused: some };
      some = [];
      size = 0;
    }
    some.push(path);
    size += more;
  }
  yield { t: "got", no, after, piece, last: true, refused: some, ...(spent && { spent }) };
}

/** Paths as an agent is told of them: LIMITS.names at most. Where there are more, a folder stands for those in it. */
export function named(paths: readonly string[]): string[] {
  const parts = [...new Set(paths)].map((path) => path.split("/"));
  const at = (depth: number) => [...new Set(parts.map((names) => names.slice(0, depth + 1).join("/") || "/"))];
  // The deepest cut that leaves few enough.
  let [low, high] = [0, parts.reduce((most, names) => Math.max(most, names.length - 1), 0)];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (at(middle).length > LIMITS.names) high = middle - 1;
    else low = middle;
  }
  return at(low);
}

/** An absolute path with nothing in it to resolve, below "/". Whether it is one the lot may touch is for `under`. */
export function path(v: unknown, what: string): string {
  if (typeof v !== "string" || !v.startsWith("/") || v.includes("\0") || !v.isWellFormed() || text.encode(v).length > PATH_BYTES) throw new BadMessage(`${what} isn't an absolute path`);
  if (v.slice(1).split("/").some((name) => name === "" || name === "." || name === "..")) throw new BadMessage(`${what} isn't a plain path`);
  return v;
}

/** A folder that may also be "/". */
export const folder = (v: unknown, what: string): string => (v === "/" ? "/" : path(v, what));

/** Whether `path` is one of `roots` or in it. By name only: a receiver also never goes through a link to write. */
export const under = (path: string, roots: readonly string[]): boolean => roots.some((root) => path === root || path.startsWith(`${root}/`));

function entry(v: unknown, what: string): Entry {
  const e = record(v, what);
  const kind = oneOf(e.kind, ["gone", "dir", "file", "same", "link"], `${what}.kind`);
  const out: Entry = { path: path(e.path, `${what}.path`), kind, size: whole(e.size, `${what}.size`, 0, LIMITS.dataBytes) };
  if (kind !== "file" && kind !== "link" && out.size) throw new BadMessage(`${what} is a ${kind} with bytes`);
  if (kind === "link" && (!out.size || out.size > PATH_BYTES)) throw new BadMessage(`${what} is a link to nothing`);
  if (kind === "file" || kind === "same" || kind === "dir") out.mode = whole(e.mode, `${what}.mode`, 0, 0o777);
  if (kind === "file" || kind === "same") out.mtime = whole(e.mtime, `${what}.mtime`, Number.MIN_SAFE_INTEGER);
  if (kind === "file" && e.part !== undefined) {
    const [part, of] = list(e.part, `${what}.part`, whole, 2);
    if (part === undefined || of === undefined || part >= of) throw new BadMessage(`${what}.part is none`);
    out.part = [part, of];
  }
  return out;
}

export function lot(m: Record<string, unknown>, data: Uint8Array): Lot {
  const entries = list(m.entries, "entries", entry);
  if (entries.reduce((sum, e) => sum + e.size, 0) !== data.length) throw new BadMessage("a lot whose sizes aren't its data's");
  const no = whole(m.no, "no", 1);
  return { t: "lot", no, after: whole(m.after, "after", 0, no - 1), seen: whole(m.seen, "seen"), piece: whole(m.piece, "piece"), last: yes(m.last, "last"), ...maybe(m, "initial", yes), ...maybe(m, "late", yes), entries };
}

export const piece = (m: Record<string, unknown>): Piece => ({ t: "piece", no: whole(m.no, "no", 1), piece: whole(m.piece, "piece") });

export function got(m: Record<string, unknown>): Got {
  const no = whole(m.no, "no", 1);
  return { t: "got", no, after: whole(m.after, "after", 0, no - 1), piece: whole(m.piece, "piece"), last: yes(m.last, "last"), refused: list(m.refused, "refused", path), ...maybe(m, "spent", spent) };
}

function spent(v: unknown, what: string): Spent {
  const of = record(v, what);
  const n = (key: keyof Spent) => whole(of[key], `${what}.${key}`);
  return { entries: n("entries"), ms: n("ms"), program: n("program"), disk: n("disk"), stolen: n("stolen"), processors: n("processors"), places: n("places") };
}

// Both ends of the messages in src/shared/managed, in memory, for the tests of whoever writes one of them: FakePlace
// stands in for a command box or a computer, FakeKeeper for the side with the record, FakeServer and FakePool for a
// server and the service that fills it. `link` joins two ends and can drop, repeat, delay or cut any message.
//
// Nothing here waits: a message is delivered, and what it leads to done, before `send` returns. An end that lost a
// message finds out on the next link, so a test that breaks one joins the ends again.
import type { Clock } from "../src/shared/clock.ts";
import { answer, type Entry, type Got, type Lot, meets, owner, take } from "../src/shared/managed/files.ts";
import { type Begin, type End, fresh, type Keeperward, keeperward, type Placeward, placeward, type Refused, type Result, type Two } from "../src/shared/managed/operation.ts";
import { FIRST_STAY_MS, PERMIT_MS, type Poolward, poolward, REPLACE_AFTER_MS, type Report, type Run, type Serverward, serverward, type Vm } from "../src/shared/managed/server.ts";
import { BadMessage, encode, type Framed, type Head, LIMITS, OtherProtocol, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { concat } from "../src/shared/bytes.ts";

const bytes = (s: string | Uint8Array): Uint8Array => (typeof s === "string" ? new TextEncoder().encode(s) : s);
const text = (b: Uint8Array | undefined): string | undefined => b && new TextDecoder().decode(b);
const EMPTY = new Uint8Array(0);

// ---- The link

/** What happens to a message: it is lost, comes twice, comes after the next one that way, or breaks the link when half of it is through. */
export type Fault = "drop" | "repeat" | "late" | "cut";
/** Chooses it for each message: its head, which way it goes (0: to the first end, 1: to the second), and the how-manyth on this link, from 1. */
export type Faults = (head: Head & Record<string, unknown>, to: 0 | 1, n: number) => Fault | undefined;

export interface LinkEnd {
  /** One message, encoded. */
  send(message: Uint8Array): void;
  /** After what was sent. */
  close(): void;
  /** What comes in, in pieces that needn't be messages, and the link's end. Nothing is delivered before both ends listen. */
  listen(on: { bytes: (chunk: Uint8Array) => void; closed: () => void }): void;
}

export function link(faults: Faults = () => undefined): [LinkEnd, LinkEnd] {
  const on: Parameters<LinkEnd["listen"]>[0][] = [];
  const late: [Uint8Array[], Uint8Array[]] = [[], []];
  const queue: { to: 0 | 1; message: Uint8Array; then?: "cut" | "close" }[] = [];
  let n = 0;
  let open = true;
  let busy = false;
  const close = () => {
    if (!open) return;
    open = false;
    for (const end of on) end.closed();
  };
  const run = () => {
    if (busy || !on[0] || !on[1]) return;
    busy = true;
    try {
      for (let next = queue.shift(); next && open; next = queue.shift()) {
        const half = next.message.length >> 1;
        if (next.then !== "close") on[next.to]!.bytes(next.message.slice(0, half));
        if (next.then) close();
        else if (open) on[next.to]!.bytes(next.message.slice(half));
      }
    } finally {
      busy = false;
    }
  };
  const end = (me: 0 | 1): LinkEnd => {
    const to = me ? 0 : 1;
    return {
      send(message) {
        if (!open) return;
        const head = JSON.parse(text(message.subarray(8, 8 + new DataView(message.buffer, message.byteOffset).getUint32(0)))!);
        const fault = faults(head, to, ++n);
        if (fault === "drop") return;
        if (fault === "late") return void late[to].push(message);
        queue.push({ to, message, then: fault === "cut" ? "cut" : undefined });
        if (fault === "repeat") queue.push({ to, message });
        for (const held of late[to].splice(0)) queue.push({ to, message: held });
        run();
      },
      close() {
        queue.push({ to, message: EMPTY, then: "close" });
        run();
      },
      listen(handlers) {
        on[me] = handlers;
        run();
      },
    };
  };
  return [end(0), end(1)];
}

// ---- Files, by content only: modes, folders and links are for the real ends

/** Each path's new content, null when it is gone, "same" when only its time or mode changed, "dir" when it is a folder,
 * whatever is in it. */
type Change = Uint8Array | null | "same" | "dir";
type Changes = Map<string, Change>;
const kind = (data: Change): "gone" | "dir" | "file" => (data === null ? "gone" : data === "dir" ? "dir" : "file");
/** A lot as its sender keeps it. */
type Kept = { no: number; after: number; seen: number; changes: Changes };

/** A lot's pieces, each with `each` entries at most and small enough to send. A file too large for one goes in parts. */
function* pieces({ no, after, seen, changes }: Kept, each: number): Generator<Framed<Lot>> {
  let piece = 0;
  let entries: Entry[] = [];
  let data: Uint8Array[] = [];
  let [head, size] = [0, 0];
  const made = (last: boolean): Framed<Lot> => ({ message: { t: "lot", no, after, seen, piece: piece++, last, entries }, data: concat(...data) });
  for (const [path, change] of changes) {
    const all = change instanceof Uint8Array ? change : EMPTY;
    const of = Math.max(Math.ceil(all.length / LIMITS.dataBytes), 1);
    for (let part = 0; part < of; part++) {
      const some = all.subarray(part * LIMITS.dataBytes, (part + 1) * LIMITS.dataBytes);
      const entry: Entry = { path, kind: change === "same" ? "same" : kind(change), size: some.length };
      if (entry.kind !== "gone") entry.mode = entry.kind === "dir" ? 0o755 : 0o644;
      if (entry.kind === "file" || entry.kind === "same") entry.mtime = Number(entry.kind === "same");
      if (of > 1) entry.part = [part, of];
      const more = bytes(JSON.stringify(entry)).length + 1;
      if (entries.length && (entries.length === each || size + some.length > LIMITS.dataBytes || head + more > LIMITS.headBytes / 2)) {
        yield made(false);
        [entries, data, head, size] = [[], [], 0, 0];
      }
      entries.push(entry);
      data.push(some);
      head += more;
      size += some.length;
    }
  }
  yield made(true);
}

/** The pieces of a lot that isn't whole yet. */
class Aside {
  #lot: { no: number; next: number; changes: Changes } | undefined;

  /** The lot's changes, once this is its last piece. */
  add({ message: lot, data }: Framed<Lot>): Changes | undefined {
    if (lot.piece === 0) this.#lot = { no: lot.no, next: 0, changes: new Map() };
    const have = this.#lot;
    if (have?.no !== lot.no || have.next !== lot.piece) return undefined;
    have.next++;
    let at = 0;
    for (const e of lot.entries) {
      const some = data.slice(at, (at += e.size));
      const before = have.changes.get(e.path);
      // Gone and made again: that it was gone is what counts.
      if (e.kind === "dir" && before === null) continue;
      have.changes.delete(e.path);
      if (e.kind === "gone") have.changes.set(e.path, null);
      else if (e.kind === "same" || e.kind === "dir") have.changes.set(e.path, e.kind);
      else if (e.kind === "file") have.changes.set(e.path, e.part?.[0] && before instanceof Uint8Array ? concat(before, some) : some);
    }
    if (!lot.last) return undefined;
    this.#lot = undefined;
    return have.changes;
  }
}

/** Those that are `path` or in it. */
function inside(paths: Iterable<string>, path: string): string[] {
  const folder = `${path}/`;
  const found: string[] = [];
  for (const one of paths) if (one === path || one.startsWith(folder)) found.push(one);
  return found;
}

/** The folders a path is in. */
const folders = (path: string): string[] => path.split("/").slice(2).map((_, i) => path.split("/").slice(0, i + 2).join("/"));

/** A file map indexed by parent folder so removing a path or subtree doesn't scan every key. */
class FileMap extends Map<string, Uint8Array> {
  readonly #children = new Map<string, Set<string>>();

  #link(path: string): void {
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i);
      const linked = super.has(dir) || this.#children.has(dir);
      let kids = this.#children.get(dir);
      if (!kids) this.#children.set(dir, (kids = new Set()));
      kids.add(path);
      if (linked) return;
      path = dir;
    }
  }

  #unlink(path: string): void {
    if (super.has(path) || this.#children.has(path)) return;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i);
      const kids = this.#children.get(dir);
      if (!kids) return;
      kids.delete(path);
      if (kids.size) return;
      this.#children.delete(dir);
      if (super.has(dir)) return;
      path = dir;
    }
  }

  override set(path: string, data: Uint8Array): this {
    const linked = super.has(path) || this.#children.has(path);
    super.set(path, data);
    if (!linked) this.#link(path);
    return this;
  }

  override delete(path: string): boolean {
    if (!super.delete(path)) return false;
    this.#unlink(path);
    return true;
  }

  override clear(): void {
    super.clear();
    this.#children.clear();
  }

  /** Deletes `path` and every file under it. */
  remove(path: string): void {
    this.delete(path);
    const kids = this.#children.get(path);
    if (!kids) return;
    for (const child of [...kids]) this.remove(child);
  }
}

function apply(files: FileMap, changes: Changes): void {
  for (const [path, data] of changes) if (data === "same" && !files.has(path)) throw new BadMessage(`${path} isn't here`);
  for (const [path, data] of changes) {
    if (data === "same") continue;
    if (data === "dir") files.delete(path);
    else files.remove(path);
    if (data instanceof Uint8Array) files.set(path, data);
  }
}

// ---- A place

type Op = { begin: Begin; out: [Uint8Array, Uint8Array]; sizes: Two; input: Uint8Array; closed: boolean; seq: number; signals: string[]; end?: End; saved?: true };

/** What a place keeps through a restart. Another disk is another FakeDisk. */
export class FakeDisk {
  holder = 0;
  boot = 0;
  /** The newest lot of the keeper's it holds, and of its own. */
  us = 0;
  own = 0;
  readonly files = new FileMap();
  readonly ops = new Map<string, Op>();
  readonly left = new Set<string>();
  readonly refused = new Map<number, string[]>();
  /** Its own lots that the keeper hasn't said `got` to, and what was changed there and isn't in a lot yet. */
  readonly lots = new Map<number, Kept>();
  readonly unsent: Changes = new Map();
  /** Paths of the keeper's that it refused since its last lot: the next one has them whole. */
  readonly whole = new Set<string>();
  /** The last of its lots that had a path, and the last that had it as something else than a folder that is there. */
  readonly had = new Map<string, { no: number; went: number }>();
  constructor(readonly id: string) {}

  text = (path: string): string | undefined => text(this.files.get(path));
}

/** A command that runs on a FakePlace: the test says what it does. */
export interface FakeCommand {
  readonly begin: Begin;
  input(): string;
  closed(): boolean;
  /** Signal names and sizes ("80x24") as they came. */
  signals(): string[];
  write(fd: 1 | 2, data: string | Uint8Array): void;
  /** Writes a file there, or removes it. */
  change(path: string, data: string | null): void;
  /** Ends it, with an exit code or another result. */
  exit(result?: number | Result, more?: Pick<End, "limit" | "left">): void;
}

export class FakePlace {
  /** Every command that was started, in order: a name in it twice ran twice. Hand it on through a restart. */
  readonly ran: string[];
  #link: LinkEnd | undefined;
  /** The operations asked for on this link, and how much of their output went over it. */
  #sent = new Map<string, Two>();
  #aside = new Aside();

  /** `command` is called as one starts, and again whenever input or a signal comes for it. */
  constructor(
    readonly disk: FakeDisk,
    readonly command: (c: FakeCommand) => void = () => {},
    readonly options: { ran?: string[]; entriesAPiece?: number } = {},
  ) {
    this.ran = options.ran ?? [];
    disk.boot++;
    disk.left.clear();
    this.#collect();
    for (const op of disk.ops.values()) op.end ??= this.#end(op, { how: "unknown" });
  }

  join(end: LinkEnd): void {
    const reader = new Reader(placeward);
    end.listen({
      bytes: (chunk) => {
        try {
          for (const m of reader.push(chunk)) this.#take(end, m);
        } catch (e) {
          if (e instanceof OtherProtocol) this.#say(end, { t: "refused", why: "protocol", protocol: PROTOCOL });
          end.close();
        }
      },
      closed: () => {
        if (this.#link === end) this.#link = undefined;
      },
    });
  }

  /** Goes down: whatever ran is gone, and so is what it had in memory. Go on with a new FakePlace on the same disk. */
  crash(): void {
    this.#link?.close();
  }

  /** What was left running, or too large, isn't there any more. */
  home(): void {
    const ops = [...this.disk.left];
    this.#collect();
    this.disk.left.clear();
    this.#send({ t: "home", ops, lot: this.disk.own });
  }

  /** Something writes a file there, or removes it: a command, one it left, or the coding program itself. */
  change(path: string, data: string | null): void {
    const b = data === null ? null : bytes(data);
    apply(this.disk.files, new Map([[path, b]]));
    // In the place of what was in it, and before what is in it later.
    for (const was of inside(this.disk.unsent.keys(), path)) this.disk.unsent.delete(was);
    this.disk.unsent.set(path, b);
  }

  /** Something gives a file there another time or mode. */
  touch(path: string): void {
    if (!this.disk.unsent.has(path)) this.disk.unsent.set(path, "same");
  }

  /** A running command, to go on with it later in the test. */
  running(name: string): FakeCommand {
    const op = this.disk.ops.get(name)!;
    return {
      begin: op.begin,
      input: () => text(op.input)!,
      closed: () => op.closed,
      signals: () => op.signals,
      write: (fd, data) => {
        const b = bytes(data);
        const room = LIMITS.outputBytes - op.out[0].length - op.out[1].length;
        const i = op.begin.merge ? 0 : ((fd - 1) as 0 | 1);
        op.sizes[i] += b.length;
        op.out[i] = concat(op.out[i], b.subarray(0, room));
        this.#output(op);
      },
      change: (path, data) => this.change(path, data),
      exit: (result = 0, more = {}) => {
        this.#collect();
        if (more.left) this.disk.left.add(name);
        op.end ??= this.#end(op, typeof result === "number" ? { how: "exit", code: result } : result, more);
        this.#output(op);
      },
    };
  }

  #end(op: Op, result: Result, more: Pick<End, "limit" | "left"> = {}): End {
    const output: Two = [op.out[0].length, op.out[1].length];
    const over = ([1, 2] as const).filter((fd) => op.sizes[fd - 1]! > output[fd - 1]!).map((fd) => ({ fd, path: `/output/${op.begin.op}.${fd}`, size: op.sizes[fd - 1]! }));
    return { t: "end", op: op.begin.op, result, output, lot: this.disk.own, ...(over.length ? { over } : {}), ...more };
  }

  /** Puts what changed since the last lot in one, and sends it. */
  #collect(): void {
    const { disk } = this;
    if (!disk.unsent.size && !disk.whole.size) return;
    const changes: Changes = new Map(disk.unsent);
    const put = (path: string, data: Change) => {
      changes.delete(path);
      changes.set(path, data);
    };
    for (const path of disk.whole) {
      const here = inside(disk.files.keys(), path);
      if (!here.length) put(path, null);
      else if (!disk.files.has(path) && changes.get(path) !== null) put(path, "dir");
      for (const file of here) put(file, disk.files.get(file)!);
    }
    const lot: Kept = { no: ++disk.own, after: disk.own - 1, seen: disk.us, changes };
    for (const [path, data] of changes) disk.had.set(path, { no: lot.no, went: data === "dir" ? (disk.had.get(path)?.went ?? 0) : lot.no });
    disk.unsent.clear();
    disk.whole.clear();
    disk.lots.set(lot.no, lot);
    this.#lot(lot);
  }

  #lot(lot: Kept): void {
    for (const piece of pieces(lot, this.options.entriesAPiece ?? LIMITS.entries)) this.#send(piece.message, piece.data);
  }

  #say(end: LinkEnd, message: Keeperward, data?: Uint8Array): void {
    end.send(encode(message, data));
  }
  #send(message: Keeperward, data?: Uint8Array): void {
    if (this.#link) this.#say(this.#link, message, data);
  }

  /** Sends what this link hasn't had of an operation's output, and its end after that. */
  #output(op: Op): void {
    const sent = this.#sent.get(op.begin.op);
    if (!sent) return;
    for (const fd of [1, 2] as const) {
      const out = op.out[fd - 1]!;
      while (sent[fd - 1]! < out.length) {
        const at = sent[fd - 1]!;
        const some = out.subarray(at, at + LIMITS.dataBytes);
        sent[fd - 1] = at + some.length;
        this.#send({ t: "output", op: op.begin.op, fd, at }, some);
      }
    }
    if (op.end) this.#send(op.end);
  }

  #take(end: LinkEnd, { message: m, data }: Framed<Placeward>): void {
    const { disk } = this;
    if (m.t === "hello") {
      if (m.holder < disk.holder) {
        this.#say(end, { t: "refused", why: "holder" });
        return end.close();
      }
      disk.holder = m.holder;
      const old = this.#link;
      this.#link = end;
      if (old !== end) old?.close();
      this.#sent.clear();
      this.#aside = new Aside();
      if (m.disk === disk.id) {
        for (const no of disk.lots.keys()) if (no <= m.own) disk.lots.delete(no);
      }
      const open = [...disk.ops].filter(([, op]) => !op.saved).map(([name]) => name);
      this.#send({ t: "ready", protocol: PROTOCOL, disk: disk.id, boot: `boot-${disk.boot}`, us: disk.us, own: disk.own, open, left: [...disk.left] });
      if (m.disk === disk.id && disk.us > m.us) this.#answers(m.us);
      for (const lot of disk.lots.values()) this.#lot(lot);
      return;
    }
    // Nothing counts before hello, nor on a link another has taken the place of.
    if (end !== this.#link) return;
    switch (m.t) {
      case "lot": {
        const what = take(m, disk.us);
        if (what === "again") return m.last ? this.#answer(m) : undefined;
        const changes = what === "take" ? this.#aside.add({ message: m, data }) : undefined;
        if (!changes) return;
        // What the lots past `seen` said, and what was changed since. A folder made again after it went counts as gone.
        const own = [
          ...[...disk.unsent].map(([path, data]) => ({ path, kind: kind(data) })),
          ...[...disk.had].filter(([, { no }]) => no > m.seen).map(([path, { went }]) => ({ path, kind: went > m.seen ? ("gone" as const) : ("dir" as const) })),
        ];
        const already = (path: string, data: Change) => {
          const here = disk.files.get(path);
          if (data instanceof Uint8Array) return !!here && Buffer.compare(data, here) === 0;
          const some = inside(disk.files.keys(), path).length > 0;
          return data === null ? !some : data === "dir" && some && !here;
        };
        const refused: string[] = [];
        const refuse = (which: (path: string, data: Change) => boolean) => {
          for (const [path, data] of changes) if (!already(path, data) && which(path, data) && changes.delete(path)) refused.push(path);
        };
        refuse((path, data) => own.some((o) => meets(o, { path, kind: kind(data) })));
        // Nor can anything be in a file that stays.
        refuse((path) => folders(path).some((folder) => disk.files.has(folder) && ![folder, ...folders(folder)].some((f) => changes.has(f))));
        if (m.after === 0) disk.files.clear();
        apply(disk.files, changes);
        for (const path of refused) disk.whole.add(path);
        disk.us = m.no;
        if (refused.length) disk.refused.set(m.no, refused);
        return this.#answer(m);
      }
      case "got":
        for (const no of disk.lots.keys()) if (no <= m.no) disk.lots.delete(no);
        return;
      case "gate":
        this.#collect();
        return this.#send({ t: "gated", n: m.n, own: disk.own });
      case "begin":
        return this.#begin(m);
    }
    const op = disk.ops.get(m.op);
    if (!op) return this.#send({ t: "unknown", op: m.op });
    if (m.t === "saved") {
      if (!op.end) return;
      op.saved = true;
      op.out = [EMPTY, EMPTY];
      return;
    }
    if (op.saved) return this.#send({ t: "refused", why: "saved", op: m.op });
    if (m.t === "follow") {
      this.#taken(op);
      this.#sent.set(m.op, [...m.from]);
      return this.#output(op);
    }
    const before = op.input.length + Number(op.closed) + op.seq;
    if (m.t === "input") {
      const more = op.closed ? null : fresh(m.at, data, op.input.length);
      if (more) {
        op.input = concat(op.input, more);
        op.closed = m.last;
      }
    } else if (m.seq === op.seq + 1) {
      op.seq = m.seq;
      op.signals.push(m.t === "signal" ? m.name : `${m.cols}x${m.rows}`);
    }
    this.#taken(op);
    if (!op.end && op.input.length + Number(op.closed) + op.seq > before) this.command(this.running(m.op));
  }

  #answer(lot: Pick<Lot, "no" | "after">): void {
    for (const piece of answer(lot, this.disk.refused.get(lot.no) ?? [])) this.#send(piece);
  }
  /** Those to every lot past `after`: each that had paths refused, and the newest. */
  #answers(after: number): void {
    for (const no of new Set([...this.disk.refused.keys(), this.disk.us])) {
      if (no <= after) continue;
      this.#answer({ no, after });
      after = no;
    }
  }

  #taken(op: Op): void {
    this.#send({ t: "taken", op: op.begin.op, input: op.input.length, closed: op.closed, seq: op.seq });
  }

  #begin(m: Begin): void {
    const { disk } = this;
    const refuse = (why: Refused["why"]) => this.#send({ t: "refused", why, op: m.op });
    if (m.disk !== disk.id) return refuse("disk");
    let op = disk.ops.get(m.op);
    if (op && JSON.stringify(op.begin) !== JSON.stringify(m)) return refuse("other");
    if (op?.saved) return refuse("saved");
    const begun = !op;
    if (!op) {
      if (m.edits.to > disk.us) return refuse("files");
      if ([...disk.ops.values()].filter((o) => !o.saved).length >= LIMITS.open) return refuse("full");
      op = { begin: m, out: [EMPTY, EMPTY], sizes: [0, 0], input: EMPTY, closed: !m.input, seq: 0, signals: [] };
      disk.ops.set(m.op, op);
      const refused = [...disk.refused.keys()].some((no) => no > m.edits.after && no <= m.edits.to);
      if (refused) {
        // The agent reads those files next, so what stands goes before this end.
        this.#collect();
        op.end = this.#end(op, { how: "not run", why: "files changed there since" });
      }
    }
    this.#taken(op);
    this.#sent.set(m.op, [0, 0]);
    if (begun && !op.end) {
      this.ran.push(m.op);
      this.command(this.running(m.op));
      if (!op.end) this.#output(op);
    } else this.#output(op);
  }
}

// ---- The keeper

export type RecordedOp = {
  begin: Begin;
  /** It was sent at least once, so it may have run. */
  sent: boolean;
  out: [Uint8Array, Uint8Array];
  input: Uint8Array;
  closed: boolean;
  signals: string[];
  end?: Pick<End, "result" | "limit" | "over" | "left" | "stays" | "tools" | "timing">;
  /** Nothing of it is left on the place. */
  home: boolean;
};

/** What the keeper has saved: it outlives every FakeKeeper made on it. */
export class FakeRecord {
  holder = 0;
  /** The newest line, and the newest lot of ours, which has its line's number. */
  line = 0;
  lot = 0;
  /** The newest lot of ours the place answered, and of its own that is in here. */
  us = 0;
  own = 0;
  readonly files = new FileMap();
  readonly ops = new Map<string, RecordedOp>();
  readonly lots = new Map<number, Kept>();
  /** Paths of ours that weren't taken, by lot. */
  readonly refused = new Map<number, string[]>();
  constructor(public disk: string) {}

  text = (path: string): string | undefined => text(this.files.get(path));
  output = (op: string): [string, string] => this.ops.get(op)!.out.map((b) => text(b)!) as [string, string];
  owner = (): "box" | "computer" => owner([...this.ops.values()].filter((op) => op.sent).map((op) => ({ ended: !!op.end, left: !!op.end?.left && !op.home })));
}

export class FakeKeeper {
  readonly holder: number;
  /** What a place answered that no operation's record shows. */
  readonly refusals: Refused[] = [];
  /** Gates that are through: every change made there before is in the record. */
  readonly gated = new Set<number>();
  /** Whether each completed gate reported an incomplete scan (`undefined` from an older place). */
  readonly gatedIncomplete = new Map<number, boolean | undefined>();
  /** What the newest gate said stays there. */
  gatedStays: string[] | undefined;
  #link: LinkEnd | undefined;
  #ready = false;
  #aside = new Aside();
  /** The pieces of an answer that isn't whole yet. */
  #answered: { no: number; next: number; refused: string[] } | undefined;
  #gates = 0;
  /** Ends, homes and gates that wait for their lots, answers or output. */
  #waiting = new Map<string, Extract<Keeperward, { t: "end" | "home" | "gated" }>>();

  /** Takes the workspace over from the one that had it. */
  constructor(
    readonly record: FakeRecord,
    readonly options: { entriesAPiece?: number; also?: string[]; tools?: boolean; ignored?: boolean } = {},
  ) {
    this.holder = ++record.holder;
  }

  join(end: LinkEnd): void {
    this.#link?.close();
    this.#link = end;
    this.#ready = false;
    this.#aside = new Aside();
    this.#answered = undefined;
    this.#waiting.clear();
    const reader = new Reader(keeperward);
    end.listen({
      bytes: (chunk) => {
        // Another keeper has the record now: this one can't write to it any more.
        if (this.#link !== end || this.holder !== this.record.holder) return;
        try {
          for (const m of reader.push(chunk)) this.#take(m);
        } catch {
          end.close();
        }
      },
      closed: () => {
        if (this.#link !== end) return;
        this.#link = undefined;
        this.#ready = false;
      },
    });
    const { disk, us, own } = this.record;
    end.send(encode({ t: "hello", protocol: PROTOCOL, holder: this.holder, disk, us, own, ...(this.options.tools && { tools: true }), ...(this.options.ignored && { ignored: true }), ...(this.options.also && { also: this.options.also }) } satisfies Placeward));
  }

  /** The place's disk is gone and another is ordered: what had been sent there may have run, and isn't run again. */
  lost(disk: string): void {
    const { record } = this;
    this.#link?.close();
    Object.assign(record, { disk, us: 0, own: 0, lot: 0 });
    record.lots.clear();
    this.#first();
    for (const op of record.ops.values()) {
      if (op.end) op.home = true;
      else if (op.sent) Object.assign(op, { end: { result: { how: "unknown" } }, home: true });
      else op.begin = { ...op.begin, disk, edits: { after: 0, to: record.lot } };
    }
  }

  begin(op: string, argv: string[], more: Partial<Begin> = {}): void {
    const { record } = this;
    this.#first();
    const edits = { after: record.us, to: record.lot };
    const begin: Begin = { t: "begin", op, disk: record.disk, argv, cwd: "/work", env: {}, secrets: [], merge: false, input: false, edits, ...more };
    record.ops.set(op, { begin, sent: false, out: [EMPTY, EMPTY], input: EMPTY, closed: !begin.input, signals: [], home: false });
    if (this.#ready) this.#begin(op);
  }
  input(op: string, data: string, last = false): void {
    const o = this.record.ops.get(op)!;
    const at = o.input.length;
    o.input = concat(o.input, bytes(data));
    o.closed = last;
    if (this.#ready) this.#send({ t: "input", op, at, last }, bytes(data));
  }
  /** A signal's name, or a size as "80x24". */
  signal(op: string, name: string): void {
    const seq = this.record.ops.get(op)!.signals.push(name);
    if (this.#ready) this.#signal(op, seq, name);
  }
  /** Changes files on our side, in one lot. */
  edit(changes: Record<string, string | null>): void {
    const { record } = this;
    const made: Changes = new Map(Object.entries(changes).map(([path, data]) => [path, data === null ? null : bytes(data)]));
    apply(record.files, made);
    record.line++;
    // Before the disk's first lot there is nothing to build on: that one has everything.
    if (record.lot) this.#lot(made, record.lot);
  }
  gate(sleep = false, check = false, tools?: "next" | "later"): number {
    this.#send({ t: "gate", n: ++this.#gates, ...(tools && { tools }), ...(sleep ? { sleep } : {}), ...(check ? { check } : {}) });
    return this.#gates;
  }

  /** The disk's first lot, with everything, unless it is made. */
  #first(): void {
    if (this.record.lot) return;
    this.record.line++;
    this.#lot(new Map(this.record.files), 0);
  }
  #lot(changes: Changes, after: number): void {
    const { record } = this;
    const lot: Kept = { no: record.line, after, seen: record.own, changes };
    record.lots.set(lot.no, lot);
    record.lot = lot.no;
    if (this.#ready) this.#pieces(lot);
  }
  #pieces(lot: Kept): void {
    for (const piece of pieces(lot, this.options.entriesAPiece ?? LIMITS.entries)) this.#send(piece.message, piece.data);
  }
  #send(message: Placeward, data?: Uint8Array): void {
    if (this.#ready) this.#link?.send(encode(message, data));
  }
  #begin(op: string): void {
    const o = this.record.ops.get(op)!;
    o.sent = true;
    this.#send(o.begin);
  }
  #signal(op: string, seq: number, name: string): void {
    const size = /^(\d+)x(\d+)$/.exec(name);
    this.#send(size ? { t: "resize", op, seq, cols: Number(size[1]), rows: Number(size[2]) } : { t: "signal", op, seq, name });
  }
  #follow(op: string, o: RecordedOp): void {
    this.#send({ t: "follow", op, from: [o.out[0].length, o.out[1].length] });
  }

  #take({ message: m, data }: Framed<Keeperward>): void {
    const { record } = this;
    if (m.t === "refused") {
      this.refusals.push(m);
      if (m.why === "holder" || m.why === "protocol") this.#link?.close();
      return;
    }
    if (m.t === "ready") {
      if (this.#ready) return;
      if (m.disk !== record.disk) return this.#link?.close();
      this.#first();
      this.#ready = true;
      for (const lot of record.lots.values()) if (lot.no > m.us) this.#pieces(lot);
      const home = [...record.ops].filter(([op, o]) => o.end?.left && !o.home && !m.left.includes(op)).map(([op]) => op);
      if (home.length) this.#wait("home", { t: "home", ops: home, lot: m.own });
      for (const [op, o] of record.ops) {
        if (o.end) {
          if (m.open.includes(op)) this.#send({ t: "saved", op });
        } else if (o.sent) this.#follow(op, o);
        else this.#begin(op);
      }
      return;
    }
    if (!this.#ready) return;
    switch (m.t) {
      case "lot": {
        const what = take(m, record.own);
        if (what === "gap") return;
        if (what === "take") {
          const changes = this.#aside.add({ message: m, data });
          if (!changes) return;
          // Its time or mode changed there while our side removed it: the place refuses that, and sends it whole.
          const ours = [...record.lots.values()].filter((lot) => lot.no > m.seen).flatMap((lot) => [...lot.changes].map(([path, data]) => ({ path, kind: kind(data) })));
          for (const [path, data] of changes) if (data === "same" && !record.files.has(path) && ours.some((o) => meets(o, { path, kind: "file" }))) changes.delete(path);
          apply(record.files, changes);
          record.line++;
          record.own = m.no;
        }
        for (const piece of answer(m, [])) this.#send(piece);
        return this.#settle();
      }
      case "got":
        return this.#got(m);
      case "gated":
        return this.#wait(`gate ${m.n}`, m);
      case "home":
        return this.#wait("home", m);
      case "piece":
        return;
    }
    const o = record.ops.get(m.op);
    if (!o) return;
    if (o.end) return m.t === "end" ? this.#send({ t: "saved", op: m.op }) : undefined;
    switch (m.t) {
      case "unknown":
        return this.#begin(m.op);
      case "taken":
        if (m.input < o.input.length || (o.closed && !m.closed)) this.#send({ t: "input", op: m.op, at: m.input, last: o.closed }, o.input.subarray(m.input));
        o.signals.slice(m.seq).forEach((name, i) => this.#signal(m.op, m.seq + 1 + i, name));
        return;
      case "output": {
        const i = (m.fd - 1) as 0 | 1;
        const more = fresh(m.at, data, o.out[i].length);
        if (!more) return this.#follow(m.op, o);
        o.out[i] = concat(o.out[i], more);
        return this.#settle();
      }
      case "end":
        if (o.out.some((b, i) => b.length < m.output[i]!)) this.#follow(m.op, o);
        return this.#wait(m.op, m);
    }
  }

  #got(m: Got): void {
    const { record } = this;
    if (take(m, record.us) !== "take") return;
    if (m.piece === 0) this.#answered = { no: m.no, next: 0, refused: [] };
    const have = this.#answered;
    if (have?.no !== m.no || have.next !== m.piece) return;
    have.next++;
    have.refused.push(...m.refused);
    if (!m.last) return;
    this.#answered = undefined;
    if (have.refused.length) record.refused.set(m.no, have.refused);
    record.us = m.no;
    this.#settle();
  }

  #wait(key: string, m: Extract<Keeperward, { t: "end" | "home" | "gated" }>): void {
    this.#waiting.set(key, m);
    this.#settle();
  }
  /** Saves what has everything it speaks of in the record. */
  #settle(): void {
    const { record } = this;
    for (const [key, m] of this.#waiting) {
      if ((m.t === "gated" ? m.own : m.lot) > record.own) continue;
      if (m.t === "end") {
        const o = record.ops.get(m.op)!;
        if (o.out.some((b, i) => b.length < m.output[i]!)) continue;
        if (m.result.how === "not run" && o.begin.edits.to > record.us) continue;
        o.end = m;
        this.#send({ t: "saved", op: m.op });
      } else if (m.t === "home") for (const op of m.ops) record.ops.get(op)!.home = true;
      else {
        this.gated.add(m.n);
        this.gatedIncomplete.set(m.n, m.incomplete);
        this.gatedStays = m.stays;
      }
      this.#waiting.delete(key);
    }
  }
}

// ---- A server and the service that fills it

const key = (vm: Pick<Vm, "workspace" | "part">): string => `${vm.workspace}/${vm.part}`;

/** A server with `memoryMb` to give, which has just booted. Its machines are "starting" until `ready`. */
export class FakeServer {
  readonly vms = new Map<string, Report["vms"][number] & { until: number }>();
  /** The newest number of each part it was told of, and whether that was to end it. */
  readonly #newest = new Map<string, { number: number; ended: boolean }>();
  readonly #reports = new Map<number, number>();
  #link: LinkEnd | undefined;
  #n = 0;
  #order = 0;
  #until: number;
  /** It switched itself off: nothing runs there, and it takes no link. */
  off = false;

  constructor(
    readonly name: string,
    readonly memoryMb: number,
    readonly clock: Clock,
  ) {
    this.#until = clock.now() + FIRST_STAY_MS;
  }

  /** It reads the line that joins it to the service, with the stop time of a rented one. One of our own has none. */
  joined(stayMs = Infinity): void {
    this.#until = this.clock.now() + stayMs;
  }

  join(end: LinkEnd): void {
    if (this.off) return end.close();
    this.#link = end;
    const reader = new Reader(serverward);
    end.listen({
      bytes: (chunk) => {
        try {
          for (const m of reader.push(chunk)) this.#take(m.message);
        } catch {
          end.close();
        }
      },
      closed: () => {
        if (this.#link === end) this.#link = undefined;
      },
    });
  }

  get freeMb(): number {
    return this.memoryMb - [...this.vms.values()].reduce((sum, vm) => sum + vm.memoryMb, 0);
  }

  /** Freezes each machine whose permit is over, and goes off when it isn't paid for any more. A real server does this by
   * itself, on the moment. */
  tick(): void {
    if (this.clock.now() >= this.#until) {
      this.off = true;
      this.vms.clear();
      this.#link?.close();
    }
    for (const vm of this.vms.values()) if (this.clock.now() >= vm.until && vm.state !== "ending") vm.state = "frozen";
  }

  report(): void {
    this.tick();
    if (this.off) return;
    this.#reports.set(++this.#n, this.clock.now());
    const vms = [...this.vms.values()].map(({ until: _, ...vm }) => vm);
    this.#send({ t: "report", protocol: PROTOCOL, server: this.name, n: this.#n, order: this.#order, free: { memoryMb: this.freeMb, cpus: 1, diskGb: 10 }, vms });
  }

  /** Every machine that was starting is ready. */
  ready(): void {
    for (const vm of this.vms.values()) if (vm.state === "starting") vm.state = "ready";
    this.report();
  }

  #send(message: Poolward): void {
    this.#link?.send(encode(message));
  }

  #take(m: Serverward): void {
    if (m.order <= this.#order) return;
    this.#order = m.order;
    this.tick();
    if (this.off) return;
    if (m.t === "stay") {
      const sent = this.#reports.get(m.report);
      if (sent !== undefined) this.#until = sent + m.forMs;
      return this.tick();
    }
    const newest = this.#newest.get(key(m)) ?? { number: 0, ended: false };
    const have = this.vms.get(key(m));
    if (m.t === "end") {
      if (m.number >= newest.number) this.#newest.set(key(m), { number: m.number, ended: true });
      if (have && have.number <= m.number) this.vms.delete(key(m));
      return;
    }
    const why = this.#refuses(m, newest, have);
    const { workspace, part, number } = m;
    if (why) return this.#send({ t: "refused", why, workspace, part, number, order: m.order });
    this.#newest.set(key(m), { number, ended: false });
    const state = have?.number === number && have.state !== "frozen" ? have.state : have?.number === number ? "ready" : "starting";
    this.vms.set(key(m), { workspace, part, number, memoryMb: m.memoryMb, state, until: this.#reports.get(m.report)! + PERMIT_MS });
  }

  #refuses(m: Run, newest: { number: number; ended: boolean }, have: Report["vms"][number] | undefined): "number" | "permit" | "room" | undefined {
    if (m.number < newest.number || (m.number === newest.number && newest.ended)) return "number";
    const sent = this.#reports.get(m.report);
    if (sent === undefined || this.clock.now() >= sent + PERMIT_MS) return "permit";
    return m.memoryMb > this.freeMb + (have?.memoryMb ?? 0) ? "room" : undefined;
  }
}

/** The service, with what it wants of one server: it answers each report with a `run` for every machine in `wants`, and a
 * `stay` for a rented one. */
export class FakePool {
  readonly wants = new Map<string, Vm & { memoryMb: number }>();
  readonly refusals: Extract<Poolward, { t: "refused" }>[] = [];
  last: Report | undefined;
  #link: LinkEnd | undefined;
  #order = 0;
  readonly #sentRun = new Map<string, number>();

  /** `stayMs`: its server is rented, and stays this long after each report that is answered. */
  constructor(
    readonly clock: Clock,
    readonly stayMs?: number,
  ) {}

  join(end: LinkEnd): void {
    this.#link = end;
    const reader = new Reader(poolward);
    end.listen({
      bytes: (chunk) => {
        try {
          for (const m of reader.push(chunk)) this.#take(m.message);
        } catch {
          end.close();
        }
      },
      closed: () => {
        if (this.#link === end) this.#link = undefined;
      },
    });
  }

  want(vm: Vm & { memoryMb: number }): void {
    this.wants.set(key(vm), vm);
    if (this.last) this.#run(vm, this.last.n);
  }
  end({ workspace, part, number }: Vm): void {
    this.wants.delete(key({ workspace, part }));
    this.#link?.send(encode({ t: "end", workspace, part, number, order: ++this.#order } satisfies Serverward));
  }
  /** Whether the last report takes in everything ordered, so what it lacks isn't there. */
  get current(): boolean {
    return !!this.last && this.last.order >= this.#order;
  }
  /** Whether this part may be started somewhere else, though its server is silent. */
  mayReplace(vm: Pick<Vm, "workspace" | "part">): boolean {
    return this.clock.now() >= (this.#sentRun.get(key(vm)) ?? 0) + REPLACE_AFTER_MS;
  }

  #run(vm: Vm & { memoryMb: number }, report: number): void {
    if (!this.#link) return;
    this.#sentRun.set(key(vm), this.clock.now());
    this.#link.send(encode({ t: "run", ...vm, report, order: ++this.#order } satisfies Serverward));
  }

  #take(m: Poolward): void {
    if (m.t === "refused") return void this.refusals.push(m);
    if (m.n <= (this.last?.n ?? 0)) return;
    this.last = m;
    if (this.stayMs) this.#link?.send(encode({ t: "stay", forMs: this.stayMs, report: m.n, order: ++this.#order } satisfies Serverward));
    for (const vm of this.wants.values()) this.#run(vm, m.n);
  }
}

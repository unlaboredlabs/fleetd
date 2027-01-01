// The record's files as a real keeper has them: folders, links, rights and times too, which FakeRecord leaves out.
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { concat } from "../src/shared/bytes.ts";
import type { Entry, Lot } from "../src/shared/managed/files.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { type Framed, Reader } from "../src/shared/managed/wire.ts";
import type { FakeRecord, LinkEnd } from "./fake-managed.ts";

/** What it is, its rights, its time, its content. */
type File = [path: string, kind: string, mode: number, mtime: number, content: string];

/** Everything in a folder. */
export function tree(dir: string): File[] {
  const walk = (at: string): string[] => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [join(at, e.name), ...walk(join(at, e.name))] : [join(at, e.name)]));
  return walk("").toSorted().map((path) => {
    const st = lstatSync(join(dir, path));
    if (st.isSymbolicLink()) return [path, "link", 0, 0, readlinkSync(join(dir, path))];
    if (st.isDirectory()) return [path, "dir", st.mode & 0o777, 0, ""];
    return [path, "file", st.mode & 0o777, Math.round(st.mtimeMs), Bun.hash(readFileSync(join(dir, path))).toString()];
  });
}

export class Copy {
  readonly #entries = new Map<string, { entry: Entry; data: Uint8Array }>();
  /** Every short content that ever came. */
  readonly heard = new Set<string>();

  constructor(readonly root: string) {}

  /** The keeper's end of a link, and beside it this copy, which takes each lot that the keeper took. */
  beside(end: LinkEnd, record: FakeRecord): LinkEnd {
    const reader = new Reader(keeperward);
    let pieces: Framed<Lot>[] = [];
    return {
      ...end,
      listen: (on) =>
        end.listen({
          closed: on.closed,
          bytes: (chunk) => {
            const { own } = record;
            on.bytes(chunk);
            for (const { message, data } of reader.push(chunk)) {
              if (message.t !== "lot") continue;
              if (message.piece === 0) pieces = [];
              if (message.piece !== pieces.length || (pieces[0] && pieces[0].message.no !== message.no)) continue;
              pieces.push({ message, data });
              if (message.last && record.own > own) for (const piece of pieces) this.#take(piece);
            }
          },
        }),
    };
  }

  /** The keeper's own changes, as FakeKeeper sends them. */
  edit(changes: Record<string, string | null>): void {
    for (const [path, text] of Object.entries(changes)) {
      const data = new TextEncoder().encode(text ?? "");
      this.#put(text === null ? { path, kind: "gone", size: 0 } : { path, kind: "file", mode: 0o644, mtime: 0, size: data.length }, data);
    }
  }

  #take({ message, data }: Framed<Lot>): void {
    let at = 0;
    for (const entry of message.entries) {
      const some = data.slice(at, (at += entry.size));
      if (some.length < 100) this.heard.add(new TextDecoder().decode(some));
      this.#put(entry, some);
    }
  }

  #put(entry: Entry, data: Uint8Array): void {
    const { path, kind } = entry;
    const have = this.#entries.get(path);
    if (kind === "same") {
      // Removed by a lot of ours that the place hadn't seen: it refuses that one, and sends the file whole.
      if (have?.entry.kind === "file") have.entry = { ...have.entry, mode: entry.mode!, mtime: entry.mtime! };
      return;
    }
    if (entry.part?.[0]) return void (have!.data = concat(have!.data, data));
    // We record every parent below root. Only replacing a folder can orphan children,
    // so adding thousands of new files needn't scan the whole copy for each one.
    if (kind !== "dir" && (have?.entry.kind === "dir" || path === this.root)) {
      const prefix = `${path}/`;
      for (const one of this.#entries.keys()) if (one.startsWith(prefix)) this.#entries.delete(one);
    }
    if (kind === "gone") return void this.#entries.delete(path);
    for (let dir = path; (dir = dir.slice(0, dir.lastIndexOf("/"))) !== this.root; ) {
      if (this.#entries.get(dir)?.entry.kind !== "dir") this.#entries.set(dir, { entry: { path: dir, kind: "dir", mode: 0o755, size: 0 }, data: new Uint8Array(0) });
    }
    this.#entries.set(path, { entry, data });
  }

  /** As `tree` has a folder. */
  tree(): File[] {
    return [...this.#entries.keys()].toSorted().map((path) => {
      const { entry, data } = this.#entries.get(path)!;
      const content = entry.kind === "dir" ? "" : entry.kind === "link" ? new TextDecoder().decode(data) : Bun.hash(data).toString();
      return [path.slice(this.root.length + 1), entry.kind, entry.kind === "link" ? 0 : entry.mode!, entry.mtime ?? 0, content];
    });
  }

  /** The first lot for a new disk, with everything, an entry to a piece. */
  *lot(): Generator<Framed<Lot>> {
    const all = [...this.#entries.keys()].toSorted().map((path) => this.#entries.get(path)!);
    const lot = { t: "lot" as const, no: 1, after: 0, seen: 0, initial: true };
    for (const [piece, { entry: { part: _, ...entry }, data }] of all.entries()) yield { message: { ...lot, piece, last: false, entries: [{ ...entry, size: data.length }] }, data };
    yield { message: { ...lot, piece: all.length, last: true, entries: [] }, data: new Uint8Array(0) };
  }
}

import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { wholeLines } from "../../shared/session_copy.ts";
import { put } from "./program.ts";
import type { Operations } from "./operations.ts";

// A program that stores its conversation in a database can export and import it in its own adapter.
export interface Conversation {
  restore(bytes: Buffer): Promise<string | undefined>;
  snapshot(request: unknown): Promise<(turnEnded: boolean) => Promise<void>>;
}

/** Both current programs keep a native log of complete JSON lines. */
interface Log {
  file(home: string): Promise<string | undefined>;
  accepts(file: string): boolean;
  results(request: unknown): string[];
  recorded(line: unknown): string[];
  /** What the program goes on from, when not all of what it saved. */
  resumed?(text: string): string;
}

// A header identifies the native file to restore (Codex includes the thread id and date in its path).
// Keep just the length and digest of the last save. Most saves append, compaction can replace the file.
const hash = (bytes: Uint8Array) => Bun.hash(bytes);

export function jsonLines(log: Log) {
  return (home: string, mask: (lines: string) => string, ops: Operations): Conversation => new LineLog(home, log, mask, ops);
}

class LineLog implements Conversation {
  #size = 0;
  readonly #wanted = new Set<string>();
  #hash = hash(new Uint8Array());

  constructor(
    readonly home: string,
    readonly log: Log,
    readonly mask: (lines: string) => string,
    readonly ops: Operations,
  ) {}

  async restore(bytes: Buffer): Promise<string | undefined> {
    if (!bytes.length) return;
    const at = bytes.indexOf(10);
    if (at < 1 || bytes.at(-1) !== 10) throw new Error("incomplete conversation");
    const file = JSON.parse(bytes.toString("utf8", 0, at));
    if (typeof file !== "string" || !this.log.accepts(file)) throw new Error("unexpected conversation file");
    const lines = bytes.subarray(at + 1);
    await put(this.home, file, this.log.resumed ? this.log.resumed(lines.toString()) : lines);
    // When some was left out, the next save doesn't begin with all of this, so it replaces it.
    this.#size = bytes.length;
    this.#hash = hash(bytes);
    return file;
  }

  async #read(wanted: Set<string>): Promise<Buffer | undefined> {
    const file = await this.log.file(this.home);
    if (!file) return;
    const path = join(this.home, file);
    if (!this.log.accepts(file) || await realpath(path) !== path) throw new Error("unexpected conversation path");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("unexpected conversation file");
      const lines = wholeLines(await handle.readFile());
      const text = new TextDecoder().decode(lines);
      if (!text || lines.length !== stat.size) return;
      if (wanted.size) {
        const missing = new Set(wanted);
        for (const line of text.trimEnd().split("\n")) {
          for (const id of this.log.recorded(JSON.parse(line))) missing.delete(id);
        }
        if (missing.size) return;
      }
      return Buffer.from(JSON.stringify(file) + "\n" + this.mask(text));
    } finally {
      await handle.close();
    }
  }

  async snapshot(request: unknown) {
    // The program may still be flushing its most recent tool results. Never checkpoint a partial line.
    // A failed request can be followed by a failed turn. Its end must still require the missing results.
    for (const id of this.log.results(request)) this.#wanted.add(id);
    const deadline = Date.now() + (request === undefined && this.#wanted.size ? 0 : 5000);
    for (;;) {
      const bytes = await this.#read(this.#wanted);
      if (bytes) {
        const at = bytes.length >= this.#size && hash(bytes.subarray(0, this.#size)) === this.#hash ? this.#size : 0;
        return async (turnEnded: boolean) => {
          await this.ops.talk(at, bytes.subarray(at), turnEnded);
          this.#wanted.clear();
          this.#size = bytes.length;
          this.#hash = hash(bytes);
        };
      }
      if (Date.now() >= deadline) throw new Error("the program has not saved its conversation");
      await Bun.sleep(20);
    }
  }
}

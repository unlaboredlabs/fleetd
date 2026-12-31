// How the messages of ./operation.ts, ./files.ts, ./driver.ts and ./server.ts travel: one message is a JSON head and, for output,
// input and files, the bytes that go with it. Over any stream that keeps its order (a channel of a box's link:
// ../../node/sandbox/mux.ts, a WebSocket, a socket):
//
//   head length u32 BE | data length u32 BE | head, JSON | data
//
// Data worth it is packed with zstd (`z` in the head). A field a reader doesn't know is ignored, so one can be added
// without a new PROTOCOL.
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { concat } from "../bytes.ts";

/** Both ends say it in their first word, and one that hears another number goes no further. Raised when a message
 * changes so that the other end would misread it. */
export const PROTOCOL = 1;

/** Sizes both ends keep to. None is measured yet, and this is the one place to change them. */
export const LIMITS = {
  /** A message's head. */
  headBytes: 4 << 20,
  /** A message's data, unpacked: a larger file or output goes in several. */
  dataBytes: 8 << 20,
  /** Entries in one message of a lot. */
  entries: 5_000,
  /** Paths in one list an agent is told of (./files.ts `named`). */
  names: 50,
  /** Operations one place holds that aren't saved yet. */
  open: 64,
  /** Output of one operation that is passed on, both streams together: the rest stays where it ran (`End.over`). */
  outputBytes: 64 << 20,
} as const;

/** What came in isn't a message of this protocol: the link it came on is of no use any more. */
export class BadMessage extends Error {}

/** The other end speaks another protocol. A place answers with `refused`; either end then closes the link. */
export class OtherProtocol extends BadMessage {
  constructor(readonly protocol: number) {
    super(`the other end speaks protocol ${protocol}, this one ${PROTOCOL}`);
  }
}

export type Head = { t: string };
/** A message with its data; `data` is empty for one that has none. */
export type Framed<M extends Head> = { message: M; data: Uint8Array };

const HEADER = 8;
const PACK_FROM = 2_048;
const NONE = new Uint8Array(0);
const text = new TextEncoder();
const untext = new TextDecoder("utf-8", { fatal: true });

/** A message's bytes. Throws for one past LIMITS, which its sender should have split. */
export function encode<M extends Head>(message: M, data: Uint8Array = NONE): Uint8Array {
  if (data.length > LIMITS.dataBytes) throw new BadMessage(`${data.length} bytes of data in one message`);
  const small = data.length >= PACK_FROM ? zstdCompressSync(data, { params: { 100: 1 } }) : data;
  const packed = small.length < data.length;
  const head = text.encode(JSON.stringify(packed ? { ...message, z: 1 } : message));
  if (head.length > LIMITS.headBytes) throw new BadMessage(`a head of ${head.length} bytes`);
  const body = packed ? small : data;
  const lengths = new Uint8Array(HEADER);
  const view = new DataView(lengths.buffer);
  view.setUint32(0, head.length);
  view.setUint32(4, body.length);
  return concat(lengths, head, body);
}

/** Reads a stream of messages: `check` says whether a head with its data is one its side takes (`placeward`,
 * `keeperward`, `serviceward`, `driverward`, `serverward`, `poolward`). Throws BadMessage, after which the link is closed. */
export class Reader<M extends Head> {
  #parts: Uint8Array[] = [];
  #have = 0;
  #need = HEADER;

  constructor(readonly check: (head: Record<string, unknown>, data: Uint8Array) => M) {}

  push(chunk: Uint8Array): Framed<M>[] {
    return [...this.read(chunk)];
  }

  /** A chunk can hold many packed messages. Finish each before expanding the next. */
  *read(chunk: Uint8Array): Generator<Framed<M>> {
    this.#parts.push(chunk);
    this.#have += chunk.length;
    while (this.#have >= this.#need) {
      const bytes = this.#parts.length === 1 ? this.#parts[0]! : concat(...this.#parts);
      this.#parts = [bytes];
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const head = view.getUint32(0);
      const data = view.getUint32(4);
      if (head > LIMITS.headBytes || data > LIMITS.dataBytes) throw new BadMessage(`a message of ${head} and ${data} bytes`);
      const all = HEADER + head + data;
      this.#need = all;
      if (bytes.length < all) break;
      const message = this.#read(bytes.subarray(HEADER, HEADER + head), bytes.slice(HEADER + head, all));
      const rest = bytes.subarray(all);
      this.#parts = [rest];
      this.#have = rest.length;
      this.#need = HEADER;
      yield message;
    }
  }

  #read(headBytes: Uint8Array, body: Uint8Array): Framed<M> {
    let head: unknown;
    let data = body;
    try {
      head = JSON.parse(untext.decode(headBytes));
      if (isRecord(head) && head.z === 1) data = zstdDecompressSync(body, { maxOutputLength: LIMITS.dataBytes });
    } catch (e) {
      throw new BadMessage(`a message that can't be read: ${(e as Error).message}`);
    }
    return { message: this.check(record(head, "a message"), data), data };
  }
}

// What the checks of the four message files are made of. Each throws BadMessage, naming the field.

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function record(v: unknown, what: string): Record<string, unknown> {
  if (!isRecord(v)) throw new BadMessage(`${what} isn't an object`);
  return v;
}

/** A whole number from `least` on. */
export function whole(v: unknown, what: string, least = 0, most = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(v) || (v as number) < least || (v as number) > most) throw new BadMessage(`${what} isn't a whole number from ${least}`);
  return v as number;
}

/** The number of this protocol. Read before the rest of a first word, which in another one may look different. */
export function protocol(v: unknown): number {
  const n = whole(v, "protocol", 1);
  if (n !== PROTOCOL) throw new OtherProtocol(n);
  return n;
}

export function string(v: unknown, what: string, most: number = LIMITS.headBytes): string {
  if (typeof v !== "string" || v.length > most || v.includes("\0")) throw new BadMessage(`${what} isn't a text of at most ${most}`);
  return v;
}

/** An operation's, a disk's, a workspace's or a server's id. */
export const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
export function id(v: unknown, what: string): string {
  if (typeof v !== "string" || !ID.test(v)) throw new BadMessage(`${what} isn't an id`);
  return v;
}

export function oneOf<const T extends string>(v: unknown, of: readonly T[], what: string): T {
  if (!of.includes(v as T)) throw new BadMessage(`${what} is none of ${of.join(", ")}`);
  return v as T;
}

export function yes(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") throw new BadMessage(`${what} isn't true or false`);
  return v;
}

export function list<T>(v: unknown, what: string, each: (v: unknown, what: string) => T, most: number = LIMITS.entries): T[] {
  if (!Array.isArray(v) || v.length > most) throw new BadMessage(`${what} isn't a list of at most ${most}`);
  return v.map((x, i) => each(x, `${what}[${i}]`));
}

/** `{ key: check(v) }`, or nothing when the field isn't there. */
export const maybe = <K extends string, T>(from: Record<string, unknown>, key: K, check: (v: unknown, what: string) => T): { [k in K]?: T } =>
  from[key] === undefined ? {} : ({ [key]: check(from[key], key) } as { [k in K]?: T });

export function noData(t: string, data: Uint8Array): void {
  if (data.length) throw new BadMessage(`${t} comes with data`);
}

/** The end of a `switch` over a message's `t`. */
export const unknownMessage = (t: unknown): never => {
  throw new BadMessage(`no such message: ${String(t).slice(0, 40)}`);
};

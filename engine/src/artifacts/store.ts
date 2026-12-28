// Where stored objects' bytes are kept, and all that is asked of it: a bucket behind the S3 API (./s3_store.ts), or a
// folder on the computer's own disk (./disk_store.ts). ./objects.ts alone uses it: it makes the keys (`t/<team>/<path>`,
// plain names joined with slashes), and keeps the rows that say what is stored, reserved and still to be deleted, which
// are the same whichever store holds the bytes.
//
// Nothing here copies, renames or adds to an object: one is written whole, read whole or in part, and deleted.
import { internalError, ToolError } from "fleetd/shared/errors";

/** Each part of a key: 1 to 128 of `A-Za-z0-9._-`, never starting with a dot, so no key leads out of where they are kept. */
export const PLAIN_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/** Bytes to write as they are read, checked on the way: `body` errors when its source reads otherwise than it should,
 * and `failure` is then why, which is thrown as it is. */
export type Checked = { readonly body: ReadableStream<Uint8Array>; readonly failure: () => unknown };

export type StoredObject = { key: string; bytes: number; modifiedMs?: number };

/** Every write is whole or not at all: whoever reads the key meanwhile gets what was there before. */
export type Store = {
  put(key: string, data: Uint8Array | string, type: string): Promise<void>;
  /** A large object, of which a few MiB are held at a time. */
  putStream(key: string, data: Checked, type: string): Promise<void>;
  /** Writes only over the version whose tag is `over` (null: only where there is none), else throws `Overtaken`; the new version's tag. */
  putOver(key: string, data: Uint8Array | string, type: string, over: string | null): Promise<string>;
  /** Undefined when there is no object, as in each read below. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** The bytes from `from` up to `to`, which is past the last one. */
  range(key: string, from: number, to: number): Promise<Uint8Array | undefined>;
  size(key: string): Promise<number | undefined>;
  /** A small object with the tag of its version. */
  tagged(key: string): Promise<{ data: Uint8Array; tag: string } | undefined>;
  tag(key: string): Promise<string | undefined>;
  /** Gone, whether it was there or not. Throws the store's own error, for the caller to say or to try again. */
  delete(key: string): Promise<void>;
  /** Every object whose key starts with `prefix`, which ends in a slash. */
  list(prefix: string): AsyncIterable<StoredObject>;
  /**
   * An address whoever holds it can GET this one object from for `seconds`, whole or by Range, as plain bytes
   * (application/octet-stream) to save under `disposition`'s name. Nothing is read to make it. Absolute, or relative
   * to the workspace's own address.
   */
  getAddress(key: string, seconds: number, disposition: string): string;
  /**
   * An absolute address that takes PUTs of exactly `length` bytes to this one key, from `at` for `seconds`.
   * `origin` is the workspace's own address, asked only by a store served from there.
   */
  putAddress(key: string, length: number, at: Date, seconds: number, origin: () => Promise<string>): Promise<string>;
  /** Answers a request to an address of this store that the workspace itself serves (`token`), where it has such. */
  answer?(request: Request, team: string, token: string): Promise<Response>;
};

/** A write over a version that is no longer the one stored: nothing was written. */
export class Overtaken extends Error {
  constructor() {
    super("it was changed by another write meanwhile");
  }
}

/**
 * A failure of the store itself: logged without its key (which names a team), answered as the hub's internal error.
 * One the store already put in words for whoever asked (a full disk) is thrown as it is.
 */
export function failed(what: string, error: unknown): never {
  if (error instanceof ToolError) throw error;
  const e = error as { code?: string; name?: string };
  console.error(`object store: ${what} failed (${e?.code ?? e?.name ?? "error"})`);
  throw internalError();
}

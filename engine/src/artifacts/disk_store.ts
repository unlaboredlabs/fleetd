// Stored objects in a folder on the computer's own disk (./store.ts): what a workspace that runs on one computer, with
// no storage service to reach, keeps its files in. OBJECTS_DIR names the folder (./objects.ts); in it,
//   objects/<key>   each object as one file, readable by the service's user alone
//   tmp/            what is being written
//
// A write goes to a file of its own in tmp/, is flushed to the disk, and is then renamed to its key in one step. So a
// key holds a whole object or none, whatever stops the service or the computer meanwhile, and a full disk refuses the
// write and leaves nothing of it. What a stopped service left in tmp/ goes as the folder is opened. One service uses a
// folder at a time: a write over a version (`putOver`) is checked against this process's other writes alone.
//
// Where a bucket signs an address, this store makes one the workspace serves itself, `files/<token>`: the token says
// one key, one direction, until when and how long the object is or what it is saved as, signed with a key made from the
// service's own secret, so it can't be guessed or altered, and it outlives a restart as a bucket's does. An object is
// only ever answered as plain bytes to save: a page someone stored never runs as the workspace's own.
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { ToolError } from "fleetd/shared/errors";
import { failed, Overtaken, PLAIN_NAME, type Store, type StoredObject } from "./store.ts";

const codeOf = (error: unknown) => String((error as { code?: unknown } | undefined)?.code ?? "");
/** No such file, or a key that ends at a folder or goes on past a file: there is no object there. */
const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR", "EISDIR"].includes(codeOf(error));
const isFull = (error: unknown) => ["ENOSPC", "EDQUOT"].includes(codeOf(error));

export class DiskFull extends ToolError {
  constructor() {
    super("failed", "The workspace's disk is full, so this can't be saved.", "Free space on the workspace's machine, then try again.");
  }
}
/** A write's failure: a full disk in words of its own. */
function notWritten(error: unknown): never {
  if (!isFull(error)) failed("put", error);
  console.error("object store: put failed (the disk is full)");
  throw new DiskFull();
}

/** Undefined for what isn't there; the store's own failure otherwise. */
async function read<T>(what: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (isMissing(error)) return undefined;
    failed(what, error);
  }
}

const tagOf = (data: Uint8Array | string) => `"${new Bun.CryptoHasher("sha256").update(data).digest("hex")}"`;

/** Names this process's files in tmp/, so opening a folder again never takes one still being written. */
const RUN = randomUUID();
/** The writes and deletes under way by file, of every instance in this process: those of one file go one after another. */
const turns = new Map<string, Promise<unknown>>();
async function inTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(path) ?? Promise.resolve()).then(work);
  const settled = turn.catch(() => undefined);
  turns.set(path, settled);
  try {
    return await turn;
  } finally {
    if (turns.get(path) === settled) turns.delete(path);
  }
}

/** A folder's entries on the disk itself: a rename holds through a power cut only once they are. */
async function flushFolder(path: string): Promise<void> {
  const folder = await open(path, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/** A PUT whose body isn't the length its address was made for. */
class OtherLength extends Error {}

/** What an address lets its holder do: `for` is the length a PUT must have, or a GET's Content-Disposition. */
type Allowed = { method: "GET" | "PUT"; key: string; untilMs: number; for: number | string };

/** The one range a Range header asks for, or undefined for none or one not served (the whole object then); null for one past the end. */
function rangeOf(header: string | null, size: number): { from: number; to: number } | null | undefined {
  const [, first = "", last = ""] = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "") ?? [];
  if (first === "" && last === "") return undefined;
  const from = first === "" ? Math.max(0, size - Number(last)) : Number(first);
  const to = first === "" || last === "" ? size : Math.min(size, Number(last) + 1);
  if (first !== "" && last !== "" && Number(last) < Number(first)) return undefined;
  return from < to ? { from, to } : null;
}

const plain = (status: number, text: string) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/** The store in the folder `dir`, made when it isn't there; `secret` is what its addresses' signing key is made from. */
export function diskStore(dir: string, secret: string): Store {
  if (!isAbsolute(dir)) throw new Error("OBJECTS_DIR is not an absolute path");
  let objects: string;
  let tmp: string;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    [objects, tmp] = ["objects", "tmp"].map((name) => join(realpathSync(dir), name)) as [string, string];
    for (const folder of [objects, tmp]) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      chmodSync(folder, 0o700);
    }
    for (const name of readdirSync(tmp)) if (!name.startsWith(RUN)) rmSync(join(tmp, name), { recursive: true, force: true });
  } catch (error) {
    throw new Error(`OBJECTS_DIR can't be used (${codeOf(error) || (error as Error).message})`);
  }
  const signingKey = new Uint8Array(hkdfSync("sha256", secret, "fleetd", "addresses of stored objects", 32));

  /** The key's file: each of its parts a plain name, so none leads out of `objects`. */
  function fileOf(key: string): string {
    const names = key.split("/");
    if (!names.every((name) => PLAIN_NAME.test(name))) throw new Error("not a plain name in an object's key");
    return join(objects, ...names);
  }

  /** `chunks` in a file of their own in tmp/, on the disk; nothing is left of it when that fails. */
  async function written(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<string> {
    const path = join(tmp, `${RUN}.${randomUUID()}`);
    const file = await open(path, "wx", 0o600);
    try {
      try {
        for await (const chunk of chunks) {
          for (let at = 0; at < chunk.length; ) at += (await file.write(chunk, at, chunk.length - at)).bytesWritten;
        }
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined);
      throw error;
    }
    return path;
  }

  /** The file `temp` becomes the key's, in one step; `first`, just before it, may refuse. */
  async function place(temp: string, path: string, first?: () => Promise<void>): Promise<void> {
    const folder = dirname(path);
    try {
      await inTurn(path, async () => {
        await first?.();
        for (let tries = 1; ; tries++) {
          let made: string | undefined;
          try {
            made = await mkdir(folder, { recursive: true, mode: 0o700 });
          } catch (error) {
            // A delete can remove the folder between recursive mkdir finding it and checking it's a directory.
            if (tries >= 10) throw error;
            if (codeOf(error) === "ENOENT") continue;
            if (codeOf(error) === "EEXIST" && await lstat(folder).then((s) => s.isDirectory(), (e: unknown) => codeOf(e) === "ENOENT")) continue;
            throw error;
          }
          try {
            await rename(temp, path);
          } catch (error) {
            // A delete beside it took the folder it had just emptied.
            if (codeOf(error) === "ENOENT" && tries < 10) continue;
            throw error;
          }
          const top = made === undefined ? folder : dirname(made);
          for (let at = folder; ; at = dirname(at)) {
            await flushFolder(at);
            if (at === top) return;
          }
        }
      });
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const bytesOf = (data: Uint8Array | string) => [typeof data === "string" ? Buffer.from(data) : data];
  const contents = (path: string) => read("get", () => Bun.file(path).bytes());
  const sizeOf = (path: string) =>
    read("stat", async () => {
      const is = await stat(path);
      return is.isFile() ? is.size : undefined;
    });

  async function* walk(folder: string, prefix: string): AsyncIterable<StoredObject> {
    const entries = (await read("list", () => readdir(folder, { withFileTypes: true }))) ?? [];
    // In the order of their keys, as a bucket lists them.
    const named = entries.flatMap((e) => (e.isDirectory() ? [`${e.name}/`] : e.isFile() ? [e.name] : [])).sort();
    for (const name of named) {
      if (name.endsWith("/")) {
        yield* walk(join(folder, name), prefix + name);
        continue;
      }
      const is = await read("list", () => stat(join(folder, name)));
      if (is) yield { key: prefix + name, bytes: is.size, modifiedMs: Math.floor(is.mtimeMs) };
    }
  }

  const sign = (said: string) => createHmac("sha256", signingKey).update(said).digest();
  /** An address, relative to the workspace's own: what it allows, then its signature. */
  function address(allowed: Allowed): string {
    fileOf(allowed.key);
    const said = Buffer.from(JSON.stringify(allowed)).toString("base64url");
    return `files/${said}.${sign(said).toString("base64url")}`;
  }
  /** What `token` allows, for as long as it does; undefined for one this store didn't make, or made too long ago. */
  function allowedBy(token: string): Allowed | undefined {
    const [said = "", signature = "", ...more] = token.split(".");
    const [given, right] = [Buffer.from(signature, "base64url"), sign(said)];
    if (more.length > 0 || given.length !== right.length || !timingSafeEqual(given, right)) return undefined;
    const allowed = JSON.parse(Buffer.from(said, "base64url").toString()) as Allowed;
    return Date.now() < allowed.untilMs ? allowed : undefined;
  }

  async function send(request: Request, path: string, disposition: string): Promise<Response> {
    const size = await sizeOf(path);
    if (size === undefined) return plain(404, "This file is no longer in the workspace.");
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-disposition": disposition,
      "content-security-policy": "sandbox; default-src 'none'",
      "x-content-type-options": "nosniff",
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
    };
    const range = rangeOf(request.headers.get("range"), size);
    if (range === null) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
    if (range === undefined) return new Response(Bun.file(path), { headers: { ...headers, "content-length": String(size) } });
    return new Response(Bun.file(path).slice(range.from, range.to), {
      status: 206,
      headers: { ...headers, "content-range": `bytes ${range.from}-${range.to - 1}/${size}`, "content-length": String(range.to - range.from) },
    });
  }

  async function take(request: Request, path: string, length: number): Promise<Response> {
    const says = request.headers.get("content-length");
    if (says !== null && Number(says) !== length) return plain(403, "This address takes another number of bytes.");
    async function* body() {
      let got = 0;
      for await (const chunk of request.body ?? []) {
        got += chunk.length;
        if (got > length) break;
        yield chunk;
      }
      if (got !== length) throw new OtherLength();
    }
    try {
      await place(await written(body()), path);
    } catch (error) {
      if (error instanceof OtherLength) return plain(403, "This address takes another number of bytes.");
      if (isFull(error)) return plain(507, new DiskFull().message);
      console.error(`object store: put failed (${codeOf(error) || (error as Error).name})`);
      return plain(500, "It couldn't be saved.");
    }
    return new Response(null, { status: 200 });
  }

  return {
    async put(key, data) {
      const path = fileOf(key);
      try {
        await place(await written(bytesOf(data)), path);
      } catch (error) {
        notWritten(error);
      }
    },
    async putStream(key, { body, failure }) {
      const path = fileOf(key);
      try {
        await place(await written(body), path);
      } catch (error) {
        if (failure() !== undefined) throw failure();
        notWritten(error);
      }
    },
    async putOver(key, data, _type, over) {
      const path = fileOf(key);
      try {
        await place(await written(bytesOf(data)), path, async () => {
          const now = await contents(path);
          if ((now === undefined ? null : tagOf(now)) !== over) throw new Overtaken();
        });
      } catch (error) {
        if (error instanceof Overtaken) throw error;
        notWritten(error);
      }
      return tagOf(data);
    },
    get: async (key) => contents(fileOf(key)),
    async range(key, from, to) {
      const path = fileOf(key);
      return await read("get", () => Bun.file(path).slice(from, to).bytes());
    },
    size: async (key) => sizeOf(fileOf(key)),
    async tagged(key) {
      const data = await contents(fileOf(key));
      return data && { data, tag: tagOf(data) };
    },
    async tag(key) {
      const data = await contents(fileOf(key));
      return data && tagOf(data);
    },
    async delete(key) {
      const path = fileOf(key);
      try {
        await inTurn(path, () => unlink(path));
      } catch (error) {
        // Of a folder, macOS says EPERM where Linux says EISDIR; of a file, it is a failure.
        const folder = codeOf(error) === "EPERM" && (await stat(path).catch(() => undefined))?.isDirectory();
        if (!isMissing(error) && !folder) throw error;
      }
      // The folders it was the last one in go too; the first that still holds something ends it.
      for (let at = dirname(path); at !== objects; at = dirname(at)) {
        const more = await rmdir(at).then(() => true, (error: unknown) => isMissing(error));
        if (!more) return;
      }
    },
    list: (prefix) => walk(fileOf(prefix.slice(0, -1)), prefix),
    getAddress(key, seconds, disposition) {
      if (!disposition.startsWith("attachment")) throw new Error("a stored object is only ever handed out to be saved");
      return address({ method: "GET", key, untilMs: Date.now() + seconds * 1000, for: disposition });
    },
    putAddress: async (key, length, at, seconds, origin) => `${await origin()}/${address({ method: "PUT", key, untilMs: at.getTime() + seconds * 1000, for: length })}`,
    async answer(request, team, token) {
      const allowed = allowedBy(token);
      if (!allowed || allowed.method !== request.method || !allowed.key.startsWith(`t/${team}/`)) return plain(403, "This address has expired, or was never given out for this. Ask for the file again.");
      const path = fileOf(allowed.key);
      return allowed.method === "GET" ? await send(request, path, allowed.for as string) : await take(request, path, allowed.for as number);
    },
  };
}

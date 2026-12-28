// The files every machine on a server starts from (the hypervisor, the kernel, the root image), got by checksum: a
// file is in the folder under its SHA-256 or it isn't there. One that is there is used as it is, so a server that was
// prepared with them fetches nothing; one that isn't is fetched, and counts only if it has the pinned sum and size.
// So where it comes from needn't be trusted.
//
// A file is read once, on its way to the disk: summed and written in the same pass, under another name until it is
// whole and right.
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

export type Pinned = {
  url: string;
  sha256: string;
  bytes: number;
  /** It is a program. */
  run?: true;
};

const PART = ".part";
/** A download from which nothing came for this long has failed: the address may be slow, but not silent. */
const STALL_MS = 30_000;
/** By path: a file is fetched by one at a time, so two never write the same one. */
const fetching = new Map<string, Promise<string>>();

/** The path of the file with this sum, fetched first if it isn't there. Throws when it can't be had, and leaves nothing. */
export function fetched(dir: string, file: Pinned, stallMs = STALL_MS): Promise<string> {
  const path = join(dir, file.sha256);
  if (existsSync(path)) return Promise.resolve(path);
  let one = fetching.get(path);
  if (!one) {
    one = fetch1(dir, path, file, stallMs).finally(() => fetching.delete(path));
    fetching.set(path, one);
  }
  return one;
}

async function fetch1(dir: string, path: string, file: Pinned, stallMs: number): Promise<string> {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const part = `${path}.${process.pid}${PART}`;
  const short = file.sha256.slice(0, 12);
  const stop = new AbortController();
  let timer: Timer | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(new Error(`${short}: nothing came for ${stallMs / 1000} s`)), stallMs);
  };
  try {
    wait();
    const answer = await fetch(file.url, { redirect: "follow", signal: stop.signal });
    if (!answer.ok || !answer.body) throw new Error(`${short}: its address answers ${answer.status}`);
    const sum = new Bun.CryptoHasher("sha256");
    const out = Bun.file(part).writer({ highWaterMark: 1 << 20 });
    let bytes = 0;
    try {
      for await (const chunk of answer.body) {
        wait();
        bytes += chunk.length;
        if (bytes > file.bytes) throw new Error(`${short}: more than its ${file.bytes} bytes came`);
        sum.update(chunk);
        const wrote = out.write(chunk);
        if (wrote instanceof Promise) await wrote;
      }
    } finally {
      await out.end();
    }
    if (bytes !== file.bytes || sum.digest("hex") !== file.sha256) throw new Error(`${short}: what came isn't the pinned file`);
    chmodSync(part, file.run ? 0o755 : 0o644);
    renameSync(part, path);
    return path;
  } catch (e) {
    rmSync(part, { force: true });
    throw stop.signal.aborted ? stop.signal.reason : e;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/** All of `pins` at once: `() => paths`. A fetch that failed is tried again by the next call. */
export function pinned<K extends string>(dir: string, pins: Record<K, Pinned>): () => Promise<Record<K, string>> {
  // What a program that died left half fetched.
  if (existsSync(dir)) for (const file of readdirSync(dir)) if (file.endsWith(PART)) rmSync(join(dir, file), { force: true });
  let all: Promise<Record<K, string>> | undefined;
  return () =>
    (all ??= Promise.all((Object.entries(pins) as [K, Pinned][]).map(async ([name, file]) => [name, await fetched(dir, file)] as const))
      .then((paths) => Object.fromEntries(paths) as Record<K, string>)
      .catch((e) => {
        all = undefined;
        throw e;
      }));
}

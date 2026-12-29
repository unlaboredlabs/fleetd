// The files every machine on a server starts from (the hypervisor, the kernel, the root image), got by checksum: a
// file is in the folder under its SHA-256 or it isn't there. One that is there is used as it is, so a server that was
// prepared with them fetches nothing; one that isn't is fetched, and counts only if it has the pinned sum and size.
// So where it comes from needn't be trusted.
//
// A file is read once, on its way to the disk: summed and written in the same pass, under another name until it is
// whole and right.
//
// The address may fail for minutes while a machine waits for its file. So a download that brings nothing is begun
// again at once on a new connection, one that was answered with something else after a pause, and each time it is
// said why: a machine's start waits for its files (./server.ts), and they come as soon as the address does. Only a
// file that came whole and is another one isn't asked for again: no waiting mends a pin, and it is the whole file
// each time.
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
/** A download from which nothing came for this long has failed: the address may be slow, but not silent. So long at
 * the first try and as much longer at each next, up to the most: an address that takes its time to answer gets it. */
const STALL_MS = 5_000;
const MOST_STALL_MS = 30_000;
/** The pause before a file is asked for again grows by this much with each try, up to the most. */
const PAUSE_MS = 1_000;
const MOST_PAUSE_MS = 10_000;
/** Nothing came: the next try needs no pause, the wait was one. */
class Silent extends Error {}
/** All of it came, and it is another file. */
class Wrong extends Error {}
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
    timer = setTimeout(() => stop.abort(new Silent(`${short}: nothing came for ${stallMs / 1000} s`)), stallMs);
  };
  try {
    wait();
    const answer = await fetch(file.url, { redirect: "follow", signal: stop.signal });
    wait();
    if (!answer.ok || !answer.body) throw new Error(`${short}: its address answers ${answer.status}`);
    const sum = new Bun.CryptoHasher("sha256");
    const out = Bun.file(part).writer({ highWaterMark: 1 << 20 });
    let bytes = 0;
    try {
      for await (const chunk of answer.body) {
        // Only the address is timed, not this server's own disk.
        clearTimeout(timer);
        bytes += chunk.length;
        if (bytes > file.bytes) throw new Wrong(`${short}: more than its ${file.bytes} bytes came`);
        sum.update(chunk);
        const wrote = out.write(chunk);
        if (wrote instanceof Promise) await wrote;
        wait();
      }
    } finally {
      await out.end();
    }
    if (bytes < file.bytes) throw new Error(`${short}: ${bytes} of its ${file.bytes} bytes came`);
    if (sum.digest("hex") !== file.sha256) throw new Wrong(`${short}: what came isn't the pinned file`);
    chmodSync(part, file.run ? 0o755 : 0o644);
    renameSync(part, path);
    return path;
  } catch (e) {
    rmSync(part, { force: true });
    if (stop.signal.aborted) throw stop.signal.reason;
    const why = e instanceof Error ? e.message : String(e);
    throw why.startsWith(short) ? e : new Error(`${short}: ${why}`);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/** All of `pins` at once: `() => paths`, begun by the first call. A file that doesn't come is asked for again until
 * it does, and `log` hears each time which file, why and the how manieth try it was: whoever waits for the paths
 * waits as long as it takes. A file that came and is another one fails the call instead, and the next call asks anew. */
export function pinned<K extends string>(dir: string, pins: Record<K, Pinned>, log: (why: string) => void, times = { stallMs: STALL_MS, pauseMs: PAUSE_MS }): () => Promise<Record<K, string>> {
  // What a program that died left half fetched.
  if (existsSync(dir)) for (const file of readdirSync(dir)) if (file.endsWith(PART)) rmSync(join(dir, file), { force: true });
  const sure = async (file: Pinned): Promise<string> => {
    for (let tries = 1; ; tries += 1) {
      try {
        return await fetched(dir, file, Math.min(MOST_STALL_MS, times.stallMs * tries));
      } catch (e) {
        if (e instanceof Wrong) throw e;
        log(`${e instanceof Error ? e.message : String(e)}, try ${tries}`);
        if (!(e instanceof Silent)) await Bun.sleep(Math.min(MOST_PAUSE_MS, times.pauseMs * tries));
      }
    }
  };
  // By file, so that one which failed is asked for anew while the others go on as they are.
  const coming = new Map<K, Promise<string>>();
  const one = (name: K, file: Pinned): Promise<string> => {
    let path = coming.get(name);
    if (!path) {
      path = sure(file);
      coming.set(name, path);
      path.catch(() => coming.delete(name));
    }
    return path;
  };
  return async () => Object.fromEntries(await Promise.all((Object.entries(pins) as [K, Pinned][]).map(async ([name, file]) => [name, await one(name, file)] as const))) as Record<K, string>;
}

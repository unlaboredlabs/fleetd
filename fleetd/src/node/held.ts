// The node does everything on one thread, so a call it waits in there holds up every agent of the machine: a small file
// that memory let go of takes seconds to come while the disk is busy. A thread beside it (./held-worker.ts) sees each such
// wait and which file it was for, and the node's log says so: from outside, only that the node didn't answer shows.
import { nowIso } from "./util.ts";

/** A wait of the node's one thread: how long, and the calls it was in. */
export type Hold = { ms: number; on: string[] };

/** As ./sessions/disk.ts finds its own. */
const WORKER = Bun.main.startsWith("/$bunfs/") ? "./src/node/held-worker.ts" : new URL("./held-worker.ts", import.meta.url).href;

const log = (hold: Hold) => console.warn(`${nowIso()} WARN the node's one thread was held up ${JSON.stringify(hold)}`);

/** Says each wait of this thread, until stopped. Only Linux tells what a thread waits in. */
export function sayHolds(say: (hold: Hold) => void = log): () => void {
  if (process.platform !== "linux") return () => {};
  const worker = new Worker(WORKER, { smol: true });
  worker.unref();
  worker.onmessage = ({ data }: MessageEvent<Hold>) => say(data);
  // A kernel that doesn't say: the node goes on without.
  worker.onerror = () => worker.terminate();
  return () => worker.terminate();
}

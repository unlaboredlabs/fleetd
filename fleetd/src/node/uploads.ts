// The recordings a node still owes the hub: the heartbeat's `busy.uploads`.
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { UPLOAD_BUSY_SECS } from "../shared/node_link.ts";

/** Where each kind of screen keeps its recordings until the hub has them. */
const recordingRoots = (home: string) => [
  join(home, "browser", "recordings"),
  join(home, "device", "recordings"),
  join(home, "device", "ios", "recordings"),
  join(home, "desktop", "recordings"),
];

/** Recordings that ended within UPLOAD_BUSY_SECS and haven't reached the hub yet (the heartbeat's `busy.uploads`).
 * Off the event loop: what memory let go of comes from the disk again, which takes seconds while it is busy. */
export async function uploads(home: string, now = Date.now()): Promise<number> {
  const within = UPLOAD_BUSY_SECS * 1000;
  let n = 0;
  for (const root of recordingRoots(home)) {
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = join(root, name);
      try {
        if (!(JSON.parse(await readFile(join(dir, "session.json"), "utf8")) as { endedAt?: string }).endedAt) continue;
      } catch {
        continue;
      }
      const changed = async (path: string) => now - ((await stat(path).catch(() => undefined))?.mtimeMs ?? -Infinity) < within;
      if ((await changed(dir)) || (await changed(join(dir, "session.json")))) n++;
    }
  }
  return n;
}

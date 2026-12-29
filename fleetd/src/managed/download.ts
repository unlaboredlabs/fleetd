// A download inside a workspace's machine, asked for again until it is there: its coding programs (./programs.ts).
//
// The address may fail for minutes while an agent's start waits for its program. So a download that brings nothing is
// begun again at once on a new connection, one that was answered with something else after a pause, and each time it
// is said why. After `giveUpMs` without the file it fails with the last reason and how often it was tried, also in
// the middle of a download that still comes, but slowly: the start then fails with a cause, and the next one asks
// anew. Whether what came is the right file is its caller's to check, and a wrong one is not asked for again.
import { rmSync } from "node:fs";

export type Times = { stallMs: number; pauseMs: number; giveUpMs: number };
/**
 * `stallMs`: a download from which nothing came for this long has failed. The address may be slow, but not silent.
 * So long at the first try and as much longer at each next, up to MOST_STALL_MS: one that takes its time to answer
 * gets it. `pauseMs`: the pause before the next try grows by this much each time, up to MOST_PAUSE_MS.
 */
export const TIMES: Times = { stallMs: 5_000, pauseMs: 1_000, giveUpMs: 5 * 60_000 };
const MOST_STALL_MS = 30_000;
const MOST_PAUSE_MS = 10_000;
/** Nothing came: the next try needs no pause, the wait was one. */
class Silent extends Error {}
/** The time for the whole of it is over. */
class Over extends Error {}

/** `url` into the file `path`, once, in at most `leftMs`. Leaves no file when it fails. */
async function once(url: string, path: string, stallMs: number, leftMs: number): Promise<void> {
  const stop = new AbortController();
  const over = setTimeout(() => stop.abort(new Over("not all of it came in time")), leftMs);
  let timer: Timer | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(new Silent(`nothing came for ${stallMs / 1000} s`)), stallMs);
  };
  try {
    wait();
    const answer = await fetch(url, { redirect: "follow", signal: stop.signal });
    wait();
    if (!answer.ok || !answer.body) throw new Error(`its address answers ${answer.status}`);
    const out = Bun.file(path).writer({ highWaterMark: 1 << 20 });
    try {
      for await (const chunk of answer.body) {
        // Only the address is timed, not the machine's own disk.
        clearTimeout(timer);
        const wrote = out.write(chunk);
        if (wrote instanceof Promise) await wrote;
        wait();
      }
    } finally {
      await out.end();
    }
  } catch (e) {
    rmSync(path, { force: true });
    throw stop.signal.aborted ? stop.signal.reason : e;
  } finally {
    clearTimeout(timer);
    clearTimeout(over);
    stop.abort();
  }
}

/** `url` into the file `path`. `log` hears each try that failed: whose address, why, the how manieth. */
export async function fetched(url: string, path: string, log: (line: string) => void = console.error, times: Times = TIMES): Promise<void> {
  // Whose address it is, never its path or what follows.
  const from = new URL(url).host;
  const began = performance.now();
  const left = () => times.giveUpMs - (performance.now() - began);
  for (let tries = 1; ; tries += 1) {
    try {
      return await once(url, path, Math.min(MOST_STALL_MS, times.stallMs * tries), left());
    } catch (e) {
      const why = `${from}: ${e instanceof Error ? e.message : String(e)}`;
      const pause = e instanceof Silent ? 0 : Math.min(MOST_PAUSE_MS, times.pauseMs * tries);
      // A pause that reaches the end isn't begun: no try could follow it.
      if (e instanceof Over || left() <= pause) throw new Error(`${why}, after ${tries} tries in ${Math.round((performance.now() - began) / 1000)} s`);
      log(`a program's download: ${why}, try ${tries}`);
      await Bun.sleep(pause);
    }
  }
}

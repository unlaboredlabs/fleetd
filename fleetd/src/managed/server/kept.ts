// What the program on a server keeps beside its memory, so that one started again knows what the one before promised:
// each machine's permit, the newest number of each part, the orders it took in. One small file where the link is kept,
// in memory (/run): a server that was switched off has no machines left, and no file.
//
// It is written before anything it says is acted on, whole, and put in place in one step.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Report, Vm } from "../../shared/managed/server.ts";

export type KeptVm = Vm & {
  /** What ../vm knows this start of it by: its own, kept before it is used. */
  name: string;
  state: Report["vms"][number]["state"];
  /** Something inside it may be running: from its start, and again from before it is let go on, until its freezing is
   * confirmed. Such a one is stopped when its permit is long over, whatever its state. */
  runs: boolean;
  /** What the last `run` asked, what it has, confirmed, and the most it may hold: the most ../vm was asked for since
   * a reading confirmed a size. The larger of the first and the last is reserved. */
  wantMb: number;
  hasMb: number;
  holdsMb: number;
  /** Its permit's end, on the clock of `boot`. */
  until: number;
  /** Which of the server's networks for machines is its own (./net.ts). */
  slot: number;
};

export type Kept = {
  /** Which start of the server its times count from: a file of another one says nothing. */
  boot: string;
  /** The last report's number, and when each young one was sent. */
  n: number;
  reports: [n: number, sent: number][];
  /** The newest order taken in. */
  order: number;
  /** Until when the server stays, on the clock of `boot`: then it switches itself off. Null: it has no such time. */
  stay: number | null;
  /** By part, the newest number it was told of, and whether that was to end it. */
  newest: Record<string, { number: number; ended: boolean }>;
  /** The network the next machine gets: each in turn, so that one just left isn't the next machine's (./net.ts). */
  slot: number;
  vms: KeptVm[];
};

/** What was kept in this start of the server, or nothing: no file, another start's, or one that can't be read. */
export function load(path: string, boot: string): Kept | undefined {
  try {
    const kept = JSON.parse(readFileSync(path, "utf8")) as Kept;
    return kept.boot === boot && Array.isArray(kept.vms) && Array.isArray(kept.reports) && typeof kept.newest === "object" && Number.isInteger(kept.slot) ? kept : undefined;
  } catch {
    return undefined;
  }
}

export function save(path: string, kept: Kept): void {
  writeFileSync(`${path}.new`, JSON.stringify(kept), { mode: 0o600 });
  renameSync(`${path}.new`, path);
}

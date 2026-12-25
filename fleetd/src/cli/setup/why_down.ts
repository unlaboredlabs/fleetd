// Why the workspace on this machine doesn't run, for the place the person asked (`fleetd doctor`, `fleetd init`): its
// database looked at now, else what it said in its log as it gave up.
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { damage, damagedSaid } from "../../hub/backup/trouble.ts";
import type { Failure } from "../common.ts";

/** How much of the log's end is read: a start says little before it refuses. */
const TAIL = 64 * 1024;
const REFUSED = "fleetd: ";
const RUNS = "fleetd workspace: home ";

const split = (said: string): Failure => {
  const at = said.indexOf(". Fix: ");
  return at < 0 ? { message: said, fix: "fix that, then run fleetd init again" } : { message: said.slice(0, at), fix: said.slice(at + 7) };
};

/** The damage to `home`'s database and what mends it; undefined for a sound one, or none. */
export function damagedDatabase(home: string): Failure | undefined {
  const path = join(home, "hub.sqlite");
  if (!existsSync(path)) return undefined;
  try {
    const what = damage(path);
    return what === undefined ? undefined : split(damagedSaid(what, path));
  } catch {
    return undefined;
  }
}

/** The log's length now: what a start says comes after it. */
export function logEnd(log: string): number {
  try {
    return Bun.file(log).size;
  } catch {
    return 0;
  }
}

/** What the workspace said as it last gave up starting, past byte `since` of its log; undefined once it started. */
export function refusal(log: string, since = 0): Failure | undefined {
  let text: string;
  try {
    const fd = openSync(log, "r");
    try {
      const { size } = fstatSync(fd);
      const from = Math.max(since, size - TAIL);
      const bytes = Buffer.alloc(Math.max(0, size - from));
      text = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, from)).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  const last = lines.findLastIndex((l) => l.startsWith(REFUSED) || l.includes(RUNS));
  const line = lines[last];
  return line?.startsWith(REFUSED) ? split(line.slice(REFUSED.length)) : undefined;
}

/** Why nothing answers for the workspace in `home`, when that can be told. */
export const whyDown = (home: string): Failure | undefined => damagedDatabase(home) ?? refusal(join(home, "hub.log"));

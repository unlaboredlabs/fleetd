// What a program really read of this repository: the inputs a passed result holds for (record.ts). trace.c watches the program
// and everything it starts, and writes down each path they look at.
import { join } from "node:path";

/** The look mark.ts takes once a test's modules are all found and the first of them starts, and mark_preload.ts once a preload's are.
 * preload.ts takes it again at the very end, after a look at every module of the run. */
export const MARK = "/.reuse-mark";
/** The look preload.ts takes when the suite's preload has ended and the search for the test's modules begins (trace.c has it too). */
export const SEARCH = `${MARK}-search`;

export type Reads = {
  /** Paths in the repository whose content or absence it saw, relative to its root ("" is the root). */
  paths: Set<string>;
  /** Folders whose names it listed. */
  lists: Set<string>;
  /** Folders it listed only to find its modules, so far as the trace can tell (record.ts). */
  searched: Set<string>;
  /** Files it made itself, before any look at them. */
  made: Set<string>;
  /** What it gave another name. */
  moved: Set<string>;
  /** It opened something of .git, which any commit may change. */
  git: boolean;
  /** Where it connected outside this computer. */
  net: Set<string>;
  /** It started sudo, which does nothing under a trace of an ordinary user's. */
  sudo: boolean;
  /** What the trace couldn't place: the result can't be kept. */
  unknown: Set<string>;
};

let built: Promise<string> | undefined;
/** The tracer, made once in `dir`. */
export const tracer = (dir: string): Promise<string> => (built ??= build(join(dir, "trace")));

async function build(to: string): Promise<string> {
  const cc = Bun.spawn(["cc", "-O2", "-Wall", "-o", to, join(import.meta.dir, "trace.c")], { stdout: "inherit", stderr: "inherit" });
  if ((await cc.exited) !== 0) throw new Error("trace.c doesn't compile");
  return to;
}

const nothing = (): Reads => ({ paths: new Set(), lists: new Set(), searched: new Set(), made: new Set(), moved: new Set(), git: false, net: new Set(), sudo: false, unknown: new Set() });

/** What a run without a trace may have read: all there is, here and on the network. */
export const anything = (): Reads => ({ ...nothing(), git: true, net: new Set(["wherever it leads"]) });

/** trace.c's records; undefined for a trace with no end. `marked`: nothing of the repository's ran before mark_preload.ts (run.ts). */
export function readsOf(records: string, marked: boolean): Reads | undefined {
  const reads = nothing();
  // The folders the command's own process lists before a MARK are only how modules are found by name, which each module's own
  // path stands for (record.ts). Where that look never comes, in a preload or in the test, each counts. So does each when the
  // one at the end doesn't: a file imported for its path alone is found in such a list and never opened.
  const early = new Set<string>();
  let looks = 0;
  const count = () => {
    for (const dir of early) reads.lists.add(dir);
    early.clear();
  };
  let clears = marked;
  let ended = false;
  for (const record of records.split("\0")) {
    const what = record.slice(1);
    switch (record[0]) {
      case "c":
        if (!reads.paths.has(what)) reads.made.add(what);
        reads.paths.add(what);
        break;
      case "r": reads.paths.add(what); break;
      case "m":
        reads.paths.add(what);
        reads.moved.add(what);
        break;
      case "l": reads.lists.add(what); break;
      case "e": early.add(what); break;
      case "k":
        looks++;
        if (!clears) break;
        for (const dir of early) reads.searched.add(dir);
        early.clear();
        break;
      case "f": count(); clears = true; looks = 0; break;
      case "g": reads.git = true; break;
      case "n": reads.net.add(what); break;
      case "s": reads.sudo = true; break;
      case "u": reads.unknown.add(what); break;
      case "x": ended = true; break;
    }
  }
  count();
  if (looks < 2) for (const dir of reads.searched) reads.lists.add(dir);
  return ended ? reads : undefined;
}

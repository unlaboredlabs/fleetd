// Takes from the checkout every file a whole job's result isn't kept under (jobs.ts), before the job starts: one that reads a
// file nobody named fails here, on the pull request that adds the read, and never passes later on a result that didn't hold.
//
//   bun fleetd/scripts/reuse/only.ts <job>
//
// A folder that counts for its names alone keeps them, on empty files.
import { mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { outside } from "./closure.ts";
import { inputs, JOBS } from "./jobs.ts";
import { type Inputs, Tree } from "./record.ts";

/** Leaves of `tree`, checked out at `repo`, what `kept` names; returns how many files went. */
export function leave(repo: string, tree: Tree, kept: Inputs): number {
  if (kept.includes("*")) return 0;
  const whole = kept.filter((input) => input.endsWith("/**")).map((input) => input.slice(0, -3));
  const named = kept.filter((input) => input.endsWith("/")).map((input) => (input === "/" ? "." : input.slice(0, -1)));
  let gone = 0;
  const emptied = new Set<string>();
  for (const path of tree.paths()) {
    if (whole.some((each) => path === each || path.startsWith(`${each}/`))) continue;
    gone++;
    if (named.includes(dirname(path))) writeFileSync(join(repo, path), "");
    else {
      rmSync(join(repo, path));
      for (let folder = dirname(path); folder !== "." && !emptied.has(folder); folder = dirname(folder)) emptied.add(folder);
    }
  }
  // A folder left empty goes too, unless its name is what counts.
  for (const folder of [...emptied].sort((a, b) => b.length - a.length)) {
    if (!named.includes(dirname(folder)) && !named.includes(folder)) {
      try {
        rmdirSync(join(repo, folder));
      } catch {
        // Something of it stays.
      }
    } else mkdirSync(join(repo, folder), { recursive: true });
  }
  return gone;
}

if (import.meta.main) {
  const [id] = process.argv.slice(2);
  const job = JOBS[id ?? ""];
  if (!job) throw new Error(`bun fleetd/scripts/reuse/only.ts <${Object.keys(JOBS).join("|")}>`);
  const repo = join(import.meta.dir, "../../..");
  const tree = await Tree.read(repo);
  const gone = leave(repo, tree, inputs(job, (folders) => outside(repo, tree, folders)));
  console.log(`${gone} files this job doesn't name taken out of the checkout`);
}

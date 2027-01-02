// Main's store after a run of main: what it had, and what this run's jobs left (tests.ts, plan.ts).
//
//   bun fleetd/scripts/reuse/keep.ts <store.gz>
//
// PLANNED: the jobs the plan asked for. Only main's own runs save it, to the cache every run reads.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Api, github, left, patient } from "./adopt.ts";
import type { Part } from "./plan.ts";
import { Tree } from "./record.ts";
import { Store } from "./store.ts";
import { testsOf } from "./suites.ts";

/** How long GitHub is given each time it turns a question away. At most four questions follow one another, in a job of five minutes. */
const WAITS = [5_000, 15_000, 30_000];

/** Adds to `store` what main's run `run` left, all parts of `planned`. When that can't all be read, a test may have failed that passed before, so no
 * pass is kept and the next run runs every test: nothing for main to be red over. */
export async function keep(store: Store, api: Api, run: number, planned: number[] = [], waits = WAITS): Promise<Store> {
  try {
    return store.merge(await left(patient(api, waits), run, "main", { planned })).settle();
  } catch (error) {
    console.log(`::warning::no pass kept, as this run's results can't all be read: ${error}`);
    return store.unpass();
  }
}

if (import.meta.main) {
  const [kept] = process.argv.slice(2);
  if (!kept) throw new Error("bun fleetd/scripts/reuse/keep.ts <store.gz>");
  const store = Store.from(existsSync(kept) ? readFileSync(kept) : undefined);
  const before = store.size;
  const planned = (JSON.parse(process.env.PLANNED!) as Part[]).map(({ part }) => part);
  const names = new Set(testsOf(await Tree.read(join(import.meta.dir, "../../.."))).map((test) => test.name));
  const all = (await keep(store, github(process.env), Number(process.env.GITHUB_RUN_ID), planned)).tidy(Date.now(), (test) => names.has(test));
  const bytes = all.bytes();
  writeFileSync(kept, bytes);
  console.log(`${before} results before, ${all.size} now, ${bytes.length} bytes`);
}

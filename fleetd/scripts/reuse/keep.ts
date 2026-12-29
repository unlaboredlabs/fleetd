// Main's store after a run of main: what it had, and what this run's jobs left (tests.ts, plan.ts).
//
//   bun fleetd/scripts/reuse/keep.ts <store.gz>
//
// Only main's own runs save it, to the cache every run reads.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { github, left } from "./adopt.ts";
import { Tree } from "./record.ts";
import { Store } from "./store.ts";
import { testsOf } from "./suites.ts";

const [kept] = process.argv.slice(2);
if (!kept) throw new Error("bun fleetd/scripts/reuse/keep.ts <store.gz>");
const store = Store.from(existsSync(kept) ? readFileSync(kept) : undefined);
const before = store.size;
const names = new Set(testsOf(await Tree.read(join(import.meta.dir, "../../.."))).map((test) => test.name));
// Without this run's results the next run runs its tests again: nothing for main to be red over.
const ran = await left(github(process.env), Number(process.env.GITHUB_RUN_ID), "main").catch((error: unknown) => (console.log(`::warning::nothing kept of this run: ${error}`), Store.empty()));
const all = store.merge(ran).tidy(Date.now(), (test) => names.has(test));
const bytes = all.bytes();
writeFileSync(kept, bytes);
console.log(`${before} results before, ${all.size} now, ${bytes.length} bytes`);

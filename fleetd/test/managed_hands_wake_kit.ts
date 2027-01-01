// What the managed_hands_wake tests share: a computer after a real sleep, and its batches of tool files.
import { Database } from "bun:sqlite";
import { expect, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { done, OK, setup } from "./managed_hands_kit.ts";

export const folder = "packages/a/node_modules";
export const first = folder + "/one";
export const last = folder + "/z/last";

export type Hands = Awaited<ReturnType<typeof setup>>;

export async function nextBatch(a: Hands) {
  const n = a.keeper.gate(false, true, "next");
  await waitFor(() => a.keeper.gated.has(n), 5_000, "a batch of tool files");
}

// The 100 ms comparison budget can expire after any entry. Even one entry
// per batch leaves room for the 2,500 files and subsequent transfers.
export async function batchesUntil(a: Hands, finished: () => boolean) {
  let turns = 0;
  while (!finished()) {
    if (++turns > 5_000) throw new Error("tool batches never finished");
    await nextBatch(a);
  }
  return turns;
}

export function drainTools(a: Hands, ...ops: string[]) {
  // A command that saved everything at exit never gets a separate home message.
  return batchesUntil(a, () => ops.every((op) => !a.op(op).end?.left || a.op(op).home));
}

export function slowClock() {
  const now = performance.now.bind(performance);
  let elapsed = 0;
  return spyOn(performance, "now").mockImplementation(() => now() + ++elapsed);
}

export async function drainSlowly(a: Hands, op: string) {
  // Force the comparison to span more than the 20 turns that used to be assumed.
  using clock = slowClock();
  expect(await drainTools(a, op)).toBeGreaterThan(20);
}

/** A real sleep, then a different boot with all the old inode numbers still plausible. */
export async function sleep(extra = "") {
  const a = await setup();
  const rested = join(a.dir, "commands-rested");
  await a.place.close();
  await a.open({ rested });
  const [ours, theirs] = link();
  a.place.join(theirs);
  a.keeper.join(a.copy.beside(ours, a.record));
  a.begin("install", `set -e
git init -q
printf 'node_modules/\\nvendor/\\n' > .gitignore
mkdir -p ${folder}/z vendor
echo source > source
echo tracked > vendor/tracked
truncate -s 1M vendor/ignored
git add -f vendor/tracked source
echo one > ${first}
echo last > ${last}
echo remove > ${folder}/z/remove
echo unchanged > ${folder}/z/unchanged
${extra}
for i in $(seq 2500); do echo "$i" > ${folder}/f$i; done`);
  expect(await a.end("install")).toEqual(OK);
  await a.gate();
  ours.close();
  await waitFor(() => existsSync(rested), 10_000, "a clean rest");
  await a.place.close();
  const db = new Database(join(a.options.state, "state.sqlite"));
  db.run("UPDATE meta SET kernel = 'before'");
  db.close();
  const reads = new Set<string>();
  const open = Tree.prototype.open;
  const spy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
    reads.add(path);
    return open.call(this, path);
  });
  done.push(() => spy.mockRestore());
  a.keeper = new FakeKeeper(a.record, { tools: true });
  return { a, rested, reads, next: () => nextBatch(a) };
}

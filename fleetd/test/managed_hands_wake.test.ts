import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { alike, done, OK, setup, useCgroup } from "./managed_hands_kit.ts";

const folder = "packages/a/node_modules";
const first = folder + "/one";
const last = folder + "/z/last";

/** A real sleep, then a different boot with all the old inode numbers still plausible. */
async function sleep() {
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
  const next = async () => {
    const n = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n), 5_000, "a batch of tool files");
  };
  return { a, rested, reads, next };
}

describe.skipIf(!useCgroup())("a computer after a long sleep", () => {
  test("a command starts and returns during the comparison, with edits on both sides of the walk", async () => {
    const { a, rested, reads, next } = await sleep();
    await a.open({ rested });
    expect(reads.has(a.file("source"))).toBe(true);
    expect(reads.has(a.file("vendor/tracked"))).toBe(true);
    expect(reads.has(a.file(first))).toBe(false);
    expect(existsSync(rested)).toBe(false);
    let pending = false;
    a.join((head) => {
      if (head.t === "ready") pending = !!head.tools;
      if (head.t === "begin") return "repeat";
      return undefined;
    });
    await waitFor(() => pending, 5_000, "pending comparison on wake");
    await next();
    const scanned = [...reads].find((path) => path.startsWith(a.file(folder + "/f")))!;
    expect(scanned).toBeDefined();
    expect(reads.has(a.file(last))).toBe(false);
    a.edit({ [a.file("source")]: "fresh" });
    a.begin("work", `set -e
cat source > answer
echo ONE > ${scanned}
echo LAST > ${last}
echo made > ${folder}/z/new
rm ${folder}/z/remove`);
    expect(await a.end("work")).toEqual({ ...OK, left: "size" });
    expect(a.op("work").end?.tools).toBe(true);
    expect(a.has("answer")).toBe("fresh");
    expect(reads.has(a.file(last))).toBe(false);
    expect(a.ran()).toEqual(["install", "work"]);
    for (let i = 0; i < 20 && !a.op("work").home; i++) await next();
    expect(a.op("work").home).toBe(true);
    expect(a.record.text(scanned)).toBe("ONE\n");
    expect(a.has(last)).toBe("LAST\n");
    expect(a.has(folder + "/z/new")).toBe("made\n");
    expect(a.has(folder + "/z/remove")).toBeUndefined();
    await alike(a);
  }, 20_000);

  test.each([last, "packages/a"])("a conflicting edit of %s can't overwrite a command's change beyond the last watch", async (path) => {
    const { a, rested, reads, next } = await sleep();
    await a.open({ rested });
    a.join();
    a.begin("work", `echo LAST > ${last}`);
    await a.end("work");
    expect(reads.has(a.file(last))).toBe(false);
    a.edit({ [a.file(path)]: path === last ? "stale" : null });
    a.begin("stale", "cat source");
    expect((await a.end("stale")).result.how).toBe("not run");
    expect(a.read(last)).toBe("LAST\n");
    await next();
    expect(a.has(last)).toBe("LAST\n");
    expect(a.ran()).toEqual(["install", "work"]);
  }, 20_000);

  test("a restart after the result finishes the remaining comparison before reporting home", async () => {
    const { a, rested, reads } = await sleep();
    await a.open({ rested });
    a.join();
    a.begin("work", `echo LAST > ${last}`);
    expect(await a.end("work")).toEqual({ ...OK, left: "size" });
    expect(reads.has(a.file(last))).toBe(false);
    await a.place.close();
    await a.open({ rested });
    expect(reads.has(a.file(last))).toBe(true);
    a.join();
    await waitFor(() => a.op("work").home, 5_000, "the files from before the restart");
    expect(a.has(last)).toBe("LAST\n");
    expect(a.ran()).toEqual(["install", "work"]);
  }, 20_000);

  test.each(["missing", "writers", "old keeper", "sleep", "tracked"])("finishes the comparison for %s", async (why) => {
    const { a, rested, reads } = await sleep();
    if (why === "missing") rmSync(rested);
    if (why === "writers") writeFileSync(rested, "before");
    a.write(last, "LAST\n");
    await a.open({ rested });
    expect(reads.has(a.file(last))).toBe(why === "missing" || why === "writers");
    if (why === "old keeper") a.keeper = new FakeKeeper(a.record);
    let ready = false;
    a.join((head) => {
      if (head.t === "ready") ready = true;
      return undefined;
    });
    if (why === "tracked") {
      a.begin("add", "git add -f " + last);
      expect(await a.end("add")).toEqual(OK);
    } else if (why === "sleep") {
      await waitFor(() => ready, 5_000);
      const n = a.keeper.gate(true, true);
      await waitFor(() => a.keeper.gated.has(n), 5_000, "the sleep gate");
    } else {
      a.begin("read", "cat " + last);
      expect(await a.end("read")).toEqual(OK);
      expect(a.record.output("read")[0]).toBe("LAST\n");
    }
    expect(reads.has(a.file(last))).toBe(true);
    expect(a.has(last)).toBe("LAST\n");
  }, 20_000);
});

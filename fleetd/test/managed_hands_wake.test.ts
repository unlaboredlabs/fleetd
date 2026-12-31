import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Notices } from "../src/managed/hands/notices.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { alike, done, OK, setup, useCgroup } from "./managed_hands_kit.ts";

const folder = "packages/a/node_modules";
const first = folder + "/one";
const last = folder + "/z/last";

/** A real sleep, then a different boot with all the old inode numbers still plausible. */
async function sleep(extra = "") {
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
  const next = async () => {
    const n = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n), 5_000, "a batch of tool files");
  };
  return { a, rested, reads, next };
}

describe.skipIf(!useCgroup())("a computer after a long sleep", () => {
  async function duringWalk(restoreLink = false) {
    const wake = await sleep(restoreLink ? `ln source ${last}2` : "");
    const { a, rested, next, reads } = wake;
    if (restoreLink) {
      // Preserve the link but give both names a new inode, as on a restored mount.
      renameSync(a.work, a.work + ".old");
      expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
      expect(statSync(a.file("source")).ino).toBe(statSync(a.file(last + "2")).ino);
    }
    await a.open({ rested });
    let pending = false;
    a.join((head) => {
      if (head.t === "ready") pending = !!head.tools;
      return undefined;
    });
    await waitFor(() => pending, 5_000, "pending comparison on wake");
    await next();
    expect(reads.has(a.file(last))).toBe(false);
    return wake;
  }

  test.each(["new", "restored"])("a write through a %s hard link also updates the tracked source", async (kind) => {
    const { a, next } = await duringWalk(kind === "restored");
    if (kind === "new") {
      a.begin("link", `ln source ${last}2`);
      await a.end("link");
    }
    a.begin("write", `echo EDITED > ${last}2`);
    await a.end("write");
    for (let i = 0; i < 20 && !a.op("write").home; i++) await next();
    await a.gate();
    expect(a.has("source")).toBe("EDITED\n");
    expect(a.has(last + "2")).toBe("EDITED\n");
  }, 20_000);

  test.each(["intact", "lost"])("a touch before comparison is saved with notices %s", async (notices) => {
    const { a, next } = await duringWalk();
    const read = Notices.prototype.read;
    using loss = spyOn(Notices.prototype, "read").mockImplementation(function (this: Notices) {
      read.call(this);
      // Force the same fallback as an inotify overflow, independent of the kernel's queue size.
      if (notices === "lost" && this.paths.has(a.file(last))) this.lost = true;
    });
    a.begin("touch", `touch -d @1600000000 source ${last}`);
    await a.end("touch");
    for (let i = 0; i < 20 && !a.op("touch").home; i++) await next();
    await a.gate();
    const saved = a.copy.tree();
    for (const name of ["source", last]) expect(saved.find(([path]) => path === name)?.[3]).toBe(statSync(a.file(name)).mtimeMs);
  }, 20_000);

  test.each([folder + "/z", "packages/a"])("a new checkout in %s brings its files forward at command end", async (dir) => {
    const { a } = await duringWalk();
    const add = dir === "packages/a" ? "" : `git -C ${dir} add last`;
    a.begin("change", `set -e; git init -q ${dir}; echo EDITED > ${last}; ${add}`);
    expect(await a.end("change")).toEqual(OK);
    expect(a.has(last)).toBe("EDITED\n");
  }, 20_000);

  test.each(["replace the folder", "remove its parent"])("no comparison left after commands %s", async (why) => {
    const { a } = await duringWalk();
    const replace = why === "replace the folder";
    const change = replace ? `rm -rf ${folder} && echo file > ${folder}` : "rm -rf packages/a";
    a.begin("change", "echo node_modules > .gitignore; " + change);
    expect(await a.end("change")).toEqual(OK);
    expect(a.has(last)).toBeUndefined();
    if (replace) expect(a.has(folder)).toBe("file\n");
  }, 20_000);

  test("a removed folder isn't walked at command end", async () => {
    const { a, rested } = await sleep();
    await a.open({ rested });
    a.join();
    using names = spyOn(Tree.prototype, "names");
    a.begin("remove", `rm -rf ${folder}`);
    expect(await a.end("remove")).toEqual({ ...OK, left: "size" });
    expect(names.mock.calls.some(([path]) => path === a.file(folder))).toBe(false);
  }, 20_000);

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
    expect(a.has(last)).toBe("LAST\n");
    expect(reads.has(a.file(folder + "/z/unchanged"))).toBe(false);
    expect(a.ran()).toEqual(["install", "work"]);
    for (let i = 0; i < 20 && !a.op("work").home; i++) await next();
    expect(a.op("work").home).toBe(true);
    expect(a.record.text(scanned)).toBe("ONE\n");
    expect(a.has(last)).toBe("LAST\n");
    expect(a.has(folder + "/z/new")).toBe("made\n");
    expect(a.has(folder + "/z/remove")).toBeUndefined();
    await alike(a);
  }, 20_000);

  test.each([last, "packages/a"])("a conflicting edit of %s can't overwrite a change made before the watches returned", async (path) => {
    const { a, rested, reads, next } = await sleep();
    a.write(last, "LAST\n");
    await a.open({ rested });
    a.join();
    a.begin("work", `cat ${last}`);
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
    a.write(last, "LAST\n");
    await a.open({ rested });
    a.join();
    a.begin("work", `cat ${last}`);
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

  test("fresh install, four short wakes cut off by sleep, then cold rest starts and ends first command without reading node_modules", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    await a.place.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let cutNext = false;
    let [ours, theirs] = link((head, to) => {
      if (!to && head.t === "lot" && a.op("install")?.end && Array.isArray(head.entries) && head.entries.some((e) => e.path.startsWith(a.file(folder)))) {
        cutNext = true;
        return "cut";
      }
      return undefined;
    });
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("install", `set -e
git init -q
printf 'node_modules/\\nvendor/\\n' > .gitignore
mkdir -p ${folder}/z vendor
echo source > source
echo tracked > vendor/tracked
git add -f vendor/tracked source
echo one > ${first}
echo last > ${last}
for i in $(seq 2500); do echo "$i" > ${folder}/f$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(a.op("install").end?.tools).toBe(true);
    // Start one tool batch and cut mid-transfer so node_modules has both lot > got and held = LATER.
    a.keeper.gate(false, true, "next");
    await waitFor(() => cutNext, 5_000, "cut mid-transfer");
    await waitFor(() => existsSync(rested), 10_000, "rest after fresh install");
    await a.place.close();

    const coldBoot = () => {
      const db = new Database(join(a.options.state, "state.sqlite"));
      db.run("UPDATE meta SET kernel = 'before'");
      db.close();
    };
    const isNm = (p: string) => p.startsWith(a.file(folder) + "/");
    const reads = new Set<string>();
    const open = Tree.prototype.open;
    const openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      reads.add(path);
      return open.call(this, path);
    });
    done.push(() => openSpy.mockRestore());

    // Four short cold wakes with no command, each cut off by sleep before the comparison ends.
    for (let wake = 1; wake <= 4; wake++) {
      coldBoot();
      if (wake === 2) {
        a.write("source", "source-asleep\n");
        a.write(last, "ASLEEP\n");
      }
      reads.clear();
      await a.open({ rested });
      expect([...reads].filter(isNm)).toEqual([]);
      a.keeper = new FakeKeeper(a.record, { tools: true });
      let readyTools = false;
      [ours, theirs] = link((head) => {
        if (head.t === "ready") readyTools = !!head.tools;
        return undefined;
      });
      a.place.join(theirs);
      a.keeper.join(a.copy.beside(ours, a.record));
      await waitFor(() => readyTools, 5_000, `ready on short wake ${wake}`);
      expect(a.op("install").home).toBe(false);
      if (wake === 3) {
        // One partial comparison batch, then sleep before finishing.
        const n = a.keeper.gate(false, true, "next");
        await waitFor(() => a.keeper.gated.has(n), 5_000, "partial batch on short wake 3");
      }
      ours.close();
      await waitFor(() => existsSync(rested), 10_000, `rest after short wake ${wake}`);
      if (wake !== 3) expect([...reads].filter(isNm)).toEqual([]);
      await a.place.close();
    }

    // Long cold rest, then wake and run the first trivial command.
    coldBoot();
    reads.clear();
    await a.open({ rested });
    expect(reads.has(a.file("source"))).toBe(true);
    expect([...reads].filter(isNm)).toEqual([]);
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let readyTools = false;
    a.join((head) => {
      if (head.t === "ready") readyTools = !!head.tools;
      return undefined;
    });
    await waitFor(() => readyTools, 5_000, "ready after long rest");
    expect(a.op("install").home).toBe(false);

    // Neither command start nor command end may touch files inside node_modules.
    reads.clear();
    const cmdTouches: string[] = [];
    const origStat = Tree.prototype.stat;
    const origNames = Tree.prototype.names;
    using statSpy = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) cmdTouches.push(`stat:${path}`);
      return origStat.call(this, path);
    });
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, firstFn) {
      if (isNm(path) || path === a.file(folder)) cmdTouches.push(`names:${path}`);
      return origNames.call(this, path, firstFn);
    });
    a.begin("first", "cat source > answer");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect(a.op("first").end?.tools).toBe(true);
    expect(a.has("answer")).toBe("source-asleep\n");
    expect([...reads].filter(isNm)).toEqual([]);
    expect(cmdTouches).toEqual([]);
    statSpy.mockRestore();
    namesSpy.mockRestore();

    // Finish comparison and transfer; no pre-sleep file or asleep edit may be lost.
    for (let i = 0; i < 40 && !a.op("install").home; i++) {
      const n = a.keeper.gate(false, true, "next");
      await waitFor(() => a.keeper.gated.has(n), 5_000, "next batch");
    }
    expect(a.op("install").home).toBe(true);
    expect(a.op("first").home).toBe(true);
    expect(a.has(last)).toBe("ASLEEP\n");
    expect(a.has(first)).toBe("one\n");
    await alike(a);
  }, 30_000);

  test("a sleep gate cut before its lot is acknowledged re-defers node_modules on wake without reporting home early", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    await a.place.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let cutSleep = false;
    const [ours, theirs] = link((head, to) => {
      if (!to && head.t === "lot" && a.op("install")?.end && Array.isArray(head.entries) && head.entries.some((e) => e.path.startsWith(a.file(folder)))) {
        cutSleep = true;
        return "cut";
      }
      return undefined;
    });
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo one > ${first}
echo last > ${last}
for i in $(seq 2500); do echo "$i" > ${folder}/f$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    // Sleep gate runs state.home("install", own) before the lot is acknowledged, then link cuts.
    a.keeper.gate(true, true);
    await waitFor(() => cutSleep, 5_000, "cut on sleep-gate lot");
    await waitFor(() => existsSync(rested), 10_000, "rest after cut sleep gate");
    await a.place.close();
    const db = new Database(join(a.options.state, "state.sqlite"));
    db.run("UPDATE meta SET kernel = 'before'");
    db.close();

    const isNm = (p: string) => p.startsWith(a.file(folder) + "/");
    const reads = new Set<string>();
    const open = Tree.prototype.open;
    using openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      reads.add(path);
      return open.call(this, path);
    });
    await a.open({ rested });
    expect([...reads].filter(isNm)).toEqual([]);
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let readyTools = false;
    a.join((head) => {
      if (head.t === "ready") readyTools = !!head.tools;
      return undefined;
    });
    await waitFor(() => readyTools, 5_000, "ready after cut sleep gate");
    expect(a.op("install").home).toBe(false);
    a.begin("first", "cat source > answer");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect([...reads].filter(isNm)).toEqual([]);
    for (let i = 0; i < 40 && !a.op("install").home; i++) {
      const n = a.keeper.gate(false, true, "next");
      await waitFor(() => a.keeper.gated.has(n), 5_000, "next batch");
    }
    expect(a.op("install").home).toBe(true);
    expect(a.has(last)).toBe("last\n");
    await alike(a);
  }, 20_000);

  test("a real notice overflow defers node_modules at command end and walks drain notices along the way", async () => {
    const { a, rested, reads, next } = await sleep();
    await a.open({ rested });
    a.join();
    // Finish initial wake comparison so we test a fresh overflow while awake.
    let readCallsDuringCompare = 0;
    const origRead = Notices.prototype.read;
    const drainSpy = spyOn(Notices.prototype, "read").mockImplementation(function (this: Notices) {
      readCallsDuringCompare++;
      origRead.call(this);
    });
    await a.gate();
    drainSpy.mockRestore();
    // 2500+ files scanned must drain notices multiple times during the walk, not only at the end.
    expect(readCallsDuringCompare).toBeGreaterThan(5);

    reads.clear();
    let injected = false;
    using overflow = spyOn(Notices.prototype, "read").mockImplementation(function (this: Notices) {
      origRead.call(this);
      if (!injected && this.paths.has(a.file("source"))) {
        injected = true;
        this.lost = true;
      }
    });
    const nmListed: string[] = [];
    const origNames = Tree.prototype.names;
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, firstFn) {
      if (path === a.file(folder) || path.startsWith(a.file(folder) + "/")) nmListed.push(path);
      return origNames.call(this, path, firstFn);
    });
    a.begin("edit", `echo updated > source; echo OVERFLOW > ${last}`);
    expect(await a.end("edit")).toEqual({ ...OK, left: "size" });
    expect(injected).toBe(true);
    expect(a.op("edit").end?.tools).toBe(true);
    expect(a.has("source")).toBe("updated\n");
    expect(nmListed).toEqual([]);
    expect([...reads].filter((p) => p.startsWith(a.file(folder) + "/"))).toEqual([]);
    overflow.mockRestore();
    namesSpy.mockRestore();

    for (let i = 0; i < 30 && !a.op("edit").home; i++) await next();
    expect(a.op("edit").home).toBe(true);
    expect(a.has(last)).toBe("OVERFLOW\n");
    await alike(a);
  }, 20_000);

  test("slow git check-ignore over 1s still defers on wake, and unknown git never reads as empty", async () => {
    const { a, rested, reads, next } = await sleep();
    const origSpawn = Bun.spawn;
    let delayed = false;
    using slowGit = spyOn(Bun, "spawn").mockImplementation(((cmd: unknown, options: unknown) => {
      if (Array.isArray(cmd) && cmd.includes("check-ignore")) {
        delayed = true;
        return origSpawn.call(Bun, ["/bin/sh", "-c", 'sleep 1.2; exec "$@"', "--", ...cmd.map(String)], options as Parameters<typeof Bun.spawn>[1]);
      }
      return origSpawn.call(Bun, cmd as Parameters<typeof Bun.spawn>[0], options as Parameters<typeof Bun.spawn>[1]);
    }) as typeof Bun.spawn);
    await a.open({ rested });
    slowGit.mockRestore();
    expect(delayed).toBe(true);
    expect(reads.has(a.file(first))).toBe(false);
    a.join();

    // Break .git/index so git check-ignore fails (unknown); compare({ owner }) must not treat unknown as empty and walk node_modules.
    a.begin("break", "echo broken > .git/index; echo edited > source");
    expect(await a.end("break")).toEqual({ ...OK, left: "size" });
    expect(reads.has(a.file(last))).toBe(false);
    // Fixing .git/index lets the next command and background comparison recover cleanly.
    a.begin("fix", "rm .git/index");
    expect(await a.end("fix")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("edited\n");
    for (let i = 0; i < 30 && !a.op("fix").home; i++) await next();
    expect(a.op("fix").home).toBe(true);
    await alike(a);
  }, 25_000);
});

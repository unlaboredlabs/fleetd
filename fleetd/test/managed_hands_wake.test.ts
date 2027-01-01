import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Incoming } from "../src/managed/hands/in.ts";
import * as libc from "../src/managed/hands/libc.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { hashOf, outgoing } from "../src/managed/hands/out.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import type { Entry, Lot } from "../src/shared/managed/files.ts";
import { concat } from "../src/shared/bytes.ts";
import type { Framed } from "../src/shared/managed/wire.ts";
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
      if (head.t === "ready" || head.t === "gated") pending = !!head.tools;
      return undefined;
    });
    await waitFor(() => pending, 5_000, "pending comparison on wake");
    await next();
    expect(reads.has(a.file(last))).toBe(false);
    return { ...wake, pending: () => pending };
  }

  test("finishing the last package batch catches a write through a temporary hard link in an unwatched folder", async () => {
    const { a, next, pending } = await duringWalk();
    const source = a.file("source");
    const link = a.file(folder + "/z/temporary");
    chmodSync(source, 0o644);
    linkSync(source, link);
    writeFileSync(link, "edited\n");
    rmSync(link);
    // Finish the walk before another command or gate has checked the source.
    while (pending()) await next();
    await a.gate();
    expect(a.has("source")).toBe("edited\n");
  }, 20_000);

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

  test.each([folder + "/z", "packages/a"])("a new checkout in %s brings its files forward", async (dir) => {
    const { a, next } = await duringWalk();
    const add = dir === "packages/a" ? "" : `git -C ${dir} add last`;
    a.begin("change", `set -e; git init -q ${dir}; echo EDITED > ${last}; ${add}`);
    if (dir === "packages/a") {
      expect(await a.end("change")).toEqual(OK);
      expect(a.has(last)).toBe("EDITED\n");
    } else {
      expect(await a.end("change")).toEqual({ ...OK, left: "size" });
      expect(a.op("change").end?.tools).toBe(true);
      for (let i = 0; i < 20 && !a.op("change").home; i++) await next();
      expect(a.op("change").home).toBe(true);
      expect(a.has(last)).toBe("EDITED\n");
    }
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

  async function cutSleepGate(count: number, batches: number) {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    await a.place.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let cutSleep = false;
    let sleeping = false;
    const [ours, theirs] = link((head, to) => {
      if (sleeping && !to && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.path.startsWith(a.file(folder)))) {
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
for i in $(seq ${count}); do echo "$i" > ${folder}/f$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    for (let i = 0; i < batches; i++) {
      const n = a.keeper.gate(false, true, "next");
      await waitFor(() => a.keeper.gated.has(n), 5_000, "next batch");
    }
    // Sleep gate runs state.home("install", own) before the lot is acknowledged, then link cuts.
    sleeping = true;
    a.keeper.gate(true, true);
    await waitFor(() => cutSleep, 5_000, "cut on sleep-gate lot");
    await waitFor(() => existsSync(rested), 10_000, "rest after cut sleep gate");
    await a.place.close();
    const db = new Database(join(a.options.state, "state.sqlite"));
    db.run("UPDATE meta SET kernel = 'before'");
    db.close();
    return { a, rested };
  }

  test("a sleep gate cut before its lot is acknowledged re-defers node_modules on wake without reporting home early", async () => {
    const { a, rested } = await cutSleepGate(2500, 0);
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

  test.each(["watch limit and a healed folder", "notice overflow"])("a full walk on wake after %s hands back the last cut batch", async (why) => {
    // Two batches leave about 100 entries, small enough to release in the wake scan itself.
    const { a, rested } = await cutSleepGate(2150, 2);
    expect(a.record.owner()).toBe("computer");
    expect(a.has(last)).toBeUndefined();
    a.write(last, "changed asleep\n");

    // The first full walk watches the work root after re-holding the cut batch.
    const watch = Notices.prototype.watch;
    using add = spyOn(libc, "watch");
    let retry = false;
    using watchSpy = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, path, dir) {
      if (path === a.work) {
        watchSpy.mockRestore();
        if (why === "notice overflow") this.lost = true;
        else {
          add.mockReturnValueOnce(undefined);
          retry = true;
        }
      }
      return watch.call(this, path, dir);
    });
    const heal = Tree.prototype.healSuspects;
    using healSpy = spyOn(Tree.prototype, "healSuspects").mockImplementation(function (this: Tree, healed) {
      heal.call(this, healed);
      if (retry && healed) {
        retry = false;
        healed(a.file("packages"));
      }
    });
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    await waitFor(() => a.has(last) === "changed asleep\n", 5_000, "last batch without another gate");
    expect(a.op("install").home).toBe(true);
    expect(a.record.owner()).toBe("box");
    expect(a.ran()).toEqual(["install"]);
  }, 20_000);

  test("walks drain notices along the way, and an awake notice overflow compares node_modules in the foreground", async () => {
    const { a, rested } = await sleep();
    await a.open({ rested });
    a.join();
    // Finish initial wake comparison while counting notice drains during the walk.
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

    const overflow = `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"); fs.writeFileSync("o1","a"); fs.writeFileSync("o2","b"); for(let i=0;i<20000;i++) fs.utimesSync(i&1?"o1":"o2",i,i);'`;

    // 1. New subdir + hard link to tracked `source` created during a real kernel IN_Q_OVERFLOW.
    a.begin("ov1", `set -e; mkdir -p ${folder}/newpkg && ln source ${folder}/newpkg/link && ${overflow}`);
    await a.end("ov1");
    a.begin("w1", `echo UPDATED_NEWPKG > ${folder}/newpkg/link`);
    await a.end("w1");
    await a.gate();
    expect(a.has("source")).toBe("UPDATED_NEWPKG\n");
    expect(a.has(folder + "/newpkg/link")).toBe("UPDATED_NEWPKG\n");

    // 2. Hard link in an existing watched subdir `z` created during a real kernel IN_Q_OVERFLOW.
    a.begin("ov2", `set -e; ln source ${folder}/z/link && ${overflow}`);
    await a.end("ov2");
    a.begin("w2", `echo UPDATED_EXISTING > ${folder}/z/link`);
    await a.end("w2");
    await a.gate();
    expect(a.has("source")).toBe("UPDATED_EXISTING\n");
    expect(a.has(folder + "/z/link")).toBe("UPDATED_EXISTING\n");

    // 3a. Nested .git checkout created during an overflowing command is brought forward at command end.
    a.begin("ov3a", `set -e; git init -q ${folder}/z && echo important > ${folder}/z/tracked && ${overflow}`);
    expect(await a.end("ov3a")).toEqual(OK);
    expect(a.has(folder + "/z/tracked")).toBe("important\n");

    // 3b. New subdir created during an overflowing command is watched for a nested .git made in the next command.
    a.begin("ov3b", `set -e; mkdir -p ${folder}/newpkg2 && ${overflow}`);
    await a.end("ov3b");
    a.begin("git2", `set -e; git init -q ${folder}/newpkg2 && echo important2 > ${folder}/newpkg2/tracked`);
    expect(await a.end("git2")).toEqual(OK);
    expect(a.has(folder + "/newpkg2/tracked")).toBe("important2\n");
    await alike(a);
  }, 30_000);

  test("an awake notice overflow while a folder is lazily deferred walks and watches new subdirectories in the foreground", async () => {
    const { a, rested } = await sleep();
    await a.open({ rested });
    a.join();
    // Overflow notices BEFORE next() has watched any subfolder inside node_modules.
    const overflow = `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"); fs.writeFileSync("o1","a"); fs.writeFileSync("o2","b"); for(let i=0;i<20000;i++) fs.utimesSync(i&1?"o1":"o2",i,i);'`;
    a.begin("ov", `set -e; mkdir -p ${folder}/newpkg_waking && ${overflow}`);
    await a.end("ov");
    // The foreground overflow recovery must have watched the newly created subfolder.
    a.begin("git", `set -e; git init -q ${folder}/newpkg_waking && echo important > ${folder}/newpkg_waking/tracked`);
    expect(await a.end("git")).toEqual(OK);
    expect(a.has(folder + "/newpkg_waking/tracked")).toBe("important\n");
    await alike(a);
  }, 30_000);

  test.each([false, true])("a refused edit in a tool folder survives a cut, cold wake (helper killed: %p), and reaches the keeper without gate", async (killHelper) => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    a.options.rested = rested;
    await a.place.close();
    let helper = killHelper ? await a.helper() : undefined;
    if (!killHelper) await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo last > ${last}
for i in $(seq 2500); do echo "$i" > ${folder}/f$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();

    // Edit z/last plus enough files in node_modules so the changes stay in LATER.
    a.begin("mod", `set -e
echo LOCAL_VERSION > ${last}
for i in $(seq 500); do echo "m$i" > ${folder}/f$i; done`);
    expect(await a.end("mod")).toEqual({ ...OK, left: "size" });

    // Rejoin with a filter that cuts the outgoing refusal lot after seal() ran (before got).
    let cutRefusal = false;
    let [ours, theirs] = link((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file(last))) {
        cutRefusal = true;
        return "cut";
      }
      return undefined;
    });
    (a.apart ?? a.place).join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.edit({ [a.file(last)]: "STALE_REFUSED_EDIT" });
    await waitFor(() => cutRefusal, 5_000, "cut on outgoing refusal lot");

    if (killHelper) {
      // Kill the helper right after seal() sent the lot header (no clean close), then restart and let it rest.
      helper!.kill("SIGKILL");
      await helper!.exited;
      helper = await a.helper();
      let cutAgain = false;
      [ours, theirs] = link((head, to) => {
        if (!to && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file(last))) {
          cutAgain = true;
          return "cut";
        }
        return undefined;
      });
      a.apart!.join(theirs);
      a.keeper.join(a.copy.beside(ours, a.record));
      await waitFor(() => cutAgain, 5_000, "restarted helper retries refusal lot");
      await waitFor(() => existsSync(rested), 10_000, "rest after helper restart");
      helper.kill("SIGKILL");
      await helper.exited;
      a.apart = undefined;
    } else {
      await waitFor(() => existsSync(rested), 10_000, "rest after cut refusal lot");
      await a.place.close();
    }

    // Cold boot: the refused path's promise must survive without being re-held into LATER.
    const db = new Database(join(a.options.state, "state.sqlite"));
    db.run("UPDATE meta SET kernel = 'before'");
    db.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    // Immediately on reconnect (before any command or gate()), our version of the refused path reaches the keeper.
    await waitFor(() => a.has(last) === "LOCAL_VERSION\n", 5_000, "refused path sent on reconnect");
    await waitFor(() => {
      const check = new Database(join(a.options.state, "state.sqlite"), { readonly: true });
      try {
        return check.query("SELECT path FROM owed").all().length === 0;
      } finally {
        check.close();
      }
    }, 5_000, "owed cleared after acknowledgement");
    a.begin("after", "echo hi > source");
    expect(await a.end("after")).toEqual({ ...OK, left: "size" });
    expect(a.has(last)).toBe("LOCAL_VERSION\n");
    await alike(a);
  }, 30_000);

  test("prioritize releases pre-wake held parent directories with post-wake children", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    await a.place.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    const [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo iamfile > ${folder}/z/x`);
    expect(await a.end("install")).toEqual(OK);
    await a.gate();
    expect(a.has(folder + "/z/x")).toBe("iamfile\n");

    // Replace file z/x with directory z/x/sub/deep (1500 empty files: >1 MiB by entry count, zero-byte so cold scan keeps pre-wake lot).
    a.begin("replace", `set -e
rm ${folder}/z/x
mkdir -p ${folder}/z/x/sub/deep
echo old > ${folder}/z/x/old
for i in $(seq 1500); do : > ${folder}/z/x/sub/deep/p$i; done`);
    expect(await a.end("replace")).toEqual({ ...OK, left: "size" });
    expect(a.has(folder + "/z/x")).toBe("iamfile\n");

    // Rest and cold wake.
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "rest before cold wake");
    await a.place.close();
    const db = new Database(join(a.options.state, "state.sqlite"));
    db.run("UPDATE meta SET kernel = 'before'");
    db.close();

    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let pending = false;
    let gatedTools = false;
    a.join((head) => {
      if (head.t === "ready") pending = !!head.tools;
      if (head.t === "gated") gatedTools = !!head.tools;
      return undefined;
    });
    await waitFor(() => pending, 5_000, "pending comparison on wake");
    // Advance one comparison batch so lazy watches reach z/x/sub while node_modules stays deferred in #waking.
    const n1 = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n1), 5_000, "first wake compare batch");
    expect(gatedTools).toBe(true);
    expect(a.has(folder + "/z/x")).toBe("iamfile\n");
    // Create a post-wake file inside the now-watched pre-wake LATER directory tree z/x/sub.
    a.begin("post", `echo fresh > ${folder}/z/x/sub/fresh`);
    expect(await a.end("post")).toEqual({ ...OK, left: "size" });
    // Before gate(), z/x must already be replaced with a dir on the keeper alongside z/x/sub/fresh.
    expect(a.has(folder + "/z/x")).toBeUndefined();
    expect(a.has(folder + "/z/x/sub/fresh")).toBe("fresh\n");
    expect(a.copy.tree().find(([p]) => p === `${folder}/z/x`)?.[1]).toBe("dir");
    expect(a.copy.tree().find(([p]) => p === `${folder}/z/x/sub`)?.[1]).toBe("dir");
    await alike(a);
    expect(a.has(folder + "/z/x/old")).toBe("old\n");
  }, 30_000);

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

  test("an acknowledged refusal in owed is cleared even when a pipelined lot advances own, so a later dir->file->dir restart never corrupts the keeper tree", async () => {
    const a = await setup();
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });

    let maxGot = Number.MAX_SAFE_INTEGER;
    const heldGots: { no: number; send: () => void }[] = [];
    const flushGots = () => {
      for (let i = 0; i < heldGots.length; ) {
        if (heldGots[i]!.no <= maxGot) heldGots.splice(i, 1)[0]!.send();
        else i++;
      }
    };
    let [ours, theirs] = link();
    let zxfSends = 0;
    const attach = () => {
      [ours, theirs] = link();
      const rawSend = ours.send.bind(ours);
      ours.send = (message) => {
        const len = new DataView(message.buffer, message.byteOffset).getUint32(0);
        const head = JSON.parse(new TextDecoder().decode(message.subarray(8, 8 + len))) as { t: string; no?: number };
        if (head.t === "got" && head.no !== undefined && head.no > maxGot) {
          const copy = message.slice();
          heldGots.push({ no: head.no, send: () => rawSend(copy) });
          return;
        }
        return rawSend(message);
      };
      const rawTheirs = theirs.send.bind(theirs);
      theirs.send = (message) => {
        const len = new DataView(message.buffer, message.byteOffset).getUint32(0);
        const head = JSON.parse(new TextDecoder().decode(message.subarray(8, 8 + len))) as { t: string; entries?: { path: string }[] };
        if (head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file(folder + "/z/x/f"))) zxfSends++;
        return rawTheirs(message);
      };
      a.place.join(theirs);
      a.keeper.join(a.copy.beside(ours, a.record));
    };
    attach();

    // 1. Seed z/x/f (v1) and a large ignored node_modules.
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z/x
echo source > source
echo v1 > ${folder}/z/x/f
truncate -s 1100000 ${folder}/big.bin`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(a.has(folder + "/z/x/f")).toBe("v1\n");

    // 2. Put z/x/f (v2) in LATER, then refuse a keeper edit to z/x/f while holding back its `got` ack (two lots in flight).
    a.begin("change", `echo v2 > ${folder}/z/x/f; truncate -s 1100000 ${folder}/big2.bin`);
    expect(await a.end("change")).toEqual({ ...OK, left: "size" });
    zxfSends = 0;
    const beforeRefusalOwn = a.record.own;
    maxGot = beforeRefusalOwn;
    const beforeUs = a.record.us;
    a.edit({ [a.file(folder + "/z/x/f")]: "stale\n" });
    await waitFor(() => a.record.us > beforeUs, 5_000, "refusal answered");
    expect(a.record.refused.get(a.record.us)).toEqual([a.file(folder + "/z/x/f")]);
    await waitFor(() => a.has(folder + "/z/x/f") === "v2\n", 5_000, "refusal lot reached keeper");
    const refusalLot = a.record.own;
    expect(refusalLot).toBeGreaterThan(beforeRefusalOwn);
    expect(zxfSends).toBe(1);

    // 3. Before got(refusalLot) arrives, send a second unrelated lot so two lots are under way at once:
    // z/x/f must not be sent again, and got(refusalLot) must still clear owed even while own > refusalLot.
    a.begin("other", "echo s1 > source");
    await a.end("other");
    await waitFor(() => a.has("source") === "s1\n", 5_000, "second pipelined lot reached keeper");
    expect(a.record.own).toBeGreaterThan(refusalLot);
    expect(zxfSends).toBe(1);

    maxGot = refusalLot;
    flushGots();
    const dbPath = join(a.options.state, "state.sqlite");
    await waitFor(() => {
      const db = new Database(dbPath, { readonly: true });
      try {
        const got = db.query<{ got: number }, []>("SELECT got FROM meta").get()!.got;
        const owed = db.query<{ path: string }, []>("SELECT path FROM owed").all();
        return got >= refusalLot && owed.length === 0;
      } finally {
        db.close();
      }
    }, 5_000, "refusalLot acked and owed cleared while own > refusalLot");

    // 4. Now replace dir z/x with file z/x (in LATER) and drain file z/x to the keeper without letting got catch up.
    a.begin("tofile", `set -e; rm -rf ${folder}/z/x; echo iamfile > ${folder}/z/x`);
    await a.end("tofile");
    a.keeper.gate(false, true, "next");
    await waitFor(() => a.has(folder + "/z/x") === "iamfile\n", 5_000, "file z/x delivered to keeper");
    const fileLot = a.record.own;

    // 5. Before got(fileLot) catches up to own, replace file z/x back with dir z/x + z/x/f (in LATER) and edit source (own > fileLot).
    a.begin("backtodir", `set -e; rm ${folder}/z/x; mkdir -p ${folder}/z/x; echo v3 > ${folder}/z/x/f; truncate -s 1100000 ${folder}/big3.bin; echo s2 > source`);
    expect(await a.end("backtodir")).toEqual({ ...OK, left: "size" });

    // 6. Restart Place while keeper still only acknowledged up to fileLot (hello.own = fileLot < meta.own).
    ours.close();
    await a.place.close();
    a.record.own = fileLot;
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    maxGot = Number.MAX_SAFE_INTEGER;
    heldGots.length = 0;
    attach();
    await waitFor(() => a.record.own > fileLot, 5_000, "post-restart lot reached keeper");
    expect(a.has("source")).toBe("s2\n");

    // Keeper must never have both file z/x and child file z/x/f at once, and owed must be empty.
    expect(a.has(folder + "/z/x")).toBe("iamfile\n");
    expect(a.has(folder + "/z/x/f")).toBeUndefined();
    const db = new Database(dbPath, { readonly: true });
    const owed = db.query<{ path: string }, []>("SELECT path FROM owed").all();
    db.close();
    expect(owed).toEqual([]);

    await a.gate();
    expect(a.has(folder + "/z/x")).toBeUndefined();
    expect(a.has(folder + "/z/x/f")).toBe("v3\n");
    await alike(a);
  }, 25_000);

  test("opening an existing database whose owed table lacks lot migrates it cleanly and preserves unsealed rows", async () => {
    const a = await setup();
    await a.place.close();
    const dbPath = join(a.options.state, "state.sqlite");
    // Simulate a rested computer created before owed had a `lot` column, with an unsealed refusal row.
    {
      const db = new Database(dbPath);
      db.run("DROP TABLE owed");
      db.run("CREATE TABLE owed(path TEXT PRIMARY KEY) STRICT, WITHOUT ROWID");
      db.run("INSERT INTO owed(path) VALUES (?)", [a.file("source")]);
      db.close();
    }
    const state = new State(dbPath, a.options.disk, a.options.base ?? 0, a.options.files.map(({ path }) => path).join("\0"));
    try {
      const cols = state.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('owed')").all().map((r) => r.name);
      expect(cols).toEqual(["path", "lot"]);
      const rows = state.db.query<{ path: string; lot: number }, []>("SELECT path, lot FROM owed").all();
      expect(rows).toEqual([{ path: a.file("source"), lot: 0 }]);
    } finally {
      state.close(false);
    }
  });

  test("cold wake after a multi-piece refusal lot is cut before the refused file is hashed still delivers it without gate", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    await a.place.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    const stay = `${folder}/z/stay`;
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo v1 > ${folder}/a_big1.bin
echo v1 > ${folder}/a_big2.bin
echo v1 > ${last}
echo v1 > ${stay}`);
    expect(await a.end("install")).toEqual(OK);
    await a.gate();

    // Put two 5 MiB files (> 8 MiB together, forcing a 2-piece lot while each stays <= LIMITS.dataBytes),
    // z/last (refused below), and z/stay (unrefused, stays LATER) into LATER.
    a.begin("mod", `set -e
truncate -s 5M ${folder}/a_big1.bin
truncate -s 5M ${folder}/a_big2.bin
truncate -s 2M ${stay}
echo LOCAL_V1 > ${last}`);
    expect(await a.end("mod")).toEqual({ ...OK, left: "size" });

    // Cut the refusal lot on piece 0 (a_big1.bin) before outgoing ever reads or hashes z/last.
    let cutPiece0 = false;
    const [ours, theirs] = link((head, to) => {
      if (!to && head.t === "lot" && head.piece === 0 && !head.last && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file(folder + "/a_big1.bin"))) {
        cutPiece0 = true;
        return "cut";
      }
      return undefined;
    });
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.edit({ [a.file(folder + "/a_big1.bin")]: "STALE_1", [a.file(folder + "/a_big2.bin")]: "STALE_2", [a.file(last)]: "STALE_REFUSED" });
    await waitFor(() => cutPiece0, 5_000, "cut on piece 0 before z/last hashed");
    await a.place.close();

    // Confirm z/last is still unhashed with a sealed owed lot, then simulate a cold wake.
    const dbPath = join(a.options.state, "state.sqlite");
    {
      const db = new Database(dbPath);
      const row = db.query<{ hash: string | null }, [string, string]>("SELECT hash FROM file WHERE dir = ? AND name = ?").get(a.file(folder + "/z"), "last")!;
      const owed = db.query<{ lot: number }, [string]>("SELECT lot FROM owed WHERE path = ?").get(a.file(last))!;
      expect(row.hash).toBeNull();
      expect(owed.lot).toBeGreaterThan(0);
      db.run("UPDATE meta SET kernel = 'before'");
      db.close();
    }
    writeFileSync(rested, "");

    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    await waitFor(() => a.has(last) === "LOCAL_V1\n", 5_000, "unhashed refused file delivered after cold wake");
    await waitFor(() => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.query("SELECT path FROM owed").all().length === 0;
      } finally {
        db.close();
      }
    }, 5_000, "owed cleared after cold wake");
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 25_000);

  async function pauseRefusalPiece0() {
    const a = await setup();
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    const stay = `${folder}/z/stay`;
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo v1 > ${folder}/a_big1.bin
echo v1 > ${folder}/a_big2.bin
echo v1 > ${last}
echo v1 > ${stay}`);
    expect(await a.end("install")).toEqual(OK);
    await a.gate();

    a.begin("mod", `set -e
truncate -s 5M ${folder}/a_big1.bin
truncate -s 5M ${folder}/a_big2.bin
truncate -s 2M ${stay}
echo LOCAL_V1 > ${last}`);
    expect(await a.end("mod")).toEqual({ ...OK, left: "size" });

    // Pause outgoing piece 0 (after seal() stamped owed.lot, before piece 1 reads z/last or got arrives).
    const [ours, theirs] = link();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let caught = false;
    const rawTheirs = theirs.send.bind(theirs);
    theirs.send = (message) => {
      const len = new DataView(message.buffer, message.byteOffset).getUint32(0);
      const head = JSON.parse(new TextDecoder().decode(message.subarray(8, 8 + len))) as { t: string; piece?: number; last?: boolean; entries?: { path: string }[] };
      if (!caught && head.t === "lot" && head.piece === 0 && !head.last && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file(folder + "/a_big1.bin"))) {
        caught = true;
        paused.resolve();
        return resume.promise.then(() => rawTheirs(message));
      }
      return rawTheirs(message);
    };
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    const beforeUs = a.record.us;
    a.edit({ [a.file(folder + "/a_big1.bin")]: "STALE_1", [a.file(folder + "/a_big2.bin")]: "STALE_2", [a.file(last)]: "STALE_REFUSED" });
    await waitFor(() => a.record.us > beforeUs, 5_000, "refusal answer reached keeper");
    await paused.promise;
    const dbPath = join(a.options.state, "state.sqlite");
    const runWhilePaused = async (op: string, script: string) => {
      a.begin(op, script);
      await waitFor(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          return !!db.query<{ end: string | null }, [string]>("SELECT end FROM op WHERE op = ?").get(op)?.end;
        } finally {
          db.close();
        }
      }, 5_000, `${op} finished look while refusal lot paused`);
    };
    const owedEmpty = () => waitFor(() => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.query("SELECT path FROM owed").all().length === 0;
      } finally {
        db.close();
      }
    }, 5_000, "owed cleared");
    return { a, ours, stay, dbPath, resume: () => resume.resolve(), runWhilePaused, owedEmpty };
  }

  async function pauseRefusalGot() {
    const a = await setup();
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    const stay = `${folder}/z/stay`;
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo v1 > ${last}
echo v1 > ${stay}`);
    expect(await a.end("install")).toEqual(OK);
    await a.gate();

    // Defer both z/last and a >1 MiB z/stay into LATER.
    a.begin("mod", `set -e
truncate -s 2M ${stay}
echo LOCAL_V1 > ${last}`);
    expect(await a.end("mod")).toEqual({ ...OK, left: "size" });

    // Hold every got from keeper to place past baseOwn so the window between seal() and got() stays open.
    const baseOwn = a.record.own;
    const heldGots: { no: number; send: () => Promise<void> | void }[] = [];
    let holdGots = true;
    const [ours, theirs] = link();
    const rawOurs = ours.send.bind(ours);
    ours.send = (message) => {
      const len = new DataView(message.buffer, message.byteOffset).getUint32(0);
      const head = JSON.parse(new TextDecoder().decode(message.subarray(8, 8 + len))) as { t: string; no?: number };
      if (holdGots && head.t === "got" && (head.no ?? 0) > baseOwn) {
        heldGots.push({ no: head.no!, send: () => rawOurs(message) });
        return Promise.resolve();
      }
      return rawOurs(message);
    };
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.edit({ [a.file(last)]: "STALE_REFUSED" });
    await waitFor(() => heldGots.length >= 1 && a.has(last) === "LOCAL_V1\n", 5_000, "refusal lot delivered and got held");
    const refusalLot = heldGots[0]!.no;
    const dbPath = join(a.options.state, "state.sqlite");
    const readMeta = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return {
          got: db.query<{ got: number }, []>("SELECT got FROM meta").get()!.got,
          owed: db.query<{ path: string; lot: number }, []>("SELECT path, lot FROM owed ORDER BY path").all(),
        };
      } finally {
        db.close();
      }
    };
    expect(readMeta().owed).toEqual([{ path: a.file(last), lot: refusalLot }]);
    const releaseFirstGot = async () => {
      const first = heldGots.shift()!;
      await first.send();
      await waitFor(() => readMeta().got >= first.no, 5_000, `got(${first.no}) processed`);
    };
    const releaseAllGots = async () => {
      holdGots = false;
      while (heldGots.length) await heldGots.shift()!.send();
    };
    const owedEmpty = () => waitFor(() => readMeta().owed.length === 0, 5_000, "owed cleared");
    return { a, stay, refusalLot, readMeta, releaseFirstGot, releaseAllGots, owedEmpty };
  }

  test("command editing a refused tool file between seal and got without restart delivers the edit and clears owed", async () => {
    const { a, stay, refusalLot, readMeta, releaseFirstGot, releaseAllGots, owedEmpty } = await pauseRefusalGot();
    a.begin("edit", `echo LOCAL_V2 > ${last}`);
    expect(await a.end("edit")).toEqual({ ...OK, left: "size" });
    // Acknowledging the earlier refusal lot must not delete owed while the edited state is still unacknowledged.
    await releaseFirstGot();
    const afterFirst = readMeta().owed;
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]!.path).toBe(a.file(last));
    expect(afterFirst[0]!.lot === 0 || afterFirst[0]!.lot > refusalLot).toBe(true);
    await releaseAllGots();
    await waitFor(() => a.has(last) === "LOCAL_V2\n", 5_000, "edited refused file reached keeper without gate");
    await owedEmpty();
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 25_000);

  test("command editing a refused tool file between seal and got with a warm restart delivers the edit and clears owed", async () => {
    const { a, ours, stay, dbPath, resume, runWhilePaused, owedEmpty } = await pauseRefusalPiece0();
    await runWhilePaused("edit", `echo LOCAL_V2 > ${last}`);
    {
      const db = new Database(dbPath, { readonly: true });
      try {
        expect(db.query<{ lot: number }, [string]>("SELECT lot FROM owed WHERE path = ?").get(a.file(last))?.lot).toBe(0);
      } finally {
        db.close();
      }
    }
    ours.close();
    resume();
    await a.place.close();

    // Warm restart (same kernel) before any got for the refusal lot arrived.
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    await waitFor(() => a.has(last) === "LOCAL_V2\n", 5_000, "edited refused file reached keeper after warm restart");
    await owedEmpty();
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 25_000);

  test("command removing a refused tool file between seal and got removes it on the keeper without gate", async () => {
    const { a, stay, refusalLot, readMeta, releaseFirstGot, releaseAllGots, owedEmpty } = await pauseRefusalGot();
    a.begin("rmfile", `rm ${last}`);
    expect(await a.end("rmfile")).toEqual({ ...OK, left: "size" });
    await releaseFirstGot();
    const afterFirst = readMeta().owed;
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]!.path).toBe(a.file(last));
    expect(afterFirst[0]!.lot === 0 || afterFirst[0]!.lot > refusalLot).toBe(true);
    await releaseAllGots();
    await waitFor(() => a.has(last) === undefined, 5_000, "refused file removal reached keeper without gate");
    await owedEmpty();
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 25_000);

  test("command replacing a refused tool file with a folder between seal and got updates the keeper without gate", async () => {
    const { a, stay, refusalLot, readMeta, releaseFirstGot, releaseAllGots, owedEmpty } = await pauseRefusalGot();
    a.begin("todir", `set -e; rm ${last}; mkdir ${last}; echo child > ${last}/child`);
    expect(await a.end("todir")).toEqual({ ...OK, left: "size" });
    await releaseFirstGot();
    const afterFirst = readMeta().owed;
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]!.path).toBe(a.file(last));
    expect(afterFirst[0]!.lot === 0 || afterFirst[0]!.lot > refusalLot).toBe(true);
    await releaseAllGots();
    await waitFor(() => a.has(last) === undefined && a.has(last + "/child") === "child\n", 5_000, "refused file replaced by folder reached keeper without gate");
    expect(a.copy.tree().find(([p]) => p === last)?.[1]).toBe("dir");
    await owedEmpty();
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 25_000);

  test("randomized mix of edit, remove, replace, refusal, seal, cut, restart and got converges with empty owed", async () => {
    const a = await setup();
    await a.place.close();
    const work = a.work;
    const stateDir = a.options.state;
    const dbPath = join(stateDir, "state.sqlite");
    const binDir = join(stateDir, "bin");
    const asideDir = join(stateDir, "in");
    const root = { path: work, dir: work };
    const rootId = (() => {
      const st = statSync(work);
      return `${st.dev}:${st.ino}`;
    })();
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    // Seed a git repo with an ignored tool folder (>1 MiB so cold wake exercises deferral too).
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: work }).exitCode).toBe(0);
    writeFileSync(join(work, ".gitignore"), "node_modules/\n");
    mkdirSync(join(work, folder, "z"), { recursive: true });
    writeFileSync(join(work, "source"), "init-source\n");
    writeFileSync(join(work, folder, "pad.bin"), Buffer.alloc(1_100_000));
    writeFileSync(join(work, folder, "a_big.bin"), "init-big\n");
    writeFileSync(join(work, folder, "z/a"), "init-a\n");
    writeFileSync(join(work, folder, "z/b"), "init-b\n");

    type KeeperNode = { kind: "dir" } | { kind: "file"; data: Uint8Array };
    const keeperTree = new Map<string, KeeperNode>();
    const keeperApply = (entry: Entry, data: Uint8Array) => {
      const rel = entry.path.slice(work.length + 1);
      if (entry.kind === "same") return;
      if (entry.part?.[0]) {
        const cur = keeperTree.get(rel);
        if (cur?.kind === "file") cur.data = concat(cur.data, data);
        return;
      }
      if (entry.kind !== "dir" || keeperTree.get(rel)?.kind !== "dir") {
        const prefix = rel + "/";
        for (const k of [...keeperTree.keys()]) if (k === rel || k.startsWith(prefix)) keeperTree.delete(k);
      }
      if (entry.kind === "gone") return;
      for (let i = rel.indexOf("/"); i >= 0; i = rel.indexOf("/", i + 1)) {
        const dir = rel.slice(0, i);
        if (keeperTree.get(dir)?.kind !== "dir") keeperTree.set(dir, { kind: "dir" });
      }
      keeperTree.set(rel, entry.kind === "dir" ? { kind: "dir" } : { kind: "file", data: data.slice() });
    };
    const diskTree = (): [string, string][] => {
      const out: [string, string][] = [];
      const walk = (rel: string) => {
        for (const e of readdirSync(join(work, rel), { withFileTypes: true })) {
          const p = rel ? `${rel}/${e.name}` : e.name;
          if (p === ".git" || p.startsWith(".git/")) continue;
          if (e.isDirectory()) {
            out.push([p, "dir"]);
            walk(p);
          } else {
            out.push([p, Bun.hash(readFileSync(join(work, p))).toString()]);
          }
        }
      };
      walk("");
      return out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    };
    const keeperSnapshot = (): [string, string][] =>
      [...keeperTree.entries()]
        .filter(([p]) => p !== ".git" && !p.startsWith(".git/"))
        .map(([p, v]): [string, string] => [p, v.kind === "dir" ? "dir" : Bun.hash(v.data).toString()])
        .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));

    let state!: State;
    let tr!: Tree;
    let notices!: Notices;
    let files!: Files;
    let incoming!: Incoming;
    const openPlace = async (cold: boolean, first = false) => {
      if (cold) {
        const db = new Database(dbPath);
        db.run("UPDATE meta SET kernel = 'before'");
        db.close();
      }
      state = new State(dbPath, "d1", 1, rootId);
      tr = new Tree([root], binDir);
      notices = new Notices();
      files = new Files(state, tr, notices, (p) => hashOf(tr, p), () => []);
      files.tools = root;
      incoming = new Incoming(files, tr, asideDir, undefined);
      if (first) {
        await files.first();
      } else {
        notices.lost = true;
        await files.look(true, cold ? { work: root } : undefined);
      }
    };
    const closePlace = async (rest: boolean) => {
      incoming.close();
      await tr.close();
      notices.close();
      state.close(rest);
    };

    // Seed initial disk into keeperTree as baseline (lot 1 already on disk).
    rmSync(dbPath, { force: true });
    rmSync(dbPath + "-wal", { force: true });
    rmSync(dbPath + "-shm", { force: true });
    await openPlace(false, true);
    for (const [p, kind] of diskTree()) {
      keeperTree.set(p, kind === "dir" ? { kind: "dir" } : { kind: "file", data: readFileSync(join(work, p)) });
    }

    let seed = 0x20261231;
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };

    let connected = true;
    let keeperOwn = 0;
    let keeperUs = 1;
    let askedOwn = 0;
    let activeLot: { no: number; pieces: Generator<Framed<Lot>, void>; collected: Framed<Lot>[] } | undefined;
    const inFlightLots: { no: number; after: number; pieces: Framed<Lot>[] }[] = [];
    const inFlightGots: number[] = [];
    const refusedTokens = new Set<string>();
    const trace: string[] = [];

    const cut = () => {
      activeLot?.pieces.return();
      activeLot = undefined;
      inFlightLots.length = 0;
      inFlightGots.length = 0;
      connected = false;
    };
    const reconnect = () => {
      state.got(keeperOwn);
      askedOwn = Math.min(keeperOwn, state.meta.own);
      connected = true;
    };
    const assertInvariant = (step: number) => {
      const owedRows = state.db.query<{ path: string; lot: number }, []>("SELECT path, lot FROM owed").all();
      for (const { path, lot } of owedRows) {
        if (lot > 0) {
          const row = files.get(path);
          if (row?.held === 8) throw new Error(`step ${step}: sealed owed path ${path} (lot ${lot}) is held as LATER\ntrace:\n${trace.join("\n")}`);
        }
      }
    };

    const targets = [`${folder}/z/a`, `${folder}/z/b`, `${folder}/z`, `${folder}/a_big.bin`, "source"];
    const ensureParentDir = (rel: string) => {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) {
        const p = join(work, ...parts.slice(0, i));
        const st = lstatSync(p, { throwIfNoEntry: false });
        if (st && !st.isDirectory()) rmSync(p, { force: true });
        if (!st || !st.isDirectory()) mkdirSync(p, { recursive: true });
      }
    };

    try {
      for (let step = 1; step <= 180; step++) {
        const pick = rand(12);
        if (pick <= 2) {
          // Local edit (file or 9 MiB a_big.bin to trigger multi-piece lots).
          const picked = targets[rand(targets.length)]!;
          const rel = picked === `${folder}/z` ? `${folder}/z/a` : picked;
          ensureParentDir(rel);
          const full = join(work, rel);
          if (lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) rmSync(full, { recursive: true, force: true });
          if (rel === `${folder}/a_big.bin`) {
            const buf = Buffer.alloc(9 << 20);
            buf.write(`LOCAL_${step}\n`);
            writeFileSync(full, buf);
          } else {
            writeFileSync(full, `LOCAL_${step}\n`);
          }
          trace.push(`${step}: edit ${rel}`);
          await files.look(true);
        } else if (pick === 3) {
          // Local remove (file or folder z).
          const rel = targets[rand(3)]!;
          rmSync(join(work, rel), { recursive: true, force: true });
          trace.push(`${step}: rm ${rel}`);
          await files.look(true);
        } else if (pick === 4) {
          // Replace file with folder + child, or folder with file.
          const rel = `${folder}/z/a`;
          const full = join(work, rel);
          if (lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) {
            rmSync(full, { recursive: true, force: true });
            writeFileSync(full, `LOCAL_FILE_${step}\n`);
            trace.push(`${step}: dir->file ${rel}`);
          } else {
            ensureParentDir(rel);
            rmSync(full, { recursive: true, force: true });
            mkdirSync(full, { recursive: true });
            writeFileSync(join(full, "sub"), `LOCAL_SUB_${step}\n`);
            trace.push(`${step}: file->dir ${rel}`);
          }
          await files.look(true);
        } else if (pick === 5 || pick === 6) {
          // Keeper sends an edit (often conflicting with a LATER or in-flight tool path).
          const rel = targets[rand(4)]!;
          const abs = join(work, rel);
          const del = rand(3) === 0;
          const token = `KEEPER_REFUSED_${step}\n`;
          const payload = del ? new Uint8Array(0) : enc.encode(token);
          const entry: Entry = del ? { path: abs, kind: "gone", size: 0 } : { path: abs, kind: "file", mode: 0o644, mtime: Date.now(), size: payload.length };
          const lot: Lot = { t: "lot", no: ++keeperUs, after: keeperUs - 1, seen: keeperOwn, piece: 0, last: true, entries: [entry] };
          keeperApply(entry, payload);
          await incoming.add(lot, payload);
          const refused = await incoming.apply(lot, (r) => state.took(lot.no, r));
          if (!del && refused.includes(abs)) refusedTokens.add(token);
          trace.push(`${step}: keeper ${del ? "rm" : "edit"} ${rel} -> refused=[${refused.map((p) => p.slice(work.length + 1)).join(",")}]`);
        } else if (pick === 7) {
          // Seal or step outgoing lot.
          if (!connected) {
            reconnect();
            trace.push(`${step}: reconnect own=${keeperOwn}`);
          }
          if (!activeLot && state.meta.own > askedOwn) {
            const no = files.seal();
            activeLot = { no, pieces: outgoing(files, tr, { no, after: askedOwn, seen: state.meta.us }), collected: [] };
            trace.push(`${step}: seal ${no} (after=${askedOwn})`);
          }
          if (activeLot) {
            const next = activeLot.pieces.next();
            if (next.done || !next.value) {
              inFlightLots.push({ no: activeLot.no, after: askedOwn, pieces: activeLot.collected });
              askedOwn = activeLot.no;
              trace.push(`${step}: lot-done ${activeLot.no} (${activeLot.collected.length} pieces)`);
              activeLot = undefined;
            } else {
              activeLot.collected.push(next.value);
              trace.push(`${step}: lot-piece ${activeLot.no}#${next.value.message.piece} last=${next.value.message.last}`);
            }
          }
        } else if (pick === 8) {
          // Deliver next in-flight lot to keeper.
          const lot = inFlightLots.shift();
          if (lot && lot.after <= keeperOwn && lot.no > keeperOwn) {
            for (const { message, data } of lot.pieces) {
              let at = 0;
              for (const entry of message.entries) keeperApply(entry, data.subarray(at, (at += entry.size)));
            }
            keeperOwn = lot.no;
            inFlightGots.push(lot.no);
            trace.push(`${step}: keeper-took ${lot.no}`);
          }
        } else if (pick === 9) {
          // Deliver next delayed got to Place.
          const no = inFlightGots.shift();
          if (no !== undefined) {
            state.got(no);
            trace.push(`${step}: got ${no}`);
          }
        } else if (pick === 10) {
          // Cut link mid-lot or mid-pipeline.
          cut();
          trace.push(`${step}: cut`);
        } else {
          // Warm restart or cold wake.
          const cold = rand(2) === 0;
          cut();
          if (cold) await files.look(true);
          await closePlace(cold);
          await openPlace(cold);
          trace.push(`${step}: ${cold ? "cold-wake" : "warm-restart"}`);
        }
        assertInvariant(step);
      }

      // Phase 1: Drain all non-LATER lots and acks (WITHOUT releasing LATER).
      // Every refused keeper edit must be overwritten and owed must be empty.
      const drain = async () => {
        if (!connected) reconnect();
        await files.look(true);
        for (let guard = 0; guard < 100; guard++) {
          if (!activeLot && state.meta.own > askedOwn) {
            const no = files.seal();
            activeLot = { no, pieces: outgoing(files, tr, { no, after: askedOwn, seen: state.meta.us }), collected: [] };
          }
          if (activeLot) {
            for (;;) {
              const next = activeLot.pieces.next();
              if (next.done || !next.value) break;
              activeLot.collected.push(next.value);
            }
            inFlightLots.push({ no: activeLot.no, after: askedOwn, pieces: activeLot.collected });
            askedOwn = activeLot.no;
            activeLot = undefined;
          }
          while (inFlightLots.length) {
            const lot = inFlightLots.shift()!;
            if (lot.after <= keeperOwn && lot.no > keeperOwn) {
              for (const { message, data } of lot.pieces) {
                let at = 0;
                for (const entry of message.entries) keeperApply(entry, data.subarray(at, (at += entry.size)));
              }
              keeperOwn = lot.no;
              inFlightGots.push(lot.no);
            }
          }
          while (inFlightGots.length) state.got(inFlightGots.shift()!);
          if (state.meta.own === askedOwn && !activeLot && !inFlightLots.length && !inFlightGots.length) break;
        }
      };

      await drain();
      const owedPhase1 = state.db.query<{ path: string; lot: number }, []>("SELECT path, lot FROM owed").all();
      expect(owedPhase1, `owed not empty after drain\ntrace:\n${trace.join("\n")}`).toEqual([]);
      for (const [rel, node] of keeperTree) {
        if (node.kind === "file" && node.data.length < 128) {
          const text = dec.decode(node.data);
          expect(refusedTokens.has(text), `keeper kept refused edit ${text.trim()} at ${rel}\ntrace:\n${trace.join("\n")}`).toBe(false);
        }
      }

      // Phase 2: Release LATER, drain all remaining lots and acks; keeper copy must equal disk and owed must be empty.
      await files.compare("all");
      await files.look(true);
      await files.prioritize(undefined, false);
      await drain();
      const owedPhase2 = state.db.query<{ path: string; lot: number }, []>("SELECT path, lot FROM owed").all();
      expect(owedPhase2).toEqual([]);
      expect(keeperSnapshot()).toEqual(diskTree());
    } finally {
      activeLot?.pieces.return();
      await closePlace(false);
    }
  }, 30_000);

  test("deferred subfolders are watched only when the comparison reaches them, and each watch precedes listing it", async () => {
    const { a, rested, next } = await sleep();
    const nmRoot = a.file(folder);
    const nmSub = a.file(folder + "/z");
    const isNm = (p: string) => p === nmRoot || p.startsWith(nmRoot + "/");
    const hasCalls: string[] = [];
    const subEvents: string[] = [];
    const origHas = Tree.prototype.has;
    const origNames = Tree.prototype.names;
    const origWatch = Notices.prototype.watch;
    using hasSpy = spyOn(Tree.prototype, "has").mockImplementation(function (this: Tree, dir, watchFn) {
      if (isNm(dir)) hasCalls.push(dir);
      return origHas.call(this, dir, watchFn);
    });
    using watchSpy = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, dir, held) {
      if (dir === nmSub) subEvents.push("watch");
      return origWatch.call(this, dir, held);
    });
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, dir, firstFn) {
      const out = origNames.call(this, dir, firstFn);
      if (dir === nmSub) subEvents.push("listed");
      return out;
    });

    await a.open({ rested });
    // Cold wake watches only the deferred folder root, never its subdirectories.
    expect(hasCalls).toEqual([nmRoot]);
    expect(subEvents).toEqual([]);
    a.join();
    a.begin("first", "cat source > answer");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect(a.op("first").end?.tools).toBe(true);
    expect(hasCalls).toEqual([nmRoot]);
    expect(subEvents).toEqual([]);

    // Stepping the background comparison watches `z` right before listing it.
    for (let i = 0; i < 30 && !a.op("first").home; i++) await next();
    expect(a.op("first").home).toBe(true);
    expect(subEvents).toEqual(["watch", "listed"]);
    hasSpy.mockRestore();
    watchSpy.mockRestore();
    namesSpy.mockRestore();
    await alike(a);
  }, 20_000);

  test("writing to a source file through a hard link in an unwatched deferred subfolder is caught at command end and blocks stale incoming edits", async () => {
    const { a, rested, next } = await sleep();
    await a.open({ rested });
    a.join();

    // Command creates, writes through, and removes a hard link inside unwatched `z` before ending.
    a.begin("ephemeral", `set -e
ln source ${folder}/z/hardlink
echo EPHEMERAL > ${folder}/z/hardlink
rm ${folder}/z/hardlink`);
    expect(await a.end("ephemeral")).toEqual({ ...OK, left: "size" });
    expect(a.op("ephemeral").end?.tools).toBe(true);
    expect(a.has("source")).toBe("EPHEMERAL\n");

    // While a command holds no watch on `z` and writes to `source` via a hard link there, a stale incoming edit must be refused.
    const readyFlag = a.file(".hardlink-written");
    const releaseFlag = a.file(".hardlink-release");
    a.begin("concurrent", `set -e
ln source ${folder}/z/hardlink2
echo FROM_CMD > ${folder}/z/hardlink2
rm ${folder}/z/hardlink2
: > ${readyFlag}
while [ ! -f ${releaseFlag} ]; do sleep 0.02; done`);
    await waitFor(() => existsSync(readyFlag), 5_000, "hardlink written");
    const beforeUs = a.record.us;
    a.edit({ [a.file("source")]: "STALE\n" });
    await waitFor(() => a.record.us > beforeUs, 5_000, "incoming edit answered");
    expect(a.record.refused.get(a.record.us)).toEqual([a.file("source")]);
    writeFileSync(releaseFlag, "");
    expect(await a.end("concurrent")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("FROM_CMD\n");
    for (let i = 0; i < 30 && !a.op("concurrent").home; i++) await next();
    expect(a.op("concurrent").home).toBe(true);
    await alike(a);
  }, 25_000);

  test("existing databases build lazy indexes and cached deferred metadata before sleep without blocking the first command", async () => {
    const { a, rested, next } = await sleep();
    const dbPath = join(a.options.state, "state.sqlite");
    const workMost = { bytes: 1 << 30, things: 500_000 };
    // Simulate a pre-upgrade cold database with none of the lazy indexes and no cached deferred list.
    {
      const db = new Database(dbPath);
      db.run("DROP INDEX IF EXISTS file_git");
      db.run("DROP INDEX IF EXISTS file_stays");
      db.run("DROP INDEX IF EXISTS file_gone");
      db.run("UPDATE meta SET deferred = ''");
      db.close();
    }

    await a.open({ rested, workMost });
    const [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("first", "echo edited > source");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("edited\n");
    // The first command never waits for index creation on an existing database.
    {
      const db = new Database(dbPath, { readonly: true });
      const idx = db
        .query<{ c: number }, []>("SELECT count(*) AS c FROM sqlite_schema WHERE type = 'index' AND name IN ('file_git', 'file_stays', 'file_gone')")
        .get()!.c;
      db.close();
      expect(idx).toBe(0);
    }

    // Putting the computer to rest builds the partial indexes and caches `meta.deferred`.
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "rest builds lazy indexes");
    await a.place.close();
    {
      const db = new Database(dbPath);
      const idx = db
        .query<{ c: number }, []>("SELECT count(*) AS c FROM sqlite_schema WHERE type = 'index' AND name IN ('file_git', 'file_stays', 'file_gone')")
        .get()!.c;
      const deferred = db.query<{ deferred: string }, []>("SELECT deferred FROM meta").get()!.deferred;
      expect(idx).toBe(3);
      expect(JSON.parse(deferred).map((d: { path: string }) => d.path).sort()).toEqual([a.file(folder), a.file("vendor")].sort());
      db.run("UPDATE meta SET kernel = 'before-second'");
      db.close();
    }

    // On the next cold wake, neither opening, nor the first command's edit, nor an incoming edit runs a full-table scan on `file`.
    const fullScans: string[] = [];
    let checking = true;
    const origQuery = Database.prototype.query;
    using querySpy = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string) {
      const stmt = origQuery.call(this, sql);
      if (/\bFROM\s+file\b/i.test(sql) && !/EXPLAIN/i.test(sql)) {
        const obj = stmt as unknown as Record<string, unknown>;
        for (const fn of ["all", "get", "run", "iterate"] as const) {
          const orig = obj[fn];
          if (typeof orig === "function") {
            obj[fn] = (...args: unknown[]) => {
              if (checking) {
                const ex = this.prepare(`EXPLAIN QUERY PLAN ${sql}`);
                try {
                  const plan = ex.all(...(args as [])) as { detail: string }[];
                  if (plan.some((p) => p.detail === "SCAN file")) fullScans.push(sql.replace(/\s+/g, " ").trim());
                } finally {
                  ex.finalize();
                }
              }
              return (orig as (...a: unknown[]) => unknown).apply(stmt, args);
            };
          }
        }
      }
      return stmt;
    }) as Database["query"]);

    await a.open({ rested, workMost });
    a.join();
    a.begin("second", "echo edited2 > source");
    expect(await a.end("second")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("edited2\n");
    a.edit({ [a.file("source")]: "incoming\n" });
    await waitFor(() => a.has("source") === "incoming\n", 5_000, "incoming applied");
    checking = false;
    querySpy.mockRestore();
    expect(fullScans).toEqual([]);

    for (let i = 0; i < 30 && !a.op("second").home; i++) await next();
    expect(a.op("second").home).toBe(true);
    await alike(a);
  }, 25_000);

  test("a growing nested .git counts toward the work limit while its tool folder is still waiting", async () => {
    const { a, rested } = await sleep("echo build/ >> .gitignore; mkdir build; truncate -s 512K build/out");
    using fit = spyOn(Files.prototype, "fitWork");
    await a.open({ rested, workMost: { bytes: 2 << 20, things: 100_000 } });
    const files = fit.mock.contexts[0] as Files;
    // Measure once with the new checkout, then again before the deferred comparison resumes.
    mkdirSync(a.file(folder + "/.git"));
    await files.look(true);
    await files.fitWork(undefined);
    expect(files.stays()).toEqual([]);
    writeFileSync(a.file(folder + "/.git/pack"), Buffer.alloc(1 << 20));
    await files.look(true);
    await files.fitWork(undefined);
    expect(files.stays()).toEqual([a.file("build")]);
  });

  test.each(["grow", "shrink"])("awake notice loss after tool-folder %s does not use stale meta.deferred in fitWork", async (mode) => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    const workMost = { bytes: 3_000_000, things: 500_000 };
    await a.place.close();
    await a.open({ rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));

    const startSize = mode === "grow" ? 1_200_000 : 2_500_000;
    a.begin("install", `set -e
git init -q
printf 'node_modules/\\nbuild/\\n' > .gitignore
mkdir -p ${folder} build
echo source > source
ln source source.hl
truncate -s ${startSize} ${folder}/a.bin`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "clean rest");
    await a.place.close();
    const dbPath = join(a.options.state, "state.sqlite");
    {
      const db = new Database(dbPath);
      db.run("UPDATE meta SET kernel = 'before'");
      db.close();
    }

    await a.open({ rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    await a.gate();

    // Mutate node_modules while awake (recorded only in #dirtyTools, not yet in meta.deferred).
    if (mode === "grow") {
      a.begin("mutate", `truncate -s 1300000 ${folder}/extra.bin`);
    } else {
      a.begin("mutate", `truncate -s 1024 ${folder}/a.bin`);
    }
    await a.end("mutate");
    await a.gate();

    // Add 1 MB ignored build/out.bin and write through source.hl to trigger native notices.lost = true -> fitWork().
    a.begin("trigger", `set -e
truncate -s 1000000 build/out.bin
echo CHANGED > source.hl`);
    await a.end("trigger");
    await a.gate();

    const db = new Database(dbPath, { readonly: true });
    const stays = db.query<{ dir: string; name: string }, []>("SELECT dir, name FROM file WHERE held = 5").all();
    db.close();
    if (mode === "grow") {
      // Actual total ~3.5 MB > 3.0 MB workMost: node_modules must be left on the computer (held = 5).
      expect(stays.map((r) => `${r.dir}/${r.name}`)).toEqual([a.file(folder)]);
    } else {
      // Actual total ~1.0 MB <= 3.0 MB workMost: build/ must NOT be falsely evicted.
      expect(stays).toEqual([]);
      expect(a.has("build/out.bin")).toBeDefined();
    }
  }, 25_000);

  test("meta.deferred is refreshed after a same-kernel crash and never marked closed with stale counts on disk-full rest or close", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    const workMost = { bytes: 2_000_000, things: 500_000 };
    a.options.rested = rested;
    a.options.workMost = workMost;
    await a.place.close();

    // 1. Clean rest with node_modules = 1.2 MB and build = 300 KB.
    let helper = await a.helper();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let [ours, theirs] = link();
    a.apart!.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("install", `set -e
git init -q
printf 'node_modules/\\nbuild/\\n' > .gitignore
mkdir -p ${folder} build
echo source > source
truncate -s 1200000 ${folder}/a.bin
truncate -s 300000 build/b.bin`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "initial clean rest");
    helper.kill("SIGKILL");
    await helper.exited;
    a.apart = undefined;

    // 2. Reopen on the SAME kernel, grow node_modules by 400 KB (now 1.6 MB), let young=0 commit, then SIGKILL while closed=0.
    helper = await a.helper();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    [ours, theirs] = link();
    a.apart!.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("grow", `truncate -s 400000 ${folder}/extra.bin`);
    await a.end("grow");
    await a.gate();
    await Bun.sleep(50);
    a.begin("age", "true");
    await a.end("age");
    await a.gate();
    helper.kill("SIGKILL");
    await helper.exited;
    a.apart = undefined;

    const dbPath = join(a.options.state, "state.sqlite");
    {
      const db = new Database(dbPath, { readonly: true });
      const meta = db.query<{ closed: number; deferred: string }, []>("SELECT closed, deferred FROM meta").get()!;
      db.close();
      expect(meta.closed).toBe(0);
      expect(JSON.parse(meta.deferred)[0].bytes).toBe(1_200_000);
    }

    // 3. Reopen on same kernel, run a noop command, rest cleanly: meta.deferred must refresh to 1.6 MB.
    await a.open({ rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("noop", "true");
    await a.end("noop");
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "clean rest after crash");
    await a.place.close();
    {
      const db = new Database(dbPath);
      const meta = db.query<{ closed: number; deferred: string }, []>("SELECT closed, deferred FROM meta").get()!;
      expect(meta.closed).toBe(1);
      expect(JSON.parse(meta.deferred)[0].bytes).toBe(1_600_000);
      db.run("UPDATE meta SET kernel = 'before-cold'");
      db.close();
    }

    // 4. Cold wake and add 300 KB to build/more.bin (actual total ~2.2 MB > 2.0 MB): fitWork must evict node_modules.
    await a.open({ rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("over", "truncate -s 300000 build/more.bin");
    await a.end("over");
    await a.gate();
    {
      const db = new Database(dbPath, { readonly: true });
      const stays = db.query<{ dir: string; name: string }, []>("SELECT dir, name FROM file WHERE held = 5").all();
      db.close();
      expect(stays.map((r) => `${r.dir}/${r.name}`)).toEqual([a.file(folder)]);
    }

    // 5. Disk-full during #rest(): SQLITE_FULL in ensureIndexes must still let saveDeferred update meta.deferred,
    // and SQLITE_FULL in saveDeferred must prevent writing `rested` or marking closed = 1 (same for Place.close).
    a.begin("grow2", `rm -rf build && truncate -s 200000 ${folder}/extra2.bin`);
    await a.end("grow2");
    await a.gate();
    const fullErr = () => Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    {
      using _saveSpy = spyOn(Files.prototype, "saveDeferred").mockImplementation(() => {
        throw fullErr();
      });
      rmSync(rested, { force: true });
      ours.close();
      await Bun.sleep(150);
      expect(existsSync(rested)).toBe(false);
      await a.place.close();
      const db = new Database(dbPath, { readonly: true });
      const closed = db.query<{ closed: number }, []>("SELECT closed FROM meta").get()!.closed;
      db.close();
      expect(closed).toBe(0);
    }
    await a.open({ rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("grow3", `truncate -s 100000 ${folder}/extra3.bin`);
    await a.end("grow3");
    await a.gate();
    {
      using _idxSpy = spyOn(State.prototype, "ensureIndexes").mockImplementation(() => {
        throw fullErr();
      });
      rmSync(rested, { force: true });
      ours.close();
      await waitFor(() => existsSync(rested), 10_000, "rest updates meta.deferred despite ensureIndexes SQLITE_FULL");
      await a.place.close();
      const db = new Database(dbPath, { readonly: true });
      const meta = db.query<{ closed: number; deferred: string }, []>("SELECT closed, deferred FROM meta").get()!;
      db.close();
      expect(meta.closed).toBe(1);
      expect(JSON.parse(meta.deferred)[0].bytes).toBe(1_900_000);
    }
  }, 30_000);

  test.each(["restored", "ephemeral"])("same-size write through a %s hard link in an unwatched deferred subfolder paired with chmod on source is not lost", async (kind) => {
    const extra = kind === "restored" ? `printf 'HELLO\\n' > source; ln source ${folder}/z/hl` : `printf 'HELLO\\n' > source`;
    const { a, rested, next } = await sleep(extra);
    if (kind === "restored") {
      renameSync(a.work, a.work + ".old");
      expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
    }
    await a.open({ rested });
    a.join();
    // Run a first command so non-deferred walk is done while node_modules stays deferred in #waking.
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

    // Trigger IN_ATTRIB (TOUCHED) on source + same-size write via unwatched deferred hard link + >YOUNG_MS sleep.
    const cmd =
      kind === "restored"
        ? `set -e; chmod 644 source; printf 'WORLD\\n' > ${folder}/z/hl; sleep 0.04`
        : `set -e; chmod 644 source; ln source ${folder}/z/hl; printf 'WORLD\\n' > ${folder}/z/hl; rm ${folder}/z/hl; sleep 0.04`;
    a.begin("edit", cmd);
    expect(await a.end("edit")).toEqual(kind === "restored" ? OK : { ...OK, left: "size" });
    expect(a.has("source")).toBe("WORLD\n");
    if (kind === "ephemeral") {
      for (let i = 0; i < 30 && !a.op("edit").home; i++) await next();
      expect(a.op("edit").home).toBe(true);
    }
    await a.gate();
    expect(a.has("source")).toBe("WORLD\n");
    await alike(a);
  }, 25_000);

  test.each(["restored", "ephemeral"])("concurrent same-size write through a %s hard link in an unwatched deferred subfolder paired with chmod on source refuses stale incoming edits", async (kind) => {
    const extra = kind === "restored" ? `printf 'HELLO\\n' > source; ln source ${folder}/z/hl` : `printf 'HELLO\\n' > source`;
    const { a, rested, next } = await sleep(extra);
    if (kind === "restored") {
      renameSync(a.work, a.work + ".old");
      expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
    }
    await a.open({ rested });
    a.join();
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

    const readyFlag = join(a.dir, "touch-hl-ready");
    const releaseFlag = join(a.dir, "touch-hl-release");
    const conc =
      kind === "restored"
        ? `set -e; chmod 644 source; printf 'CONCR\\n' > ${folder}/z/hl; touch ${JSON.stringify(readyFlag)}; while [ ! -f ${JSON.stringify(releaseFlag)} ]; do sleep 0.02; done`
        : `set -e; chmod 644 source; ln source ${folder}/z/hl; printf 'CONCR\\n' > ${folder}/z/hl; rm ${folder}/z/hl; touch ${JSON.stringify(readyFlag)}; while [ ! -f ${JSON.stringify(releaseFlag)} ]; do sleep 0.02; done`;
    a.begin("concurrent", conc);
    await waitFor(() => existsSync(readyFlag), 5_000, "concurrent chmod+hardlink write");
    const beforeUs = a.record.us;
    a.edit({ [a.file("source")]: "STALE\n" });
    await waitFor(() => a.record.us > beforeUs, 5_000, "incoming edit answered");
    expect(a.record.refused.get(a.record.us)).toEqual([a.file("source")]);
    writeFileSync(releaseFlag, "");
    expect(await a.end("concurrent")).toEqual(kind === "restored" ? OK : { ...OK, left: "size" });
    expect(a.has("source")).toBe("CONCR\n");
    if (kind === "ephemeral") {
      for (let i = 0; i < 30 && !a.op("concurrent").home; i++) await next();
      expect(a.op("concurrent").home).toBe(true);
    }
    await a.gate();
    expect(a.has("source")).toBe("CONCR\n");
    await alike(a);
  }, 25_000);

  test.each(["ephemeral", "restored_unlinked", "restored_kept"] as const)(
    "long-running command (%s) writing same-size bytes via an unwatched deferred hard link after chmod is not lost to #tick",
    async (kind) => {
      const extra = kind === "ephemeral" ? `printf 'HELLO\\n' > source` : `printf 'HELLO\\n' > source; ln source ${folder}/z/hl`;
      const { a, rested, next } = await sleep(extra);
      if (kind !== "ephemeral") {
        renameSync(a.work, a.work + ".old");
        expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
      }
      await a.open({ rested });
      a.join();
      a.begin("noop", "true");
      expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

      // Run past QUIET_MS (200 ms) so #tick() -> look(false) processes source's TOUCHED notice mid-command.
      const cmd =
        kind === "ephemeral"
          ? `set -e; chmod 644 source; ln source ${folder}/z/hl; printf 'WORLD\\n' > ${folder}/z/hl; rm ${folder}/z/hl; sleep 0.45`
          : kind === "restored_unlinked"
            ? `set -e; chmod 644 source; printf 'WORLD\\n' > ${folder}/z/hl; rm ${folder}/z/hl; sleep 0.45`
            : `set -e; chmod 644 source; printf 'WORLD\\n' > ${folder}/z/hl; sleep 0.45`;
      a.begin("long", cmd);
      expect(await a.end("long")).toEqual(kind === "restored_kept" ? OK : { ...OK, left: "size" });
      expect(a.has("source")).toBe("WORLD\n");
      if (kind !== "restored_kept") {
        for (let i = 0; i < 30 && !a.op("long").home; i++) await next();
        expect(a.op("long").home).toBe(true);
      }
      await a.gate();
      expect(a.has("source")).toBe("WORLD\n");
      await alike(a);
    },
    25_000,
  );

  test("unrelated incoming edit (caughtUp) during a same-size unwatched deferred hard-link write after chmod does not lose source", async () => {
    const { a, rested, next } = await sleep(`printf 'HELLO\\n' > source; printf 'other\\n' > other`);
    await a.open({ rested });
    a.join();
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

    // Trigger chmod + unwatched deferred hard-link write right before `caughtUp("other")` runs during `#moves()`,
    // so the queued TOUCHED notice on `source` is processed by `caughtUp("other")` without `#checkSource()`.
    let injected = false;
    const origCaughtUp = Files.prototype.caughtUp;
    using caughtUpSpy = spyOn(Files.prototype, "caughtUp").mockImplementation(function* (this: Files, path) {
      if (!injected && path === a.file("other")) {
        injected = true;
        const src = a.file("source");
        const hl = a.file(`${folder}/z/hl`);
        chmodSync(src, 0o644);
        linkSync(src, hl);
        writeFileSync(hl, "WORLD\n");
        unlinkSync(hl);
        Bun.sleepSync(40);
      }
      yield* origCaughtUp.call(this, path);
    });
    a.edit({ [a.file("other")]: "UPDATED\n" });
    await waitFor(() => readFileSync(a.file("other"), "utf8") === "UPDATED\n", 5_000, "unrelated incoming edit applied");
    caughtUpSpy.mockRestore();
    expect(injected).toBe(true);
    a.begin("after", "true");
    expect(await a.end("after")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("WORLD\n");
    for (let i = 0; i < 30 && !a.op("after").home; i++) await next();
    expect(a.op("after").home).toBe(true);
    await a.gate();
    expect(a.has("source")).toBe("WORLD\n");
    await alike(a);
  }, 25_000);

  test.each(["delete", "add"] as const)("persisted fit flag survives Place.close() after incoming %s and defaults owed on older databases", async (dir) => {
    const a = await setup();
    const workMost = { bytes: 2_000_000, things: 100_000 };
    const dbPath = join(a.options.state, "state.sqlite");
    const staysInDb = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.query<{ dir: string; name: string }, []>("SELECT dir, name FROM file WHERE held = 5 ORDER BY dir, name").all().map((r) => `${r.dir}/${r.name}`);
      } finally {
        db.close();
      }
    };
    await a.place.close();
    await a.open({ workMost });
    a.join();

    a.begin("init", `set -e
git init -q
printf 'node_modules/\\n' > .gitignore
mkdir -p node_modules
truncate -s 1500000 node_modules/pkg.bin
${dir === "delete" ? "truncate -s 1000000 big.bin" : ""}`);
    expect(await a.end("init")).toEqual(OK);
    await a.gate();
    expect(staysInDb()).toEqual(dir === "delete" ? [a.file("node_modules")] : []);

    // Incoming edit crosses workMost without calling fitWork(); Place.close() must stay quick (no fitWork)
    // and reopening must still run fitWork() from the persisted fit flag.
    const beforeUs = a.record.us;
    a.edit({ [a.file("big.bin")]: dir === "delete" ? null : "x".repeat(1_000_000) });
    await waitFor(() => a.record.us > beforeUs && existsSync(a.file("big.bin")) === (dir === "add"), 5_000, "incoming edit applied");
    {
      using fitSpy = spyOn(Files.prototype, "fitWork");
      await a.place.close();
      expect(fitSpy).not.toHaveBeenCalled();
    }
    await a.open({ workMost });
    a.join();
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual(OK);
    await a.gate();
    expect(staysInDb()).toEqual(dir === "delete" ? [] : [a.file("node_modules")]);
    if (dir === "delete") expect(a.has("node_modules/pkg.bin")?.length).toBe(1_500_000);

    // Older database without the persisted fit column must treat fit as owed on open even when closed = 1.
    if (dir === "add") {
      const beforeUs2 = a.record.us;
      a.edit({ [a.file("big.bin")]: null });
      await waitFor(() => a.record.us > beforeUs2 && !existsSync(a.file("big.bin")), 5_000, "incoming delete before legacy open");
      await a.place.close();
      {
        const db = new Database(dbPath);
        if (db.query("SELECT 1 FROM pragma_table_info('meta') WHERE name = 'fit'").get()) db.run("ALTER TABLE meta DROP COLUMN fit");
        expect(db.query<{ closed: number }, []>("SELECT closed FROM meta").get()!.closed).toBe(1);
        db.close();
      }
      await a.open({ workMost });
      a.join();
      a.begin("noop2", "true");
      expect(await a.end("noop2")).toEqual(OK);
      await a.gate();
      expect(staysInDb()).toEqual([]);
      expect(a.has("node_modules/pkg.bin")?.length).toBe(1_500_000);
    }
  }, 30_000);

  test("restored cold wake with new directory inodes and folder mode change keeps cached waking size without re-measuring deferred rows", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    const workMost = { bytes: 1 << 30, things: 500_000 };
    const dbPath = join(a.options.state, "state.sqlite");
    await a.place.close();
    await a.open({ rested, workMost });
    const [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("install", `set -e
git init -q
printf 'node_modules/\\n' > .gitignore
mkdir -p ${folder}/z
echo source > source
truncate -s 1500000 ${folder}/z/big.bin`);
    expect(await a.end("install")).toEqual(OK);
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "clean rest with workMost");
    await a.place.close();

    // Clone work with cp -a so every directory (including node_modules) receives a new inode, as on a restored mount.
    const oldDirIno = statSync(a.file(folder)).ino;
    renameSync(a.work, a.work + ".old");
    expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
    expect(statSync(a.file(folder)).ino).not.toBe(oldDirIno);
    {
      const db = new Database(dbPath);
      db.run("UPDATE meta SET kernel = 'before-restored'");
      db.close();
    }

    const fullScans: string[] = [];
    let measureCalls = 0;
    let outsideCalls = 0;
    let checking = true;
    const origQuery = Database.prototype.query;
    using querySpy = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string) {
      const stmt = origQuery.call(this, sql);
      if (/\bFROM\s+file\b/i.test(sql) && !/EXPLAIN/i.test(sql)) {
        const isMeasure = /coalesce\(sum\(size\), 0\) AS bytes, count\(\*\) AS things FROM file WHERE kind != 'gone' AND \(dir = \$path/.test(sql);
        const isOutside = /coalesce\(sum\(size\), 0\) AS bytes, count\(\*\) AS things FROM file WHERE kind != 'gone' AND \(held < 4 OR/.test(sql);
        const obj = stmt as unknown as Record<string, unknown>;
        for (const fn of ["all", "get", "run", "iterate"] as const) {
          const orig = obj[fn];
          if (typeof orig === "function") {
            obj[fn] = (...args: unknown[]) => {
              if (checking) {
                if (isMeasure) measureCalls++;
                if (isOutside) outsideCalls++;
                const ex = this.prepare(`EXPLAIN QUERY PLAN ${sql}`);
                try {
                  const plan = ex.all(...(args as [])) as { detail: string }[];
                  if (plan.some((p) => p.detail === "SCAN file")) fullScans.push(sql.replace(/\s+/g, " ").trim());
                } finally {
                  ex.finalize();
                }
              }
              return (orig as (...a: unknown[]) => unknown).apply(stmt, args);
            };
          }
        }
      }
      return stmt;
    }) as Database["query"]);

    a.keeper = new FakeKeeper(a.record, { tools: true });
    await a.open({ rested, workMost });
    a.join();
    expect(fullScans).toEqual([]);
    expect(measureCalls).toBe(0);

    // First command edits a source file: fitWork() must use cached #wakingSize (0 measure queries, 0 SCAN file).
    a.begin("first", "echo hi > source");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("hi\n");
    expect(fullScans).toEqual([]);
    expect(outsideCalls).toBeGreaterThan(0);
    expect(measureCalls).toBe(0);

    // Changing only the deferred folder's own mode must also keep #wakingSize without re-measuring its rows.
    const beforeChmod = outsideCalls;
    a.begin("chmod", `chmod 750 ${folder}`);
    expect(await a.end("chmod")).toEqual({ ...OK, left: "size" });
    expect(fullScans).toEqual([]);
    expect(outsideCalls).toBeGreaterThan(beforeChmod);
    expect(measureCalls).toBe(0);

    // Writing a file inside the deferred folder must drop #wakingSize so fitWork() measures it again.
    a.begin("inside", `echo inside > ${folder}/added.txt`);
    expect(await a.end("inside")).toEqual({ ...OK, left: "size" });
    expect(measureCalls).toBeGreaterThan(0);

    checking = false;
    querySpy.mockRestore();
    await a.gate();
    await alike(a);
  }, 25_000);

  test("bringing back a /tmp file in #fit does not mark meta.deferred stale for saveDeferred", async () => {
    const a = await setup();
    const tmpDir = join(a.dir, "tmp-part");
    mkdirSync(tmpDir);
    const rested = join(a.dir, "commands-rested");
    const workMost = { bytes: 1 << 30, things: 500_000 };
    const files = [{ path: a.work, dir: a.work }, { path: "/tmp", dir: tmpDir }];
    await a.place.close();
    await a.open({ files, rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true, also: ["/tmp"] });
    let [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(ours);

    a.begin("install", `set -e
git init -q
printf 'node_modules/\\n' > .gitignore
mkdir -p ${folder}
echo source > source
truncate -s 1500000 ${folder}/pkg.bin`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "first clean rest");
    await a.place.close();

    await a.open({ files, rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true, also: ["/tmp"] });
    [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(ours);

    // Create a file under /tmp (triggers #fit -> #bring("/tmp/scratch.txt")) and rest cleanly again.
    writeFileSync(join(tmpDir, "scratch.txt"), "hello\n");
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });
    await a.gate();

    let fullCandidateScans = 0;
    const origQuery = Database.prototype.query;
    using querySpy = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string) {
      if (/coalesce\(sum\(size\), 0\) AS bytes, count\(\*\) AS things FROM file WHERE kind != 'gone' GROUP BY dir/.test(sql)) {
        fullCandidateScans++;
      }
      return origQuery.call(this, sql);
    }) as Database["query"]);

    rmSync(rested, { force: true });
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "second clean rest");
    querySpy.mockRestore();
    expect(fullCandidateScans).toBe(0);
  }, 25_000);
});

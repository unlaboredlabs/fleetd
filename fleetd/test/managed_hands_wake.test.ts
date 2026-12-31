import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Notices } from "../src/managed/hands/notices.ts";
import { State } from "../src/managed/hands/state.ts";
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
echo iamfile > ${folder}/z/x
for i in $(seq 1100); do echo "$i" > ${folder}/f$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(a.has(folder + "/z/x")).toBe("iamfile\n");

    // Replace file z/x with directory z/x/sub and touch 1100 files so everything enters LATER.
    a.begin("replace", `set -e
rm ${folder}/z/x
mkdir -p ${folder}/z/x/sub
echo old > ${folder}/z/x/old
for i in $(seq 1100); do echo "r$i" > ${folder}/f$i; done`);
    expect(await a.end("replace")).toEqual({ ...OK, left: "size" });
    // Drain one 1024-entry batch so <1 MiB (including dir z/x and z/x/sub) remains in LATER.
    const n1 = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n1), 5_000, "first tool batch");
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
    a.join();
    // Create a post-wake file inside the pre-wake LATER directory tree z/x/sub.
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

    // 2. Put z/x/f (v2) in LATER, then refuse a keeper edit to z/x/f while holding back its `got` ack (1-lot pipelined RTT lag).
    a.begin("change", `echo v2 > ${folder}/z/x/f; truncate -s 1100000 ${folder}/big2.bin`);
    expect(await a.end("change")).toEqual({ ...OK, left: "size" });
    const beforeRefusalOwn = a.record.own;
    maxGot = beforeRefusalOwn;
    const beforeUs = a.record.us;
    a.edit({ [a.file(folder + "/z/x/f")]: "stale\n" });
    await waitFor(() => a.record.us > beforeUs, 5_000, "refusal answered");
    expect(a.record.refused.get(a.record.us)).toEqual([a.file(folder + "/z/x/f")]);
    await waitFor(() => a.has(folder + "/z/x/f") === "v2\n", 5_000, "refusal lot reached keeper");
    const refusalLot = a.record.own;
    expect(refusalLot).toBeGreaterThan(beforeRefusalOwn);

    // 3. Before got(refusalLot) arrives, replace dir z/x with file z/x and edit source so own > refusalLot.
    a.begin("tofile", `set -e; rm -rf ${folder}/z/x; echo iamfile > ${folder}/z/x; echo s1 > source`);
    await a.end("tofile");
    await waitFor(() => a.has("source") === "s1\n", 5_000, "pipelined lot reached keeper");
    // Now deliver got(refusalLot) while own > refusalLot.
    maxGot = refusalLot;
    flushGots();
    const dbPath = join(a.options.state, "state.sqlite");
    await waitFor(() => {
      const db = new Database(dbPath, { readonly: true });
      const got = db.query<{ got: number }, []>("SELECT got FROM meta").get()!.got;
      db.close();
      return got >= refusalLot;
    }, 5_000, "refusalLot acked");

    // 4. Drain file z/x to the keeper via next tool batch without letting got catch up to own yet.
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
});

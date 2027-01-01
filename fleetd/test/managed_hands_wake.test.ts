// A long sleep, and what changes while ignored tool folders are compared after it. Goes on in managed_hands_wake_cut and _fuse.
import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, linkSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { alike, done, OK, useCgroup } from "./managed_hands_kit.ts";
import { folder, first, last, batchesUntil, drainTools, drainSlowly, sleep } from "./managed_hands_wake_kit.ts";

const hasCgroup = !!useCgroup();

describe.skipIf(!hasCgroup)("a computer after a long sleep", () => {
  test("an unchanged cold wake reports only a comparison until the last batch", async () => {
    const { a, rested, next } = await sleep();
    await a.open({ rested });
    const reports: unknown[] = [];
    a.join((head) => {
      if (head.t === "ready" || head.t === "end" || head.t === "gated") reports.push([head.t, head.tools, head.comparing]);
      return undefined;
    });
    a.begin("read", "cat source");
    await a.end("read");
    await next();
    expect(reports).toEqual([["ready", true, true], ["end", true, true], ["gated", true, true]]);
    await a.gate();
    expect(reports.at(-1)).toEqual(["gated", undefined, undefined]);
  }, 20_000);

  test("a source write beside the next batch leaves a clean comparison alone", async () => {
    const { a, rested, next } = await sleep();
    await a.open({ rested });
    const reports: unknown[] = [];
    a.join((head) => {
      if (head.t === "gated") reports.push([head.tools, head.comparing]);
      return undefined;
    });
    a.begin("write", "echo changed > source; while [ ! -f ../stop ]; do sleep .05; done");
    await waitFor(() => a.read("source") === "changed\n", 5_000, "source write");
    await next();
    expect(reports).toEqual([[true, true]]);
    writeFileSync(join(a.dir, "stop"), "");
    await a.end("write");
    expect(a.has("source")).toBe("changed\n");
  }, 20_000);

  test.each(["clean", "changed", "copied", "late write"])("a queued gate and a replayed detached end after comparison (%s)", async (kind) => {
    const { a, rested } = await sleep();
    // Change a file in the first batch before the watches return.
    const name = readdirSync(a.file(folder)).find((name) => name.startsWith("f"))!;
    if (kind === "changed" || kind === "copied") a.write(join(folder, name), "changed\n");
    await a.open({ rested });
    const resume = Promise.withResolvers<void>();
    done.push(() => resume.resolve());
    let blocked = false;
    const reports: unknown[] = [];
    const [keeper, computer] = link((head) => {
      if (head.t === "lot") blocked = true;
      if (head.t === "gated" || head.t === "end") reports.push([head.t, head.tools, head.comparing]);
      if (head.t === "end") return "drop";
      return undefined;
    });
    a.place.join({ ...computer, send(bytes) {
      computer.send(bytes);
      if (blocked) return resume.promise;
    } });
    a.keeper.join(a.copy.beside(keeper, a.record));
    a.begin("read", "(sleep 30) >/dev/null 2>&1 &");
    await waitFor(() => reports.length > 0, 5_000, "unsaved end");
    expect(reports).toEqual([["end", true, true]]);
    // Keep the first gate behind a source lot until another gate has compared the files.
    a.write("source", "new\n");
    a.keeper.gate(false, true, "later");
    await waitFor(() => blocked, 5_000, "source lot");
    const partial = kind === "changed";
    using batch = spyOn(Files.prototype, partial ? "nextTools" : "prioritize");
    const n = a.keeper.gate(false, true, partial ? "next" : undefined);
    await waitFor(() => batch.mock.calls.length > 0, 5_000, "comparison");
    if (kind === "late write") a.write(join(folder, name), "changed\n");
    resume.resolve();
    await waitFor(() => a.keeper.gated.has(n), 5_000, "both gate replies");
    const comparing = kind === "clean" ? true : undefined;
    expect(reports.slice(1)).toEqual([["gated", true, comparing], ["gated", partial || undefined, undefined]]);
    a.join();
    expect(await a.end("read")).toEqual({ ...OK, left: "running" });
    expect(a.op("read").end?.tools).toBe(true);
    if (comparing) expect(a.op("read").end).toHaveProperty("comparing", true);
    else expect(a.op("read").end).not.toHaveProperty("comparing");
    await a.gate();
    if (kind !== "clean") expect(a.has(join(folder, name))).toBe("changed\n");
  }, 20_000);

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
    const { a, pending } = await duringWalk();
    const source = a.file("source");
    const link = a.file(folder + "/z/temporary");
    chmodSync(source, 0o644);
    linkSync(source, link);
    writeFileSync(link, "edited\n");
    rmSync(link);
    // Finish the walk before another command or gate has checked the source.
    await batchesUntil(a, () => !pending());
    await a.gate();
    expect(a.has("source")).toBe("edited\n");
  }, 20_000);

  test.each(["new", "restored"])("a write through a %s hard link also updates the tracked source", async (kind) => {
    const { a } = await duringWalk(kind === "restored");
    if (kind === "new") {
      a.begin("link", `ln source ${last}2`);
      await a.end("link");
    }
    a.begin("write", `echo EDITED > ${last}2`);
    await a.end("write");
    await drainTools(a, "write");
    await a.gate();
    expect(a.has("source")).toBe("EDITED\n");
    expect(a.has(last + "2")).toBe("EDITED\n");
  }, 20_000);

  test.each(["intact", "lost"])("a touch before comparison is saved with notices %s", async (notices) => {
    const { a } = await duringWalk();
    const read = Notices.prototype.read;
    using loss = spyOn(Notices.prototype, "read").mockImplementation(function (this: Notices) {
      read.call(this);
      // Force the same fallback as an inotify overflow, independent of the kernel's queue size.
      if (notices === "lost" && this.paths.has(a.file(last))) this.lost = true;
    });
    a.begin("touch", `touch -d @1600000000 source ${last}`);
    await a.end("touch");
    await drainTools(a, "touch");
    await a.gate();
    const saved = a.copy.tree();
    for (const name of ["source", last]) expect(saved.find(([path]) => path === name)?.[3]).toBe(statSync(a.file(name)).mtimeMs);
  }, 20_000);

  test.each([folder + "/z", "packages/a"])("a new checkout in %s brings its files forward", async (dir) => {
    const { a } = await duringWalk();
    const add = dir === "packages/a" ? "" : `git -C ${dir} add last`;
    a.begin("change", `set -e; git init -q ${dir}; echo EDITED > ${last}; ${add}`);
    if (dir === "packages/a") {
      expect(await a.end("change")).toEqual(OK);
      expect(a.has(last)).toBe("EDITED\n");
    } else {
      expect(await a.end("change")).toEqual({ ...OK, left: "size" });
      expect(a.op("change").end?.tools).toBe(true);
      await drainSlowly(a, "change");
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
    const { a, rested, reads } = await sleep();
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
    const scannedFile = () => [...reads].find((path) => path.startsWith(a.file(folder + "/f")));
    await batchesUntil(a, () => !!scannedFile());
    const scanned = scannedFile()!;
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
    await drainSlowly(a, "work");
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
});

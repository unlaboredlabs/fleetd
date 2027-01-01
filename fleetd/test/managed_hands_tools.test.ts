import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { Files } from "../src/managed/hands/files.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, type Faults, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, alike, setup, useCgroup } from "./managed_hands_kit.ts";

const install = `git init -q
echo node_modules/ > .gitignore
mkdir -p packages/a/node_modules/pkg
cd packages/a/node_modules/pkg
for i in $(seq 2500); do echo "$i" > f$i; done
cd ../../../..
echo lock > package-lock.json`;
const last = "packages/a/node_modules/pkg/f999";
const folder = "packages/a/node_modules";
const remove = `rm -rf ${folder}`;
const reinstall = `mkdir -p ${folder}/pkg; echo replacement > ${last}; echo new > ${folder}/new`;

describe.skipIf(!useCgroup())("ignored tool folders on a computer", () => {
  test("a partial scan of a second install holds its new files and deletions together", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    const b = "packages/b/node_modules";
    a.begin("prepare", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p packages/a ${b}/old ../first ../second
echo old > ${b}/old/index.js
for i in $(seq 4050); do : > ../first/f$i; done
for i in $(seq 12000); do echo new > ../second/f$i; done`);
    await a.end("prepare");
    await a.gate();
    a.begin("install", `mv ../first packages/a/node_modules && rm -rf ${b}/old && mv ../second ${b}/pkg`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    const sent = a.copy.tree().filter(([path]) => path.startsWith(b + "/pkg/")).length;
    expect({ old: a.has(b + "/old/index.js"), sent }).toEqual({ old: "old\n", sent: 0 });
    await a.gate();
    expect(a.has(b + "/old/index.js")).toBeUndefined();
    expect(a.has(b + "/pkg/f12000")).toBe("new\n");
  }, 20_000);

  test("replacing hard links on a warm disk does not restart the background comparison", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("prepare", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p node_modules/pkg ../cache
for i in $(seq 15000); do echo old > node_modules/pkg/f$i; echo new > ../cache/f$i; done
cp -al ../cache ../next`);
    await a.end("prepare");
    await a.gate();
    a.begin("install", "mv node_modules/pkg ../old && mv ../next node_modules/pkg");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    let checked = 0;
    const prefix = a.file("node_modules/pkg/f");
    const stat = Tree.prototype.stat;
    using watch = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
      if (path.startsWith(prefix)) checked++;
      return stat.call(this, path);
    });
    for (let i = 0; i < 200 && !a.op("install").home; i++) {
      const n = a.keeper.gate(false, true, "next");
      await waitFor(() => a.keeper.gated.has(n), 5_000, "package batch", 1);
    }
    expect(a.op("install").home).toBe(true);
    expect(a.has("node_modules/pkg/f15000")).toBe("new\n");
    expect(checked).toBeLessThan(3 * 15_000);
  }, 20_000);

  test.each(["tick", "end", "tracked"])("only wholly ignored large reinstalls can finish before the scan (%s)", async (when) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("prepare", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p node_modules/pkg ../ready/pkg
echo old > node_modules/pkg/old
${when === "tracked" ? "git add -f node_modules/pkg/old" : ""}
for i in $(seq 12000); do echo "$i" > ../ready/pkg/f$i; done`);
    await a.end("prepare");
    await a.gate();
    let checked = 0;
    const prefix = a.file("node_modules/pkg/f");
    const stat = Tree.prototype.stat;
    using watch = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
      if (path.startsWith(prefix) && ++checked === 1) writeFileSync(a.dir + "/go", "");
      return stat.call(this, path);
    });
    a.begin("replace", `set -e
rm -rf node_modules
mv ../ready node_modules
${when === "tick" ? "until test -f ../go; do sleep .01; done" : ""}
echo done > lock`);
    const end = await a.end("replace");
    expect(a.has("lock")).toBe("done\n");
    if (when === "tracked") expect(end).toEqual(OK);
    else {
      expect(end).toEqual({ ...OK, left: "size" });
      expect(a.op("replace").end?.tools).toBe(true);
      expect(checked).toBeLessThan(12_000);
      for (let i = 0; i < 40 && !a.op("replace").home; i++) {
        const next = a.keeper.gate(false, true, "next");
        await waitFor(() => a.keeper.gated.has(next), 5_000);
      }
      expect(a.op("replace").home).toBe(true);
    }
    expect(a.has("node_modules/pkg/old")).toBeUndefined();
    expect(a.has("node_modules/pkg/f12000")).toBe("12000\n");
  }, 20_000);

  test("a command ending during a background scan keeps the whole ignored removal for later", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    const look = Files.prototype.look;
    let crossed = false;
    using scan = spyOn(Files.prototype, "look").mockImplementation(async function (this: Files, ...args) {
      // Exercise a filesystem where the helper can see the removal mid-command.
      this.notices.fuse.clear();
      const ok = await look.apply(this, args);
      if (!args[0] && !crossed && this.get(a.file(last))?.kind === "gone") {
        // The tick has seen the children disappear. Let the command remove
        // their parent and queue its end before the tick decides what to send.
        writeFileSync(a.dir + "/go", "");
        await waitFor(() => !this.running(), 5_000, "removal exited");
        crossed = true;
      }
      return ok;
    });
    a.begin("install", install);
    await a.end("install");
    await a.gate();
    a.begin("remove", `rm -rf ${folder}/pkg; until test -f ../go; do sleep .01; done; rmdir ${folder}`);
    expect(await a.end("remove")).toEqual({ ...OK, left: "size" });
    expect(crossed).toBe(true);
    expect(a.has(last)).toBe("999\n");
    await a.gate();
    expect(a.has(last)).toBeUndefined();
  }, 20_000);

  test("the removal returns before the box takes a single folder deletion, even across a restart", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    const gone: string[] = [];
    let pending = false;
    const watch: Faults = (head, to) => {
      if (head.t === "ready") pending = !!head.tools;
      if (to === 0 && head.t === "lot" && Array.isArray(head.entries)) {
        for (const entry of head.entries) if (entry.kind === "gone") gone.push(entry.path);
      }
      return undefined;
    };
    a.join(watch);
    a.begin("install", install);
    await a.end("install");
    await a.gate();
    expect(a.has(last)).toBe("999\n");
    a.begin("remove", remove + "; echo done > lock");
    expect(await a.end("remove")).toEqual({ ...OK, left: "size" });
    expect(a.op("remove").end?.tools).toBe(true);
    expect(a.op("remove").end).not.toHaveProperty("comparing");
    expect(a.has("lock")).toBe("done\n");
    expect(a.has(last)).toBe("999\n");
    expect(gone).toEqual([]);
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join(watch);
    await waitFor(() => pending, 5_000);
    const n = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n), 5_000);
    expect(gone).toEqual([a.file(folder)]);
    expect(a.op("remove").home).toBe(true);
    expect(a.has(last)).toBeUndefined();
    await alike(a);
  }, 20_000);

  for (const interrupt of [false, true]) {
    test.each(["reinstall in one command", "reinstall in two commands", "remove during install", "edit then read"])(`%s${interrupt ? " across a cut while sending deletions" : ""}`, async (order) => {
      const a = await setup();
      a.keeper = new FakeKeeper(a.record, { tools: true });
      let cut = false;
      a.join((head, to) => {
        if (interrupt && a.op("remove")?.end && to === 0 && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.kind === "gone")) {
          cut = true;
          return "cut";
        }
        return undefined;
      });
      a.begin("install", install);
      await a.end("install");
      if (order === "remove during install") {
        const n = a.keeper.gate(false, true, "next");
        await waitFor(() => a.keeper.gated.has(n), 5_000);
        expect(a.has(last)).toBeUndefined();
      } else await a.gate();
      expect(a.has(folder + "/pkg/f1")).toBe("1\n");
      a.begin("remove", order === "reinstall in one command" ? remove + "; " + reinstall : remove);
      expect(await a.end("remove")).toEqual({ ...OK, left: "size" });
      expect(a.has(folder + "/pkg/f1")).toBe("1\n");
      const duringCut = interrupt && order === "reinstall in two commands";
      if (order === "reinstall in two commands") {
        a.begin("again", duringCut ? `touch ../ready; until test -f ../go; do sleep .01; done; ${reinstall}` : reinstall);
        if (duringCut) await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
        else await a.end("again");
      } else if (order === "edit then read") {
        a.edit({ [a.file("edit")]: "mine" });
        a.begin("read", `test ! -e ${folder} && cat edit > answer`);
        expect(await a.end("read")).toEqual({ ...OK, left: "size" });
        expect(a.has("answer")).toBe("mine");
      }
      if (interrupt) {
        a.keeper.gate(false, true, "next");
        await waitFor(() => cut, 5_000, "cut in a removal");
        if (duringCut) {
          writeFileSync(a.dir + "/go", "");
          await waitFor(() => existsSync(a.file(folder + "/new")), 5_000);
        }
        a.join();
        if (duringCut) await a.end("again");
      } else {
        for (let i = 0; i < 3 && !a.op("remove").home; i++) {
          const n = a.keeper.gate(false, true, "next");
          await waitFor(() => a.keeper.gated.has(n), 5_000);
        }
        expect(a.op("remove").home).toBe(true);
      }
      await alike(a);
      expect(a.has(folder + "/pkg/f1")).toBeUndefined();
      expect(a.has(last)).toBe(order.startsWith("reinstall") ? "replacement\n" : undefined);
    }, 20_000);
  }

  test("only large wholly ignored removals wait, and a sleep gate takes those too", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    const immediate = ["vendor", "target", ".cache", "venv", ".gradle", ".venv"];
    a.begin("make", `set -e
git init -q
printf 'node_modules/\\nvendor/*\\n!vendor/keep/\\ntarget/\\n.cache/\\n.gradle/\\n.venv/\\n' > .gitignore
echo tracked > .venv; git add -f .venv; rm .venv
for d in node_modules vendor target .cache venv .venv; do
  mkdir "$d"
  for i in $(seq 260); do echo old > "$d/f$i"; done
done
git add -f target/f1
git init -q .cache/nested
mkdir .gradle; echo old > .gradle/f1`);
    expect(await a.end("make")).toMatchObject(OK);
    await a.gate();
    for (const d of immediate) expect(a.has(d + "/f1")).toBe("old\n");
    a.begin("remove", "rm -rf node_modules " + immediate.join(" "));
    expect(await a.end("remove")).toEqual({ ...OK, left: "size" });
    for (const d of immediate) expect({ d, file: a.has(d + "/f1") }).toEqual({ d, file: undefined });
    expect(a.has("node_modules/f1")).toBe("old\n");
    const n = a.keeper.gate(true, true);
    await waitFor(() => a.keeper.gated.has(n), 5_000);
    expect(a.has("node_modules/f1")).toBeUndefined();
    expect(a.op("remove").home).toBe(true);
  }, 15_000);

  test.each([last, folder])("refusing a stale edit to %s sends the whole removal and allows fresh edits", async (stale) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    await a.end("install");
    await a.gate();
    a.begin("remove", remove);
    await a.end("remove");
    a.edit({ [a.file("elsewhere")]: "kept" });
    a.edit({ [a.file(stale)]: "edited" });
    await waitFor(() => a.record.refused.size > 0 && a.has(stale) === undefined, 5_000);
    const fresh = folder + (stale === last ? "/pkg/f1" : "/pkg/brand-new");
    a.edit({ [a.file(fresh)]: "fresh" });
    await waitFor(() => a.record.us === a.record.lot, 5_000);
    expect([...a.record.refused.values()]).toEqual([[a.file(stale)]]);
    expect(a.read(fresh)).toBe("fresh");
    expect(a.read("elsewhere")).toBe("kept");
    expect(a.has(last)).toBeUndefined();
    await alike(a);
  }, 15_000);

  test.each([null, "file"])("a box change covering an unseen removal allows recreation after reconnect (%s)", async (replacement) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let cut = false;
    a.join((head, to) => {
      if (to === 0 && head.t === "lot" && a.op("remove")) {
        cut = true;
        return "cut";
      }
      return undefined;
    });
    a.begin("install", install);
    await a.end("install");
    await a.gate();
    a.begin("remove", remove);
    await waitFor(() => cut && !existsSync(a.file(folder)), 5_000);
    a.edit({ [a.file("packages/a")]: replacement });
    a.join();
    await a.end("remove");
    await waitFor(() => a.record.us === a.record.lot, 5_000);
    a.edit({ [a.file(last)]: "recreated" });
    await waitFor(() => a.record.us === a.record.lot, 5_000);
    expect(a.record.refused.size).toBe(0);
    expect(a.read(last)).toBe("recreated");
    await alike(a);
  }, 15_000);

  test.each(["rm -rf packages/a", `echo file > ${folder}`])("a pending removal goes with the change that covers it: %s", async (change) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    await a.end("install");
    await a.gate();
    a.begin("remove", remove);
    expect(await a.end("remove")).toEqual({ ...OK, left: "size" });
    a.begin("cover", change);
    expect(await a.end("cover")).toEqual(OK);
    expect(a.has(last)).toBeUndefined();
    expect(a.op("remove").home).toBe(true);
    await alike(a);
  }, 15_000);

  test("a keeper that does not ask for it still has every file at the end", async () => {
    const a = await setup();
    a.join();
    a.begin("install", install);
    expect(await a.end("install")).toEqual(OK);
    expect(a.has(last)).toBe("999\n");
    a.begin("remove", remove);
    expect(await a.end("remove")).toEqual(OK);
    expect(a.has(last)).toBeUndefined();
  });

  test("edits and consecutive commands pass the install, even across a new keeper and process", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(a.op("install").end?.tools).toBe(true);
    expect(a.has("package-lock.json")).toBe("lock\n");
    expect(a.has(last)).toBeUndefined();
    const next = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(next), 5_000);
    expect(a.has("packages/a/node_modules/pkg/f1")).toBe("1\n");
    expect(a.has(last)).toBeUndefined();
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.edit({ [a.file("edit")]: "new" });
    a.begin("read", `cat edit ${last} > answer`);
    await a.end("read");
    expect(a.has("answer")).toBe("new999\n");
    a.begin("again", "cp answer another");
    await a.end("again");
    expect(a.has("another")).toBe("new999\n");
    expect(a.has(last)).toBeUndefined();
    // A new edit of the same file cannot silently replace a version the keeper has never seen.
    a.edit({ [a.file(last)]: "other" });
    await a.gate();
    expect(a.record.refused.size).toBe(1);
    expect(a.read(last)).toBe("999\n");
    expect(a.has(last)).toBe("999\n");
    expect(a.ran()).toEqual(["install", "read", "again"]);
  }, 20_000);

  test.each(["git add -f " + last, "rm .gitignore", "rm -rf .git", "git init -q packages/a/node_modules/pkg"])("rechecks the whole directory at the next end after %s", async (change) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    await a.end("install");
    expect(a.has(last)).toBeUndefined();
    a.begin("change", change);
    expect(await a.end("change")).toEqual(OK);
    expect(a.has(last)).toBe("999\n");
    expect(a.has("packages/a/node_modules/pkg/f1")).toBe("1\n");
  });
  test("a last file that exceeds the return limit still refuses an edit or a deletion", async () => {
    const a = await setup({ returnBytes: 1 << 20 });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", "git init -q; echo target/ > .gitignore; mkdir target; truncate -s 2M target/big");
    await a.end("install");
    expect(a.op("install").end?.tools).toBe(true);
    const n = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n), 5_000);
    expect(a.has("target/big")).toBeUndefined();
    for (const [path, data] of [["target/big", "edit"], ["target", null]] as const) {
      const before = a.record.refused.size;
      a.edit({ [a.file(path)]: data });
      await a.gate();
      expect(a.record.refused.size).toBe(before + 1);
      expect(statSync(a.file("target/big")).size).toBe(2 << 20);
      expect(a.op("install").home).toBe(false);
    }
    a.begin("smaller", "echo small > target/big");
    await a.end("smaller");
    expect(a.has("target/big")).toBe("small\n");
    expect(a.op("install").home).toBe(true);
  });

  test("a refused folder deletion leaves the deferred contents for later lots", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    await a.end("install");
    a.edit({ [a.file("packages/a/node_modules")]: null });
    await waitFor(() => a.record.refused.size > 0, 5_000);
    a.begin("small", "echo mine > edit");
    await a.end("small");
    expect(a.has("edit")).toBe("mine\n");
    expect(a.has(last)).toBeUndefined();
    await a.gate();
    expect(a.has(last)).toBe("999\n");
  });

  test("a refused deletion restores a tracked file while a command still writes beside it", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("init", "git init -q; mkdir vendor; echo important > vendor/tracked.go; git add vendor/tracked.go");
    await a.end("init");
    expect(a.has("vendor/tracked.go")).toBe("important\n");
    a.begin("work", "echo tmp > vendor/tmp; until test -f ../go; do sleep .01; done");
    await waitFor(() => existsSync(a.file("vendor/tmp")), 3_000);
    a.edit({ [a.file("vendor")]: null });
    a.begin("after", "ls vendor");
    expect((await a.end("after")).result.how).toBe("not run");
    expect(a.record.refused.size).toBe(1);
    expect(a.has("vendor/tracked.go")).toBe("important\n");
    writeFileSync(a.dir + "/go", "");
    await a.end("work");
  });

  test.each(["vendor/*", "vendor/*/", "vendor/**/", "*\\n!vendor/"])("visible files go with the command on install and removal under %s", async (rule) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", `git init -q; printf '${rule}\\n!vendor/keep/\\n!vendor/keep/code\\n' > .gitignore; mkdir -p vendor/keep vendor/cache; truncate -s 2M vendor/cache/big; echo mine > vendor/keep/code`);
    expect(await a.end("install")).toEqual(OK);
    expect(a.has("vendor/keep/code")).toBe("mine\n");
    a.begin("remove", "rm -rf vendor");
    expect(await a.end("remove")).toEqual(OK);
    expect(a.has("vendor/keep/code")).toBeUndefined();
  });

  test("a background install announces pending files after the end and again after a restart", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let announced: boolean | undefined;
    a.join((head) => {
      if (head.t === "home" && head.tools) announced = a.record.own >= Number(head.lot);
      return undefined;
    });
    a.begin("bg", "git init -q; echo node_modules/ > .gitignore; (until test -f ../go; do sleep .01; done; mkdir node_modules; truncate -s 2M node_modules/big; echo lock > lock) &");
    expect(await a.end("bg")).toEqual({ ...OK, left: "running" });
    expect(a.op("bg").end?.tools).toBeUndefined();
    writeFileSync(a.dir + "/go", "");
    await waitFor(() => announced !== undefined, 4_000, "the background install");
    expect(announced).toBe(true);
    expect(a.op("bg").home).toBe(false);
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let ready = false;
    a.join((head) => {
      if (head.t === "ready") ready = !!head.tools;
      return undefined;
    });
    await waitFor(() => ready, 2_000);
    const n = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n) && a.op("bg").home, 5_000);
    expect(a.has("node_modules/big")?.length).toBe(2 << 20);
  }, 15_000);

  test("a neighbour ends during a slow install transfer", async () => {
    const a = await setup();
    const [keeper, computer] = link();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let sending = false;
    a.place.join({ ...computer, async send(bytes) {
      if (bytes.length > 100_000) {
        sending = true;
        await Bun.sleep(bytes.length / 1_500);
      }
      computer.send(bytes);
    } });
    a.keeper.join(keeper);
    // 10 MiB over a 1.5 MB/s link takes over six seconds. One lot takes under one.
    a.begin("install", "git init -q; echo node_modules/ > .gitignore; mkdir node_modules; head -c 10M /dev/urandom | split -b 1024 -a 4 - node_modules/pkg; date +%s%3N > ../ended");
    await a.end("install", 20_000);
    expect(Date.now() - Number(readFileSync(a.dir + "/ended", "utf8"))).toBeLessThan(5_000);
    // The first batches can still be comparing files. Start the neighbour
    // during the first batch that actually transfers bytes.
    let n: number;
    do {
      n = a.keeper.gate(false, true, "next");
      await waitFor(() => sending || a.keeper.gated.has(n), 5_000);
    } while (!sending);
    expect(a.keeper.gated.has(n)).toBe(false);
    a.begin("small", "echo mine > edit; date +%s%3N > ../small");
    await a.end("small");
    expect(Date.now() - Number(readFileSync(a.dir + "/small", "utf8"))).toBeLessThan(2_000);
    expect(a.has("edit")).toBe("mine\n");
    expect(a.keeper.gated.has(n)).toBe(true);
    expect(a.op("install").home).toBe(false);
  }, 30_000);
});

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, setup, useCgroup } from "./managed_hands_kit.ts";

const install = `git init -q
echo node_modules/ > .gitignore
mkdir -p packages/a/node_modules/pkg
cd packages/a/node_modules/pkg
for i in $(seq 2500); do echo "$i" > f$i; done
cd ../../../..
echo lock > package-lock.json`;
const last = "packages/a/node_modules/pkg/f999";

describe.skipIf(!useCgroup())("ignored tool folders on a computer", () => {
  test("a keeper that does not ask for it still has every file at the end", async () => {
    const a = await setup();
    a.join();
    a.begin("install", install);
    expect(await a.end("install")).toEqual(OK);
    expect(a.has(last)).toBe("999\n");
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

  test("a directory with ignored children and an exception is not wholly ignored", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", "git init -q; printf 'vendor/*\\n!vendor/keep/\\n' > .gitignore; mkdir -p vendor/keep; truncate -s 2M vendor/big; echo mine > vendor/keep/code");
    expect(await a.end("install")).toEqual(OK);
    expect(a.has("vendor/keep/code")).toBe("mine\n");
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
    const n = a.keeper.gate(false, true, "next");
    await waitFor(() => sending, 5_000);
    expect(a.keeper.gated.has(n)).toBe(false);
    a.begin("small", "echo mine > edit; date +%s%3N > ../small");
    await a.end("small");
    expect(Date.now() - Number(readFileSync(a.dir + "/small", "utf8"))).toBeLessThan(2_000);
    expect(a.has("edit")).toBe("mine\n");
    expect(a.keeper.gated.has(n)).toBe(true);
    expect(a.op("install").home).toBe(false);
  }, 30_000);
});

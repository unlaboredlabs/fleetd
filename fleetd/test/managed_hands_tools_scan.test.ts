// How ignored tool folders are scanned and sent in the background, batch by batch.
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { CHECKOUTS_MOST } from "../src/shared/managed/parts.ts";
import { Reader } from "../src/shared/managed/wire.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, setup, useCgroup } from "./managed_hands_kit.ts";
import { writer } from "./managed_hands_tools_kit.ts";

describe.skipIf(!useCgroup())("ignored tool folders on a computer", () => {
  test("a growing database gets through every minute despite a short command every five seconds", async () => {
    const a = await writer(false);
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    const [keeper, computer] = link();
    const reader = new Reader(keeperward);
    let started = 0, elapsed = 0;
    const saved: number[] = [];
    const ended = spyOn(State.prototype, "ended");
    a.place.join({
      ...computer,
      async send(bytes) {
        const { message } = reader.push(bytes)[0]!;
        if (message.t === "lot" && message.entries.some((e) => e.path.endsWith("/db"))) {
          if (message.last) saved.push(elapsed);
          else {
            // Keep the first piece on the wire until the short command has ended locally.
            const op = "append" + started++;
            await waitFor(() => ended.mock.calls.some(([end]) => end.op === op), 3_000, op);
          }
        }
        computer.send(bytes);
      },
    });
    a.keeper.join(keeper);
    a.begin("watch", "git init -q; echo out/ > .gitignore; mkdir out; truncate -s 9M out/db; touch ../ready; sleep 60");
    await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
    a.begin("first", "true");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    const now = performance.now.bind(performance);
    const clock = spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    try {
      for (let i = 0; i <= 25; i++) {
        elapsed = i * 5_000;
        const next = a.keeper.gate(false, true, "next");
        await waitFor(() => started > i, 3_000, "the first piece");
        const op = "append" + i;
        a.begin(op, "printf x >> out/db");
        expect(await a.end(op)).toEqual({ ...OK, left: "size" });
        await waitFor(() => a.keeper.gated.has(next), 3_000);
      }
    } finally {
      clock.mockRestore();
      ended.mockRestore();
    }
    expect(saved).toEqual([60_000, 125_000]);
    expect(a.has("out/db")?.length).toBe((9 << 20) + 25);
  }, 30_000);

  test("a paused test directory on FUSE resumes for a forced add and a small sibling goes first", async () => {
    const a = await writer(true);
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    let pending = false;
    a.join((head) => {
      if (head.t === "home" && head.tools) pending = true;
      return undefined;
    });
    a.begin("watch", "git init -q; printf 'out/\\nsmall/\\n' > .gitignore; mkdir out small; echo saved > small/value; truncate -s 2M out/db; sleep 60");
    await waitFor(() => pending, 5_000);
    a.begin("first", "true");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect(a.has("small/value")).toBe("saved\n");
    expect(a.has("out/db")).toBeUndefined();
    a.begin("force", "echo tracked > out/src && git add -f out/src");
    expect(await a.end("force")).toEqual(OK);
    expect(a.has("out/src")).toBe("tracked\n");
    expect(a.has("out/db")?.length).toBe(2 << 20);
  }, 15_000);

  test("permission changes on tracked files need no content budget", async () => {
    const a = await setup({ workMost: CHECKOUTS_MOST, returnBytes: 3 << 20 });
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    const sent: unknown[] = [];
    a.join((head, to) => {
      if (to === 0 && head.t === "lot" && Array.isArray(head.entries)) {
        for (const e of head.entries) if (e.path.endsWith(".bin")) sent.push([e.kind, e.mode, e.size]);
      }
      return undefined;
    });
    a.begin("make", "git init -q; mkdir src; truncate -s 2M src/a.bin; git add src/a.bin");
    await a.end("make");
    a.begin("more", "truncate -s 2M src/b.bin; git add src/b.bin");
    await a.end("more");
    sent.length = 0;
    a.begin("mode", "chmod 755 src/*.bin");
    expect(await a.end("mode")).toEqual(OK);
    expect(sent).toEqual([["same", 0o755, 0], ["same", 0o755, 0]]);
  });

  test("steady small writes to ignored folders wait for the keeper to request a batch", async () => {
    const a = await setup({ workMost: CHECKOUTS_MOST, returnBytes: Infinity });
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    a.join();
    a.begin("watch", `git init -q
printf 'scratch/\nnode_modules/\n' > .gitignore
mkdir -p packages/a/scratch packages/a/node_modules
for n in $(seq 10); do
  truncate -s 500K packages/a/scratch/$n.db packages/a/node_modules/$n.db
  sleep .12
done
touch ../ready; sleep 60`);
    await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
    a.begin("short", "echo new > result");
    expect(await a.end("short", 5_000)).toEqual({ ...OK, left: "size" });
    expect(a.has("result")).toBe("new\n");
    for (const folder of ["scratch", "node_modules"]) expect(a.has(`packages/a/${folder}/1.db`)?.length).toBeUndefined();
  }, 10_000);

  test("a watcher lets ignored changes follow, protects edits and saves the rest at its own exit", async () => {
    const a = await writer(false);
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    a.join();
    a.begin("watch", `set -e
git init -q
printf 'scratch/\\nsmall/\\ntracked/\\nnested/\\n.env\\n' > .gitignore
mkdir -p scratch/a scratch/b small tracked nested
git init -q nested/repo
echo saved > tracked/file
git add -f tracked/file
truncate -s 600K scratch/a/one scratch/b/two
truncate -s 2M .env tracked/db nested/db
echo small > small/one
echo command > scratch/version
touch ../ready
until test -f ../go; do sleep .01; done`);
    await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
    a.begin("short", "mkdir -p src; echo code > src/new; truncate -s 10M src/large tracked/file");
    expect(await a.end("short")).toEqual({ ...OK, left: "size" });
    expect(a.has("src/new")).toBe("code\n");
    for (const file of ["src/large", "tracked/file"]) expect(a.has(file)?.length).toBe(10 << 20);
    expect(a.has("small/one")).toBe("small\n");
    for (const file of [".env", "tracked/db", "nested/db"]) expect(a.has(file)?.length).toBe(2 << 20);
    expect(a.has("scratch/version")).toBeUndefined();
    a.edit({ [a.file("scratch/version")]: "stale", [a.file("scratch/program")]: "mine" });
    await waitFor(() => a.record.us === a.record.lot, 5_000);
    expect([...a.record.refused.values()]).toEqual([[a.file("scratch/version")]]);
    expect(a.read("scratch/program")).toBe("mine");
    expect(a.read("scratch/version")).toBe("command\n");
    const next = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(next), 5_000);
    expect(a.has("scratch/a/one")?.length).toBe(600 << 10);
    a.begin("more", "truncate -s 2M scratch/last");
    await a.end("more");
    expect(a.has("scratch/last")).toBeUndefined();
    writeFileSync(a.dir + "/go", "");
    expect(await a.end("watch")).toEqual(OK);
    expect(a.has("scratch/last")?.length).toBe(2 << 20);
    expect(a.has("scratch/program")).toBe("mine");
    expect(a.has("scratch/version")).toBe("command\n");
  }, 20_000);

  for (const edit of [false, true]) test(`a watcher starts a background copy without any command ending (unrelated edit: ${edit})`, async () => {
    const a = await writer(false);
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    let pending = false;
    a.join((head) => {
      if (head.t === "home" && head.tools) pending = true;
      return undefined;
    });
    a.begin("watch", "git init -q; echo out/ > .gitignore; mkdir out; truncate -s 2M out/db; touch ../ready; sleep 60");
    await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
    if (edit) {
      a.edit({ [a.file("readme")]: "edit" });
      await waitFor(() => a.record.us === a.record.lot, 5_000);
    }
    await waitFor(() => pending, 5_000);
    expect(a.has("out/db")).toBeUndefined();
    const next = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(next), 5_000);
    expect(a.has("out/db")?.length).toBe(2 << 20);
    expect(a.op("watch").end).toBeUndefined();
  }, 15_000);

  test("a keeper that only knows about packages waits for other ignored folders even during a build", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("build", "touch ../ready; sleep 60");
    await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
    a.begin("other", "git init -q; echo scratch/ > .gitignore; mkdir scratch; truncate -s 2M scratch/db");
    expect(await a.end("other")).toEqual(OK);
    expect(a.has("scratch/db")?.length).toBe(2 << 20);
  });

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
});

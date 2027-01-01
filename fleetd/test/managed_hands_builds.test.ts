import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, truncateSync, utimesSync } from "node:fs";
import { COMPUTER_STAYS } from "../src/managed/hands/computer.ts";
import * as tools from "../src/managed/hands/tools.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { done, OK, setup, useCgroup } from "./managed_hands_kit.ts";

const init = `set -e
git init -q --template=
printf 'target/\\nnode_modules/\\nout*/\\n.env\\n' > .gitignore`;
const small = { bytes: 40_000, things: 100 };
const computer = () => setup({ workMost: small, stays: COMPUTER_STAYS });

describe.skipIf(!useCgroup())("ignored build folders on the computer", () => {
  test.each([false, true])("a large build stays until it shrinks and a smaller install goes along (tools %p)", async (tools) => {
    const a = await computer();
    a.keeper = new FakeKeeper(a.record, { tools });
    a.join();
    a.begin("install", `${init}
mkdir -p packages/a/node_modules/pkg target/debug
echo old > target/debug/keep
truncate -s 28000 packages/a/node_modules/pkg/a`);
    expect(await a.end("install")).toEqual(OK);
    expect(a.has("target/debug/keep")).toBe("old\n");
    expect(a.has("packages/a/node_modules/pkg/a")).toHaveLength(28_000);

    a.begin("build", "echo new > target/debug/keep; truncate -s 36000 target/debug/big; echo done > lock");
    expect(await a.end("build")).toEqual(OK);
    expect(a.op("build").end?.stays).toEqual([a.file("target")]);
    expect(a.record.output("build")[1]).toContain("stay on the computer");
    expect(a.record.output("build")[1]).toContain("lost");
    expect(a.record.output("build")[1]).toContain(a.file("target"));
    expect(a.has("lock")).toBe("done\n");
    expect(a.has("target/debug/keep")).toBeUndefined();
    expect(a.has("packages/a/node_modules/pkg/a")).toHaveLength(28_000);
    expect(a.read("target/debug/keep")).toBe("new\n");
    await a.gate();
    expect(a.copy.tree().some(([path]) => path.startsWith("target"))).toBeFalse();

    a.begin("same", "true");
    await a.end("same");
    expect(a.op("same").end?.stays).toEqual([a.file("target")]);
    expect(a.record.output("same")[1]).toBe("");
    a.begin("shrink", "rm target/debug/big");
    await a.end("shrink");
    expect(a.op("shrink").end?.stays).toBeUndefined();
    expect(a.has("target/debug/keep")).toBe("new\n");
  });

  test("counts the rest of the checkout and many small folders together, largest first", async () => {
    const a = await computer();
    a.join();
    a.begin("several", `${init}
mkdir -p out1 out2 pkg/out3
truncate -s 15000 out1/a
truncate -s 11000 out2/b
truncate -s 12000 pkg/out3/c
truncate -s 14000 source`);
    await a.end("several");
    expect(a.op("several").end?.stays).toEqual([a.file("out1")]);
    expect(a.has("out1/a")).toBeUndefined();
    expect(a.has("out2/b")).toHaveLength(11_000);
    expect(a.has("pkg/out3/c")).toHaveLength(12_000);
    a.begin("remove", "rm source");
    await a.end("remove");
    expect(a.has("out1/a")).toHaveLength(15_000);
  });

  test("counts entries too, without dropping tracked files, Git, nested checkouts, new work or root files", async () => {
    const a = await computer();
    a.join();
    a.begin("many", `${init}
mkdir -p target out1 out2/.git src node_modules
echo installed > node_modules/pkg
echo tracked > target/keep
git add -f target/keep
echo new > src/new
echo config > .env
echo nested > out2/.git/data
for i in $(seq 100); do touch out1/$i; done`);
    expect(await a.end("many")).toEqual(OK);
    expect(a.op("many").end?.stays).toEqual([a.file("out1")]);
    expect(a.has("out1/1")).toBeUndefined();
    expect(a.has("target/keep")).toBe("tracked\n");
    expect(a.has("node_modules/pkg")).toBe("installed\n");
    expect(a.has(".git/index")).toBeDefined();
    expect(a.has("out2/.git/data")).toBe("nested\n");
    expect(a.has("src/new")).toBe("new\n");
    expect(a.has(".env")).toBe("config\n");
    a.begin("track", "git add -f out1/1");
    await a.end("track");
    expect(a.op("track").end?.stays).toEqual([a.file("node_modules")]);
    expect(a.has("out1/1")).toBe("");
    expect(a.has("out1/100")).toBe("");
  });

  test("even while running, no oversized content streams out or escapes in a later tools batch", async () => {
    const a = await computer();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    const sent: string[] = [];
    a.join((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries)) {
        for (const e of head.entries) if (e.kind === "file" && e.size >= small.bytes) sent.push(e.path);
      }
      return undefined;
    });
    a.begin("build", `${init}
mkdir -p out-custom target
truncate -s 80000 out-custom/big
truncate -s 1100000 target/big
echo ready > marker
sleep 0.8`);
    await a.end("build");
    await a.gate();
    expect(sent).toEqual([]);
    expect(a.op("build").end?.stays).toEqual(["out-custom", "target"].map(a.file));
    expect(a.has("marker")).toBe("ready\n");
    a.begin("rules", "rm .gitignore");
    await a.end("rules");
    await a.gate();
    expect(a.has("out-custom/big")).toHaveLength(80_000);
    expect(a.has("target/big")).toHaveLength(1_100_000);
  });

  test("more stayed folders than the message holds are covered by their common parent", async () => {
    const a = await computer();
    a.join();
    a.begin("many", `${init}
mkdir pkg
for i in $(seq 55); do mkdir pkg/out$i; truncate -s 41000 pkg/out$i/b; done`);
    await a.end("many");
    expect(a.op("many").end?.stays).toEqual([a.file("pkg")]);
    expect(a.has("pkg/out55/b")).toBeUndefined();
  });

  test("if a build grows between the scan and the read, its new bytes wait for another decision", async () => {
    const a = await computer();
    const open = Tree.prototype.open;
    let grew = false;
    const spy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (!grew && path === a.file("target/file")) {
        grew = true;
        truncateSync(path, 50_000);
      }
      return open.call(this, path);
    });
    done.push(() => spy.mockRestore());
    let sent = false;
    a.join((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.size >= 50_000)) sent = true;
      return undefined;
    });
    a.begin("race", `${init}
mkdir target; echo a > target/file`);
    await a.end("race");
    await a.gate();
    expect(grew).toBeTrue();
    expect(sent).toBeFalse();
    expect(a.has("target/file")).toBeUndefined();
  });

  test.each(["append", "touch"])("a reconnect delivers the file before command success after a late %s", async (change) => {
    const a = await computer();
    const log = a.file("log");
    const open = Tree.prototype.open;
    let changed = false;
    using spy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (!changed && path === log) {
        changed = true;
        if (change === "append") appendFileSync(log, "more");
        else utimesSync(log, 1000, 1000);
      }
      return open.call(this, path);
    });
    let cut = false;
    a.join((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.path === log)) {
        cut = true;
        return "cut";
      }
      return undefined;
    });
    a.begin("write", "printf abc > log");
    await waitFor(() => cut, 5_000, "cut before the file was saved");
    a.keeper = new FakeKeeper(a.record);
    a.join();
    expect(await a.end("write")).toEqual(OK);
    expect(a.has("log")).toStartWith("abc");
    expect(a.ran()).toEqual(["write"]);
  });

  async function temporary(faults?: Parameters<typeof link>[0]) {
    const a = await computer();
    await a.place.close();
    const tmp = a.dir + "/tmp";
    mkdirSync(tmp);
    await a.open({ state: a.dir + "/other", files: [{ path: a.work, dir: a.work }, { path: "/tmp", dir: tmp }], part: small });
    a.keeper = new FakeKeeper(a.record, { also: ["/tmp"] });
    const [keeper, place] = link(faults);
    a.place.join(place);
    a.keeper.join(keeper);
    return a;
  }

  test("temporary files still waiting for their own limit never evict a saved install during a command", async () => {
    const entries: string[] = [];
    const a = await temporary((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries)) {
        for (const e of head.entries) if (e.path.endsWith("/target")) entries.push(e.kind);
      }
      return undefined;
    });
    a.begin("install", `${init}
mkdir target; truncate -s 25000 target/keep`);
    await a.end("install");
    entries.length = 0;
    a.begin("tmp", "truncate -s 50000 ../tmp/big; sleep .8");
    await a.end("tmp");
    expect(a.op("tmp").end?.stays).toEqual(["/tmp/big"]);
    expect(entries).toEqual([]);
  });

  test("touching a saved temporary file never makes room for a stayed build during a command", async () => {
    const sent: string[] = [];
    const a = await temporary((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries)) {
        for (const e of head.entries) if (e.path.endsWith("/target/b")) sent.push(e.kind);
      }
      return undefined;
    });
    a.begin("build", `${init}
mkdir target; truncate -s 30000 target/b
truncate -s 15000 ../tmp/small`);
    await a.end("build");
    expect(a.op("build").end?.stays).toEqual([a.file("target")]);
    expect(a.record.text("/tmp/small")).toHaveLength(15_000);
    a.begin("touch", "touch -t 202001010000 ../tmp/small; sleep .8");
    await a.end("touch");
    expect(a.op("touch").end?.stays).toEqual([a.file("target")]);
    expect(sent).toEqual([]);
  });

  test("the list of stayed paths covers both work and temporary folders when full", async () => {
    const a = await temporary();
    a.begin("many", `${init}
for i in $(seq 50); do mkdir out$i; truncate -s 50000 out$i/b; done
truncate -s 50000 ../tmp/big`);
    await a.end("many");
    expect(a.op("many").end?.stays).toEqual([a.work, "/tmp/big"]);
  });

  test("what goes along of /tmp counts against the same total, what stays there doesn't", async () => {
    const a = await temporary();
    a.begin("two", `${init}
mkdir target; truncate -s 30000 target/b
truncate -s 15000 ../tmp/small
truncate -s 50000 ../tmp/big`);
    await a.end("two");
    expect(a.op("two").end?.stays).toContain(a.file("target"));
    expect(a.op("two").end?.stays).toContain("/tmp/big");
    expect(a.record.text("/tmp/small")).toHaveLength(15_000);
    a.begin("less", "rm ../tmp/small");
    await a.end("less");
    expect(a.has("target/b")).toHaveLength(30_000);
    expect(a.op("less").end?.stays).toEqual(["/tmp/big"]);
  });

  test("Git never has to check every directory inside an ignored install", async () => {
    const a = await computer();
    using git = spyOn(tools, "ignored");
    a.join();
    a.begin("make", `${init}
mkdir -p src node_modules/a/b/c node_modules/d/e
echo tracked > src/a; git add src/a
truncate -s 50000 node_modules/a/b/c/big`);
    await a.end("make");
    expect(a.op("make").end?.stays).toEqual([a.file("node_modules")]);
    const checked = git.mock.calls.flatMap(([, , paths]) => paths);
    expect(checked).toContain(a.file("node_modules"));
    expect(checked.some((path) => path.startsWith(a.file("node_modules") + "/"))).toBeFalse();
  });

  test.each(["dir", "out-dir"])("a Git warning about a symlinked ignore file in sub/%s does not hold back tracked edits", async (dir) => {
    const a = await computer();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("build", `${init}
mkdir -p target sub/${dir} src
echo original > src/a; git add src/a
ln -s ../.gitignore sub/.gitignore; git add -f sub/.gitignore
truncate -s 50000 target/big; echo hello > src/a`);
    expect(await a.end("build")).toEqual(OK);
    expect(a.op("build").end?.stays).toEqual([a.file("target")]);
    expect(a.has("src/a")).toBe("hello\n");
    const gate = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(gate), 5_000);
    expect(a.keeper.gatedIncomplete.get(gate)).toBeFalse();
  });

  test("a failed Git check releases neither a stayed folder nor new output, and a later check retries", async () => {
    const a = await computer();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("build", `${init}
mkdir out; truncate -s 50000 out/a`);
    await a.end("build");
    expect(a.op("build").end?.stays).toEqual([a.file("out")]);
    a.begin("fail", "echo broken > .git/index; mkdir target src; truncate -s 50000 target/b; echo mine > src/c");
    await a.end("fail");
    expect(a.has("out/a")).toBeUndefined();
    expect(a.has("target/b")).toBeUndefined();
    expect(a.op("fail").end?.left).toBe("size");
    a.begin("again", "rm .git/index");
    await a.end("again");
    await a.gate();
    expect(a.op("again").end?.stays).toEqual(["out", "target"].map(a.file));
    expect(a.has("src/c")).toBe("mine\n");
    expect(a.has("target/b")).toBeUndefined();
  });

  test("a skipped file restored to its original empty size and time still sends its bytes", async () => {
    const a = await computer();
    const open = Tree.prototype.open;
    const paths = ["empty", ".git/empty", "src/empty"];
    const grow = new Set(paths.map(a.file));
    using spy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (grow.delete(path)) truncateSync(path, 100);
      return open.call(this, path);
    });
    a.join();
    const empty = "truncate -s 0 empty .git/empty src/empty; touch -t 202001010000 empty .git/empty src/empty";
    a.begin("create", `${init}
mkdir src; ${empty}`);
    await a.end("create");
    expect(grow.size).toBe(0);
    a.begin("reset", empty);
    await a.end("reset");
    for (const path of paths) expect(a.has(path)).toBe("");
  });

  test("a refused edit immediately returns the computer's subdirectory file even while idle", async () => {
    const a = await computer();
    a.join();
    a.edit({ [a.file("src/a")]: "initial" });
    await a.gate();
    const before = a.record.own;
    a.write("src/a", "computer");
    a.edit({ [a.file("src/a")]: "box" });
    await waitFor(() => a.record.refused.size > 0 && a.record.own > before, 5_000);
    expect(a.has("src/a")).toBe("computer");
  });

  test("stayed folders need neither hashes before sleep nor content reads or tool batches after a cold wake", async () => {
    const a = await computer();
    const rested = a.dir + "/commands-rested";
    await a.place.close();
    await a.open({ rested });
    const [keeper, place] = link();
    a.place.join(place);
    a.keeper.join(keeper);
    a.begin("make", `${init}
mkdir out target; echo sent > out/first`);
    await a.end("make");
    a.begin("grow", "truncate -s 1100000 target/big out/big");
    await a.end("grow");
    await a.gate();
    const open = Tree.prototype.open;
    const reads: string[] = [];
    using spy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (path.startsWith(a.file("out") + "/") || path.startsWith(a.file("target") + "/")) reads.push(path);
      return open.call(this, path);
    });
    keeper.close();
    await waitFor(() => existsSync(rested), 10_000);
    await a.place.close();
    const db = new Database(a.options.state + "/state.sqlite");
    db.run("UPDATE meta SET kernel = 'before'");
    db.close();
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let pending = false;
    a.join((head) => {
      if (head.t === "ready") pending = !!head.tools;
      return undefined;
    });
    await a.gate();
    expect({ reads, pending }).toEqual({ reads: [], pending: false });
  }, 20_000);

  test("a kill as the removal crosses the link replays it and keeps the computer's files", async () => {
    const a = await computer();
    await a.place.close();
    const helper = await a.helper();
    let killed = false;
    a.join((head, to) => {
      if (!to && head.t === "lot" && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file("target") && e.kind === "gone")) {
        killed = true;
        helper.kill("SIGKILL");
        return "cut";
      }
      return undefined;
    });
    a.begin("small", `${init}
mkdir target; echo before > target/old`);
    await a.end("small");
    expect(a.has("target/old")).toBe("before\n");
    a.begin("grow", "truncate -s 50000 target/build; sleep 1");
    await waitFor(() => killed || !!a.op("grow").end, 5_000);
    expect(killed).toBeTrue();
    await helper.exited;
    expect(a.has("target/old")).toBe("before\n");
    await a.helper();
    a.join();
    await a.end("grow");
    await a.gate();
    expect(a.has("target/old")).toBeUndefined();
    expect(a.has("target/build")).toBeUndefined();
    expect(a.op("grow").end?.stays).toEqual([a.file("target")]);
    expect(a.record.output("grow")[1]).toContain("lost");
    expect(a.ran()).toEqual(["small", "grow"]);
    a.begin("clean", "rm target/build");
    await a.end("clean");
    expect(a.has("target/old")).toBe("before\n");
  }, 15_000);
});

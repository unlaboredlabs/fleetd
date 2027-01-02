import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { Place } from "../src/managed/hands/place.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { answer, type Entry } from "../src/shared/managed/files.ts";
import { type End, keeperward, type Placeward } from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { link } from "./fake-managed.ts";
import { tree } from "./hands-copy.ts";
import { tempHome, waitFor } from "./helpers.ts";
import { done, OK, useCgroup, setup } from "./managed_hands_kit.ts";

describe.skipIf(!useCgroup())("a place where commands run", () => {
  test("the end of a command that wasn't run comes after all of the files that are the reason", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "0" });
    // More than one message, and the file it is about in the last of them.
    at.begin("1.1", "head -c 20000000 /dev/zero > a; echo there >> a; echo > ok; sleep 60 & wait");
    await at.dropThrough("ok");
    at.keeper.edit({ [at.file("a")]: "here" });
    await waitFor(() => at.record.refused.size > 0, 5_000, "the refusal");
    let before: number | undefined;
    at.begin("2.1", "cat a", { edits: { after: 1, to: at.record.lot } });
    at.join((head) => {
      if (head.t === "end" && (head as { op?: string }).op === "2.1") before ??= at.has("a")?.length;
      return undefined;
    });
    expect((await at.end("2.1")).result).toMatchObject({ how: "not run" });
    expect(before).toBe(20_000_006);
  });

  test("removed here while only its time changed there: it stays gone, and what comes after is taken", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "1", [at.file("d/b")]: "1", [at.file("c")]: "1" });
    at.begin("1.1", "rm -r a d; echo > ok; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    const { place } = at;
    const refusals: unknown[] = [];
    const [mine, its] = link();
    const got: { no: number; refused: string[] }[] = [];
    let closed = false;
    const reader = new Reader(keeperward);
    mine.listen({
      closed: () => (closed = true),
      bytes(chunk) {
        for (const { message: m } of reader.push(chunk)) {
          if (m.t === "got") got.push(m);
          if (m.t === "refused") refusals.push(m);
        }
      },
    });
    place.join(its);
    const { disk, own } = at.record;
    const us = at.record.lot;
    const head = { t: "lot", seen: own, piece: 0, last: true } as const;
    const same = (name: string) => ({ path: at.file(name), kind: "same", mode: 0o600, mtime: 1_000, size: 0 }) as const;
    mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 9, disk, us, own }));
    mine.send(encode({ ...head, no: us + 1, after: us, entries: [same("a"), same("d/b"), same("c")] }));
    mine.send(encode({ ...head, no: us + 2, after: us + 1, entries: [{ path: at.file("e"), kind: "file", mode: 0o644, mtime: 1_000, size: 1 }] }, new Uint8Array([49])));
    await waitFor(() => closed || got.some((m) => m.no === us + 2), 5_000, "both lots to be taken");
    expect(got.find((m) => m.no === us + 1)?.refused).toEqual([at.file("a"), at.file("d/b")]);
    expect([existsSync(at.file("a")), existsSync(at.file("d")), at.read("e")]).toEqual([false, false, "1"]);
    // One nobody removed is another copy than the sender thinks.
    mine.send(encode({ ...head, no: us + 3, after: us + 2, entries: [same("never")] }));
    await waitFor(() => closed, 5_000, "the link to be closed");
    expect(refusals).toEqual([{ t: "refused", why: "files", detail: "missing-file" }]);
  });

  test("both wrote one file: what is there stands, and the command that needed the edit doesn't run", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "a", [at.file("d/one")]: "1", [at.file("d/two")]: "2", [at.file("same")]: "0" });
    at.begin("1.1", "echo there > a; rm -r d; echo new > same; echo $? > ok; sleep 60 & wait");
    // A command's own changes that the keeper hasn't seen: its messages are lost.
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    at.keeper.edit({ [at.file("a")]: "here", [at.file("d/one")]: "changed", [at.file("same")]: "new\n", [at.file("other")]: "o" });
    await waitFor(() => at.record.refused.size > 0, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("a"), at.file("d/one")]]);
    expect([at.read("a"), existsSync(at.file("d")), at.read("other")]).toEqual(["there\n", false, "o"]);
    at.keeper.begin("2.1", ["/bin/sh", "-c", "echo no"], { cwd: at.work, edits: { after: 1, to: at.record.lot } });
    // Its version comes with the next link, and before the end. The refusal is still known after a restart.
    at.join();
    await at.end("2.1");
    expect(at.op("2.1").end!.result).toEqual({ how: "not run", why: "files changed there since" });
    await waitFor(() => at.has("a") === "there\n" && at.has("d/one") === undefined, 5_000);
    at.keeper.signal("1.1", "SIGKILL");
    await at.end("1.1");
    await at.place.close();
    await at.open();
    at.join();
    at.keeper.begin("2.2", ["/bin/sh", "-c", "echo no"], { cwd: at.work, edits: { after: 1, to: at.record.lot } });
    expect((await at.end("2.2")).result.how).toBe("not run");
    at.begin("1.3", "cat a");
    expect((await at.end("1.3")).result).toEqual({ how: "exit", code: 0 });
  });

  test("both sides made the same of a file, and ours didn't know when it changed it again", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "1", [at.file("b")]: "1", [at.file("d/a")]: "1" });
    at.begin("1.1", "true");
    await at.end("1.1");
    // The first lot may contain only the removal of a. Keep later lots from overtaking it before the first answer.
    const seen = at.record.own;
    let held = false;
    at.join((head, to) => {
      if (to !== 0 || head.t !== "lot" || at.record.own !== seen) return;
      held = true;
      return "late";
    });
    at.begin("1.2", "rm a; printf 2 > b; rm -r d; mkdir d && : > ../ready; sleep 60 & wait");
    await waitFor(() => held && existsSync(at.file("../ready")), 5_000);
    at.keeper.edit({ [at.file("a")]: null, [at.file("b")]: "2", [at.file("d/a")]: null });
    at.keeper.edit({ [at.file("a")]: "3", [at.file("b")]: "3", [at.file("d/a")]: "3" });
    // The first answer lets the lot go that was held up.
    await at.gate();
    const both = ["a", "b", "d/a"].map((name) => [at.has(name), existsSync(at.file(name)) ? at.read(name) : undefined]);
    expect(both).toEqual([[undefined, undefined], ["2", "2"], [undefined, undefined]]);
  });

  test("what is refused goes back whole, as it is there", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("d/a")]: "a", [at.file("d/b")]: "b", [at.file("e/a")]: "a" });
    at.begin("1.1", "echo new > d/x; rm -r e; echo ok > ok; sleep 60 & wait");
    await at.dropThrough("ok");
    at.keeper.edit({ [at.file("d")]: null, [at.file("e/a")]: "edited" });
    await waitFor(() => at.record.refused.size > 0, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("d"), at.file("e/a")]]);
    expect([at.has("d/a"), at.has("e/a")]).toEqual([undefined, "edited"]);
    at.join();
    await at.gate();
    expect([at.has("d/a"), at.has("d/b"), at.has("d/x"), at.has("e/a")]).toEqual(["a", "b", "new\n", undefined]);
  });

  test("passes a place's files on to another as they are", async () => {
    const at = await setup();
    const { b, step } = await relay(at.place);
    const sh = (script: string) => Bun.$`/bin/sh -c ${script}`.cwd(at.work).quiet();
    const same = async () => {
      await step();
      expect(tree(b.work)).toEqual(tree(at.work));
    };
    await sh(`mkdir -p a/b/c .git node_modules/.bin; echo ignored > .gitignore; echo x > ignored; echo 1 > a/b/c/1; chmod 640 a/b/c/1; echo '#!/bin/sh' > node_modules/run; chmod 755 node_modules/run
      ln -s ../run node_modules/.bin/run; ln -s /etc/passwd out; ln -s nowhere lost; touch -d '2001-02-03 04:05:06.789' old; chmod 500 a/b; ln a/b/c/1 hard; : > empty; mkdir none; echo "with space" > "a name
of two lines"; head -c 20000000 /dev/urandom > big`);
    await same();
    await sh("chmod 755 a/b; chmod 600 a/b/c/1; mv a z; rm out; mkdir out; echo in > out/in; rm -r node_modules; echo file > node_modules; touch old; echo more >> hard; rm ignored; mv big out/big; printf x | dd of=out/big bs=1 seek=9000000 conv=notrunc");
    await same();
    await sh("mv z y; mkdir z; echo another > z/b; rm -r out; mv y/b out; ln -sfn . lost; chmod 000 empty; chmod 644 empty; mkdir -p deep/er; mv deep y/deep; echo in > y/deep/er/in; mv old old2; echo 1 > old");
    await same();
    // The same size and time, by one who sets the time back.
    await sh("echo 2 > t; touch -r old t; mv t old; mkdir -p q/w; chmod 555 q/w");
    await same();
    // A file mapped into memory: no write of it is seen, only its new time, and that it is let go of.
    await Bun.$`${process.execPath} -e ${'const m = Bun.mmap("hard"); m[5] = 88'}`.cwd(at.work).quiet();
    await same();
  }, 30_000);

  // The system says nothing of these writes: only that the file was opened, and at some time that it was closed. `also`: what
  // the program does right after the first write, before anyone here can have seen the file.
  test.each([
    { name: "that was there", path: "map", also: "" },
    { name: "that others read meanwhile", path: "map", also: 'fs.readFileSync("map")' },
    { name: "that it has just made", path: "new", also: "" },
    { name: "that it has just made and read", path: "new", also: 'fs.readFileSync("new")' },
    { name: "that it has just renamed", path: "new", as: "named", also: 'fs.renameSync("new", "named")' },
    { name: "in a folder it has just made", path: "d/new", also: "" },
  ])("brings back what a command writes through a memory map of a file $name", async ({ path, as = path, also }) => {
    const at = await setup();
    at.join();
    at.begin("1.1", "head -c 100000 /dev/zero | tr '\\0' - > map");
    await at.end("1.1");
    const script = `const fs = require("node:fs");
      if ("${path}" !== "map") { fs.mkdirSync("d"); fs.writeFileSync("${path}", "-".repeat(100_000)); }
      const m = Bun.mmap("${path}");
      m[5] = 65; ${also}
      for (const go of ["B", "C"]) {
        fs.writeFileSync("../ready" + go, "");
        while (!fs.existsSync("../go" + go)) await Bun.sleep(5);
        m[5] = go.charCodeAt(0);
      }
      fs.writeFileSync("../readyD", "");
      while (!fs.existsSync("../goD")) await Bun.sleep(5);
      m[5] = 68;`;
    at.begin("1.2", `exec '${process.execPath}' -e '${script}'`);
    for (const [has, go] of ["AB", "BC", "CD"].map((two) => [...two])) {
      await waitFor(() => existsSync(at.file(`../ready${go}`)), 10_000);
      await at.gate();
      expect(at.has(as)?.slice(0, 7)).toBe(`-----${has}-`);
      // Longer than two changes can have the same time.
      await Bun.sleep(50);
      writeFileSync(at.file(`../go${go}`), "");
    }
    expect((await at.end("1.2")).result).toEqual({ how: "exit", code: 0 });
    expect(at.has(as)?.slice(0, 7)).toBe("-----D-");
  }, 30_000);

  test("takes a file that a command has mapped and leaves alone for unchanged", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", `exec '${process.execPath}' -e 'require("node:fs").writeFileSync("map", "small"); globalThis.m = Bun.mmap("map"); m[0] = 83; await Bun.write("../ready", ""); await Bun.sleep(60_000)'`);
    await waitFor(() => existsSync(at.file("../ready")), 10_000);
    await at.gate();
    expect(at.has("map")).toBe("Small");
    const { own } = at.record;
    await at.gate();
    expect(at.record.own).toBe(own);
    at.keeper.edit({ [at.file("map")]: "edited" });
    await waitFor(() => at.read("map") === "edited", 5_000);
    expect(at.record.refused.size).toBe(0);
  });

  test("reads a file that a program has mapped again only if that ran since", async () => {
    const at = await setup();
    at.join();
    const size = 30_000_000;
    at.begin("1.1", `mkfifo ../go; exec '${process.execPath}' -e 'const fs = require("node:fs"); fs.writeFileSync("map", "-".repeat(${size})); globalThis.m = Bun.mmap("map"); m[5] = 65; fs.writeFileSync("../ready", ""); fs.readFileSync("../go"); m[5] = 66; fs.writeFileSync("../ready2", ""); await Bun.sleep(60_000)'`);
    await waitFor(() => existsSync(at.file("../ready")), 10_000);
    await at.gate();
    expect(at.has("map")?.slice(0, 7)).toBe("-----A-");
    const read = () => Number(/^rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]);
    // It may still be busy with itself at first.
    for (let i = 0, much = size; much > size / 2; i++) {
      expect(i).toBeLessThan(100);
      await Bun.sleep(20);
      const before = read();
      await at.gate();
      much = read() - before;
    }
    writeFileSync(at.file("../go"), "");
    await waitFor(() => existsSync(at.file("../ready2")), 10_000);
    await at.gate();
    expect(at.has("map")?.slice(0, 7)).toBe("-----B-");
  }, 30_000);

  test("independent clones can refresh a pack that only one of them has", async () => {
    const home = tempHome();
    done.push(home.done);
    const computer = `${home.dir}/computer`;
    const box = `${home.dir}/box`;
    await Bun.$`/bin/sh -ec ${`git init -q -b main origin
      for n in one two; do echo $n > origin/a; git -C origin add a; git -C origin -c user.name=test -c user.email=test@example.com commit -qm $n; done
      git clone -q --no-local origin computer
      git clone -q --no-local --depth=1 origin box
      touch -t 202501010000 computer/.git/objects/pack/*.pack`}`.cwd(home.dir).quiet();
    const pack = (await Bun.$`ls .git/objects/pack/*.pack`.cwd(computer).quiet()).text().trim();
    expect(existsSync(`${box}/${pack}`)).toBe(false);
    const at = await setup({ files: [{ path: "/work", dir: computer }] });
    const { step, sent } = await relay(at.place, box);
    const stamp = () => statSync(`${computer}/${pack}`).mtimeMs;
    const before = stamp();
    await Bun.$`cp a b && git add b`.cwd(computer).quiet();
    expect(stamp()).toBeGreaterThan(before);
    await step();
    expect(sent().same).not.toContain(`/work/${pack}`);
    expect(existsSync(`${box}/${pack}`)).toBe(false);
    expect((await Bun.$`git show :b`.cwd(box).quiet()).text()).toBe("two\n");
  }, 30_000);

  test("sees what git does, and brings an old pack back by its time alone", async () => {
    const at = await setup();
    const { b, step, sent } = await relay(at.place);
    // Without what a commit goes on doing in the background, with a lock of its own.
    const git = (script: string) => Bun.$`/bin/sh -c ${script}`.cwd(at.work).env({ ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b", GIT_CONFIG_GLOBAL: "/dev/null" }).quiet();
    await git("git init -q -b main .; git config maintenance.auto false; head -c 3000000 /dev/urandom | base64 > data; git add .; git commit -qm one; git gc -q");
    await step();
    const pack = (await git("ls .git/objects/pack/*.pack")).stdout.toString().trim();
    // What git does as an object it is to write is in a pack already.
    await git(`touch ${pack}; echo two > two; git add two; git commit -qm two`);
    const { bytes, same } = await step().then(() => sent());
    expect(same).toContain(at.file(pack));
    expect(bytes).toBeLessThan(200_000);
    expect(tree(b.work)).toEqual(tree(at.work));
    const status = await Bun.$`git -c core.trustctime=false -c core.checkStat=minimal status --porcelain && git log --oneline | wc -l`.cwd(b.work).quiet();
    expect(status.stdout.toString().trim()).toBe("2");
  }, 30_000);

  test("finds every change after more of them than there are notices for", async () => {
    const at = await setup();
    at.join();
    at.begin("1.0", "head -c 300000 /dev/zero > big; mkdir d; echo 0 > d/old; echo 1 > gone");
    await at.end("1.0");
    const { max } = { max: Number(readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8")) };
    // This process hears nothing while it waits for these, so its queue is full.
    const script = `const fs = require("node:fs"); for (let i = 0; i < ${max + 10}; i++) fs.utimesSync("big", i, i % 2); fs.mkdirSync("d/e"); fs.writeFileSync("d/e/new", "new"); fs.writeFileSync("d/old", "newer"); fs.rmSync("gone")`;
    expect(Bun.spawnSync([process.execPath, "-e", script], { cwd: at.work }).exitCode).toBe(0);
    await at.gate();
    expect([at.has("d/e/new"), at.has("d/old"), at.has("gone")]).toEqual(["new", "newer", undefined]);
  }, 30_000);

  test("holds none of a command's files back, however much they are together", async () => {
    const at = await setup();
    const came = new Map<string, number>();
    const ends: End[] = [];
    // Its own keeper, which only counts: the record here would hold all of it in memory.
    const [mine, its] = link();
    const reader = new Reader(keeperward);
    mine.listen({
      closed: () => {},
      bytes(chunk) {
        for (const { message: m } of reader.push(chunk)) {
          if (m.t === "end") ends.push(m);
          if (m.t !== "lot") continue;
          for (const e of m.entries) if (e.kind === "file") came.set(e.path, (came.get(e.path) ?? 0) + e.size);
          if (m.last) for (const piece of answer(m, [])) mine.send(encode(piece));
        }
      },
    });
    at.place.join(its);
    mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    const script = "mkdir big; for n in 1 2 3; do truncate -s 171M big/$n; done; echo note > big/note";
    mine.send(encode({ t: "begin", op: "1.1", disk: "d1", argv: ["/bin/sh", "-c", script], cwd: at.work, env: { PATH: process.env.PATH! }, secrets: [], merge: false, input: false, edits: { after: 0, to: 0 } }));
    await waitFor(() => ends.length > 0, 30_000, "the command's end");
    expect([ends[0]!.result, ends[0]!.left]).toEqual([OK.result, undefined]);
    expect([...came].sort()).toEqual([...[1, 2, 3].map((n): [string, number] => [at.file(`big/${n}`), 171 << 20]), [at.file("big/note"), 5]]);
  }, 40_000);

  test("a file over the limit stays alone and is named, and goes once it is small", async () => {
    const at = await setup({ fileMost: 1 << 20, stays: "holds too much" });
    at.join();
    at.begin("make", "mkdir d; truncate -s 2M d/big; truncate -s 1M d/edge; echo note > d/note");
    expect(await at.end("make")).toEqual({ result: { how: "exit", code: 0 } });
    expect(at.op("make").end?.stays).toEqual([at.file("d/big")]);
    expect(at.record.output("make")[1]).toBe(`fleetd: ${at.work} holds too much: ${at.file("d/big")}\n`);
    expect([at.has("d/big"), at.has("d/edge")?.length, at.has("d/note")]).toEqual([undefined, 1 << 20, "note\n"]);
    // What is made beside it later still goes, and it is named with every end but told only once.
    at.begin("beside", "echo more > d/more; chmod 600 d/big");
    await at.end("beside");
    expect(at.op("beside").end?.stays).toEqual([at.file("d/big")]);
    expect(at.record.output("beside")[1]).toBe("");
    expect(at.has("d/more")).toBe("more\n");
    at.begin("small", "echo now > d/big");
    await at.end("small");
    expect(at.op("small").end?.stays).toBeUndefined();
    expect(at.has("d/big")).toBe("now\n");
    // One that grew over it is no longer there as it was.
    at.begin("grow", "truncate -s 2M d/big");
    await at.end("grow");
    expect(at.op("grow").end?.stays).toEqual([at.file("d/big")]);
    expect(at.has("d/big")).toBeUndefined();
    at.begin("gone", "rm d/big");
    await at.end("gone");
    expect(at.op("gone").end?.stays).toBeUndefined();
  });

  test("a file that grows over the limit after its command's end is named at the next gate, and no longer once it is gone", async () => {
    const at = await setup({ fileMost: 1 << 20, stays: "holds too much" });
    at.join();
    at.begin("bg", "echo hello > big; (sleep 0.6; truncate -s 2M big) </dev/null >/dev/null 2>&1 &");
    await at.end("bg");
    expect([at.op("bg").end?.stays, at.has("big")]).toEqual([undefined, "hello\n"]);
    await waitFor(() => at.op("bg").home, 5_000, "the command's last file");
    await at.gate();
    expect([at.keeper.gatedStays, at.has("big")]).toEqual([[at.file("big")], undefined]);
    rmSync(at.file("big"));
    await at.gate();
    expect(at.keeper.gatedStays).toEqual([]);
  });

  test("a file that grows over the limit between the look and its turn isn't sent", async () => {
    const at = await setup({ fileMost: 1 << 20, stays: "holds too much" });
    const { open } = Tree.prototype;
    let sent = 0;
    const grows = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (path === at.file("big") && !sent++) truncateSync(path, 2 << 20);
      return open.call(this, path);
    });
    done.push(() => grows.mockRestore());
    let came = 0;
    at.join((head, to) => {
      if (to === 0 && head.t === "lot") for (const e of head.entries as Entry[]) if (e.path === at.file("big")) came += e.size;
    });
    at.begin("grow", "echo a > big; echo b > other");
    await at.end("grow");
    await at.gate();
    expect([came, at.has("other"), at.keeper.gatedStays]).toEqual([0, "b\n", [at.file("big")]]);
  });

  test("a file over the limit isn't sent while its command still runs", async () => {
    const at = await setup({ fileMost: 1 << 20 });
    at.join();
    at.begin("long", "truncate -s 2M big; echo note > note; while [ ! -e stop ]; do sleep 0.05; done");
    await waitFor(() => at.has("note") === "note\n", 5_000, "the file beside it");
    expect(at.has("big")).toBeUndefined();
    at.write("stop", "");
    await at.end("long");
    expect(at.op("long").end?.stays).toEqual([at.file("big")]);
    expect(at.has("big")).toBeUndefined();
  });
});

/** A second place, and a keeper that only passes the first one's lots on to it. `step` ends once all changes up to now are there. */
async function relay(from: Place, box?: string) {
  // The same paths for both, in folders of their own.
  const path = from.options.files[0]!.path;
  const base = box ? 1 : 0;
  const b = await setup(box ? { base, files: [{ path, dir: box }] } : {}, "d2", path);
  const ends = [from, b.place].map((place) => {
    const [mine, its] = link();
    place.join(its);
    return mine;
  });
  let gates = 0;
  let seen = { bytes: 0, same: [] as string[] };
  let own = 0;
  let us = 0;
  let through = 0;
  let refusal: unknown;
  const say = (i: 0 | 1, m: Placeward, data?: Uint8Array) => ends[i]!.send(encode(m, data));
  ends.forEach((end, i) => {
    const reader = new Reader(keeperward);
    end.listen({
      closed: () => {},
      bytes: (chunk) => {
        for (const { message: m, data } of reader.push(chunk)) {
          if (m.t === "refused") refusal = m;
          if (m.t === "gated") through = m.n;
          if (m.t === "got" && m.last) us = m.no - base;
          if (m.t !== "lot") continue;
          if (i === 1) throw new Error("the second place changed something");
          seen.bytes += data.length;
          seen.same.push(...m.entries.filter((e) => e.kind === "same").map((e) => e.path));
          say(1, { ...m, no: m.no + base, after: m.after + base, seen: 0 }, data);
          if (m.last) for (const piece of answer({ no: (own = m.no), after: m.after }, [])) say(0, piece);
        }
      },
    });
  });
  say(0, { t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 });
  say(1, { t: "hello", protocol: PROTOCOL, holder: 1, disk: "d2", us: base, own: 0 });
  return {
    b,
    async step() {
      seen = { bytes: 0, same: [] };
      const n = ++gates;
      say(0, { t: "gate", n });
      await waitFor(() => !!refusal || (through === n && us === own), 20_000, "the changes to be there");
      expect(refusal).toBeUndefined();
    },
    sent: () => seen,
  };
}

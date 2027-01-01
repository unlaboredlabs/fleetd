import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { tree } from "./hands-copy.ts";
import type { Dies } from "./hands-process.ts";
import { waitFor } from "./helpers.ts";
import { OK, alike, useCgroup, done, setup } from "./managed_hands_kit.ts";

/** As long as a name can be, and what is left of it with another end. */
const LONG = `l${"é".repeat(127)}`;
const SHORTER = `l${"é".repeat(126)}`;
const HUNDRED = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`d.${i + 1}`, `${i + 1}`]));

describe.skipIf(!useCgroup())("a place where commands run", () => {
  test("goes through no link that somebody puts in the place of a folder", async () => {
    const at = await setup();
    const outside = join(at.dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "x"), "theirs");
    at.join();
    at.keeper.edit({ [at.file("d/x")]: "1" });
    at.begin("1.1", `rm -r d; ln -s ${outside} d; ln -s ${outside} e; echo in > e/made`);
    await at.end("1.1");
    at.keeper.edit({ [at.file("d/x")]: "2", [at.file("e/y")]: "3" });
    at.begin("1.2", "cat d/x e/y; ls e");
    await at.end("1.2");
    expect(at.record.output("1.2")[0]).toBe("23y\n");
    expect([readFileSync(join(outside, "x"), "utf8"), existsSync(join(outside, "y"))]).toEqual(["theirs", false]);
  });

  test("reads and writes nothing outside while a command swaps a folder for a link again and again", async () => {
    const at = await setup();
    const outside = join(at.dir, "outside");
    const names = ["0", "1", "2", "3", "4"];
    mkdirSync(outside);
    for (const name of names) writeFileSync(join(outside, name), "theirs");
    at.join();
    at.edit({ [at.file("d/0")]: "ours", [at.file("l")]: "ours" });
    const swap = `echo $((i += 1)) > d/$((i % 5)); mkdir -p d/$i; mv d e; ln -s ${outside} d; rm d; mv e d; rmdir d/$i`;
    at.begin("1.1", `exec 2>/dev/null; rm l; ln -s ${outside}/0 l; echo > ready; i=0; while :; do ${swap}; done`, { timeoutMs: 1_500 });
    await waitFor(() => existsSync(at.file("ready")), 5_000);
    for (let i = 0; !at.op("1.1").end; i++) {
      at.edit({ [at.file(`d/${i % 5}`)]: `ours ${i}`, [at.file(`d/new${i}/f`)]: `${i}`, [at.file(`d/${(i + 1) % 5}`)]: null, [at.file("l")]: `${i}` });
      await Bun.sleep(1);
    }
    expect(at.op("1.1").end!.limit).toBe("time");
    expect(readdirSync(outside).toSorted()).toEqual(names);
    for (const name of names) expect(readFileSync(join(outside, name), "utf8")).toBe("theirs");
    // Whatever stands, all have the same.
    await alike(at);
    expect(at.copy.heard.size).toBeGreaterThan(3);
    expect(at.copy.heard).not.toContain("theirs");
  }, 20_000);

  test("doesn't orphan a child when its folder comes back between the folder's and child's notices", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("d/0")]: "ours" });
    await at.gate();
    renameSync(at.file("d"), at.file("e"));
    await at.gate();
    // Move e back to d while d's watch still names e, then create a child so notices carry both e and e/120.
    renameSync(at.file("e"), at.file("d"));
    mkdirSync(at.file("d/120"));
    const { stat, names } = Tree.prototype;
    done.push(() => ((Tree.prototype.stat = stat), (Tree.prototype.names = names)));
    let swapped = false;
    let removed = false;
    Tree.prototype.stat = function (path) {
      const got = stat.call(this, path);
      if (path === at.file("e") && !got && !swapped) {
        swapped = true;
        renameSync(at.file("d"), at.file("e"));
      }
      return got;
    };
    Tree.prototype.names = function (path, first) {
      const got = names.call(this, path, first);
      if (path === at.file("e/120") && swapped && !removed) {
        removed = true;
        renameSync(at.file("e"), at.file("d"));
        rmSync(at.file("d/120"), { recursive: true });
      }
      return got;
    };
    await alike(at);
    expect([swapped, removed]).toEqual([true, true]);
  });

  test("indexes a folder created right before an incoming edit lands in it", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("e/old")]: "old" });
    await at.gate();
    at.edit({ [at.file("e")]: null });
    await at.gate();
    const { has } = Tree.prototype;
    const { put } = Files.prototype;
    done.push(() => ((Tree.prototype.has = has), (Files.prototype.put = put)));
    let made = false;
    let removed = false;
    Tree.prototype.has = function (folder, watch) {
      if (folder === at.file("e") && !made) {
        made = true;
        mkdirSync(at.file("e"));
      }
      return has.call(this, folder, watch);
    };
    Files.prototype.put = function (path, ...rest) {
      const got = put.call(this, path, ...rest);
      if (path === at.file("e/ours") && made && !removed) {
        removed = true;
        rmSync(at.file("e"), { recursive: true });
      }
      return got;
    };
    at.edit({ [at.file("e/ours")]: "o" });
    await alike(at);
    expect([made, removed]).toEqual([true, true]);
  });

  test.each(["../x", "d/../../x", "/etc/x", "./x", "d//x", ""])("takes no file named %p", async (name) => {
    const at = await setup();
    const [a, b] = link();
    at.place.join(b);
    let closed = false;
    a.listen({ bytes: () => {}, closed: () => void (closed = true) });
    a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    const path = name.startsWith("/") ? name : `${at.work}/${name}`;
    a.send(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [{ path, kind: "file", mode: 0o644, mtime: 1, size: 1 }] }, new Uint8Array(1)));
    await waitFor(() => closed, 5_000);
    expect([readdirSync(at.work), existsSync(join(at.dir, "x"))]).toEqual([[], false]);
  });

  test("opens no pipe, which would let go of whoever waits on it", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "mkfifo p; (echo x > p; echo > opened) & sleep 0.5; echo ok > ok; rm p; kill $!");
    expect(await at.end("1.1")).toMatchObject(OK);
    await at.gate();
    expect([at.has("ok"), at.has("p"), at.has("opened")]).toEqual(["ok\n", undefined, undefined]);
    expect(tree(at.work).map(([path]) => path)).toEqual(["ok"]);
  });

  test("a file stays one though the other side made a folder of it twice, once before it heard and once after", async () => {
    const at = await setup();
    at.edit({ [at.file("d/b")]: "b" });
    let lots = 0;
    // The first comes only after the next message, and none after it.
    at.join((head, to) => (to === 0 && head.t === "lot" ? (lots++ ? "drop" : "late") : undefined));
    at.begin("1.1", "echo file > d/a; sleep 60 & wait");
    await waitFor(() => lots > 0, 5_000);
    at.edit({ [at.file("d/a/x")]: "1" });
    await waitFor(() => at.has("d/a") === "file\n", 5_000);
    at.edit({ [at.file("d/a/x")]: "2" });
    await waitFor(() => at.record.refused.size === 2, 5_000);
    at.join();
    await alike(at);
    expect(at.read("d/a")).toBe("file\n");
  });

  // What a command did in the moment between the last look and our own step, which a test can only be sure to hit from inside.
  for (const [what, step, ready, act, edit, there, then] of [
    ["a folder moved to where ours makes one", "make", { "x/theirs": "t" }, (at) => renameSync(at("x"), at("d")), { "d/ours": "o" }, { "d/theirs": "t", "d/ours": "o" }],
    ["a folder moved to where ours puts a file", "put", { "x/theirs": "t" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { "d/theirs": "t" }],
    ["a file moved to where ours puts one", "put", { x: "t" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "t" }],
    ["a file moved over one that ours puts anew", "put", { x: "t", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "t" }],
    ["a file written to that ours puts anew", "put", { d: "old" }, (at) => appendFileSync(at("d"), " more"), { d: "o" }, { d: "old more" }],
    ["a file made in a folder that ours puts a file for", "put", { "d/old": "old" }, (at) => writeFileSync(at("d/theirs"), "t"), { d: "o" }, { "d/old": "old", "d/theirs": "t" }],
    ["a file made in a folder that ours removes", "clear", { "d/old": "old" }, (at) => writeFileSync(at("d/theirs"), "t"), { d: null }, { "d/old": "old", "d/theirs": "t" }],
    ["a file written to deep in a folder that ours removes", "clear", { "d/e/f/old": "old" }, (at) => appendFileSync(at("d/e/f/old"), " more"), { d: null }, { "d/e/f/old": "old more" }],
    ["a file moved over one that ours removes", "clear", { x: "t", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: null }, { d: "t" }],
    // And once more while that is out of its place, to be looked at.
    ["a file moved over one that ours puts anew, and another over ours,", "put", { x: "t", y: "u", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "u", "d.1": "t" }, (at) => renameSync(at("y"), at("d"))],
    ["a file moved over one that ours puts anew, and ours removed,", "put", { x: "t", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "t" }, (at) => rmSync(at("d"))],
    ["a file moved over one that ours puts anew, and its folder moved,", "put", { x: "t", "e/d": "old" }, (at) => renameSync(at("x"), at("e/d")), { "e/d": "o" }, { "f/d": "t" }, (at) => renameSync(at("e"), at("f"))],
    ["a file moved over one that ours puts anew, and its folder removed,", "put", { x: "t", "e/d": "old" }, (at) => renameSync(at("x"), at("e/d")), { "e/d": "o" }, { "e/d": "t" }, (at) => rmSync(at("e"), { recursive: true })],
    ["a file written to that ours removes, and another moved there,", "clear", { y: "u", d: "old" }, (at) => appendFileSync(at("d"), " more"), { d: null }, { d: "u", "d.1": "old more" }, (at) => renameSync(at("y"), at("d"))],
    ["a file written to that ours removes, and its folder moved,", "clear", { "e/d": "old" }, (at) => appendFileSync(at("e/d"), " more"), { "e/d": null }, { "f/d": "old more" }, (at) => renameSync(at("e"), at("f"))],
    ["a file written to that ours removes, and a file in its folder's place,", "clear", { y: "u", "e/d": "old" }, (at) => appendFileSync(at("e/d"), " more"), { "e/d": null }, { e: "u", "e.1/d": "old more" }, (at) => (rmSync(at("e"), { recursive: true }), renameSync(at("y"), at("e")))],
    ["a file with the longest of names that ours removes, written to, and another moved there,", "clear", { y: "u", [LONG]: "old" }, (at) => appendFileSync(at(LONG), " more"), { [LONG]: null }, { [LONG]: "u", [`${SHORTER}.1`]: "old more" }, (at) => renameSync(at("y"), at(LONG))],
    ["a file with a hundred beside it that ours removes, written to, and another moved there,", "clear", { ...HUNDRED, y: "u", d: "old" }, (at) => appendFileSync(at("d"), " more"), { d: null }, { ...HUNDRED, d: "u", "d.101": "old more" }, (at) => renameSync(at("y"), at("d"))],
  ] as [string, "make" | "put" | "clear", Record<string, string>, (at: (name: string) => string) => void, Record<string, string | null>, Record<string, string>, ((at: (name: string) => string) => void)?][]) {
    test(`${what} in that very moment isn't lost`, async () => {
      const at = await setup();
      at.join();
      const named = (files: Record<string, string | null>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [at.file(name), text]));
      at.edit(named(ready));
      await at.gate();
      const spy = Tree.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const own = spy[step]!;
      done.push(() => (spy[step] = own));
      let acted = 0;
      spy[step] = function (this: unknown, ...args) {
        if (!acted++) act(at.file);
        return own.apply(this, args);
      };
      const { known } = Files.prototype;
      done.push(() => (Files.prototype.known = known));
      let looked = 0;
      Files.prototype.known = function (...args) {
        if (!looked++) then?.(at.file);
        return known.apply(this, args);
      };
      at.edit(named(edit));
      await waitFor(() => acted > 0 && at.record.us === at.record.lot, 5_000, "the edit to be answered");
      const files = tree(at.work).filter(([, kind]) => kind === "file").map(([name]) => [name, at.read(name)]);
      expect(Object.fromEntries(files)).toEqual(there);
      await alike(at);
    });
  }

  // The helper is killed while what it took from its place is still to be looked at. What a command did there comes first
  // again, and nothing that isn't is made of what the record knows.
  for (const [what, ready, dies, edit, there] of [
    ["a file moved to where ours puts one", { x: "t", d: "old" }, { step: "put", acts: [["mv", "x", "d"]] }, { d: "o" }, { d: "t" }],
    ["one of two files moved to where ours puts one", { x: "t", y: "u", d: "old" }, { step: "put", acts: [["mv", "x", "d"]], then: [["mv", "y", "d"]] }, { d: "o" }, { d: "u", "d.1": "t" }],
    ["a folder moved to where ours puts a file", { "x/theirs": "t" }, { step: "put", acts: [["mv", "x", "d"]] }, { d: "o" }, { "d/theirs": "t" }],
    ["a file moved to where ours removes one", { x: "t", d: "old" }, { step: "clear", acts: [["mv", "x", "d"]] }, { d: null }, { d: "t" }],
    ["a file moved into a folder that ours removes", { x: "t", "d/e/old": "old" }, { step: "clear", acts: [["mv", "x", "d/e/x"]] }, { d: null }, { "d/e/old": "old", "d/e/x": "t" }],
    ["a file of a folder that is gone by then", { x: "t", "e/d": "old" }, { step: "clear", acts: [["mv", "x", "e/d"]], then: [["rm", "-r", "e"]] }, { "e/d": null }, { "e/d": "t" }],
    ["one of two files moved to where one with the longest of names is removed", { x: "t", y: "u", [LONG]: "old" }, { step: "clear", acts: [["mv", "x", LONG]], then: [["mv", "y", LONG]] }, { [LONG]: null }, { [LONG]: "u", [`${SHORTER}.1`]: "t" }],
    ["nothing where ours puts a file", { d: "old" }, { step: "put", acts: [] }, { d: "o" }, { d: "o" }],
    ["nothing where ours removes a folder", { "d/e/old": "old", x: "t" }, { step: "clear", acts: [] }, { d: null }, { x: "t" }],
  ] as [string, Record<string, string>, Dies, Record<string, string | null>, Record<string, string>][]) {
    test(`a helper killed in that very moment loses ${what}`.replace("loses nothing", "changes nothing").replace("loses", "doesn't lose"), async () => {
      const at = await setup();
      at.join();
      const named = (files: Record<string, string | null>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [at.file(name), text]));
      at.edit(named(ready));
      await at.gate();
      await at.place.close();
      const helper = await at.helper(dies);
      at.join();
      at.edit(named(edit));
      await helper.exited;
      expect(helper.signalCode).toBe("SIGKILL");
      await at.helper();
      at.join();
      await waitFor(() => at.record.us === at.record.lot, 5_000, "the edit to be answered");
      await alike(at);
      const files = tree(at.work).filter(([, kind]) => kind === "file").map(([name]) => [name, at.read(name)]);
      expect(Object.fromEntries(files)).toEqual(there);
    });
  }

  // The disk is full, say, just when what was taken from its place is looked at. The lot comes again, and then another one.
  for (const [what, act, edit, there] of [
    ["a file put in the place of a folder stays", undefined, { d: "o" }, { d: "o", z: "z2" }],
    ["a folder that was removed stays away", undefined, { d: null }, { z: "z2" }],
    ["a file made in a folder that ours removes isn't lost", (at) => writeFileSync(at("d/e/theirs"), "t"), { d: null }, { "d/e/old": "old", "d/e/theirs": "t", z: "z2" }],
  ] as [string, ((at: (name: string) => string) => void) | undefined, Record<string, string | null>, Record<string, string>][]) {
    test(`${what} when that failed halfway`, async () => {
      const at = await setup();
      at.join();
      const named = (files: Record<string, string | null>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [at.file(name), text]));
      at.edit(named({ "d/e/old": "old", z: "z" }));
      await at.gate();
      const { clear } = Tree.prototype;
      const { known } = Files.prototype;
      done.push(() => ((Tree.prototype.clear = clear), (Files.prototype.known = known)));
      let acted = 0;
      Tree.prototype.clear = function (...args) {
        if (!acted++) act?.(at.file);
        return clear.apply(this, args);
      };
      let failed = 0;
      Files.prototype.known = function (...args) {
        if (!failed++) throw new Error("database or disk is full");
        return known.apply(this, args);
      };
      at.edit(named(edit));
      await waitFor(() => failed > 0, 5_000);
      at.join();
      await waitFor(() => at.record.us === at.record.lot, 5_000, "the edit to be answered");
      at.edit(named({ z: "z2" }));
      await waitFor(() => at.record.us === at.record.lot, 5_000, "the next one to be answered");
      await alike(at);
      const files = tree(at.work).filter(([, kind]) => kind === "file").map(([name]) => [name, at.read(name)]);
      expect(Object.fromEntries(files)).toEqual(there);
      expect(readdirSync(join(at.options.state, "bin")).filter((name) => name === "taken")).toEqual([]);
    });
  }

  test("what stays though its removal was refused refuses only once that is said again", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("d/a")]: "a", [at.file("d/b")]: "b" });
    at.begin("1.1", "echo new > d/x; echo ok > ok; sleep 60 & wait");
    await at.dropThrough("ok");
    // Nobody changed the second there, and nothing of ours says so by then.
    at.edit({ [at.file("d")]: null, [at.file("d/b")]: "edited" });
    await waitFor(() => at.record.us === at.record.lot, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("d")]]);
    expect(at.read("d/b")).toBe("edited");
    // Our next lot has said all of it, and was lost: from here on it does.
    at.edit({ [at.file("d/a")]: "edited" });
    await waitFor(() => at.record.refused.size === 2, 5_000);
    at.join();
    await alike(at);
    expect(tree(at.work).map(([path]) => path)).toEqual(["d", "d/a", "d/b", "d/x", "ok"]);
  });

  // As this test's own user, whose rights are all there is. With another's to go by, test/hands-root.ts has more.
  test.skipIf(process.getuid?.() === 0)("names what can't be read, once, and brings it back when it can", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("known/deep/a")]: "a", [at.file("still")]: "still" });
    await at.gate();
    done.push(() => Bun.spawnSync(["chmod", "-R", "u+rwX", at.work]));
    at.begin("1.1", "echo f > f; mkdir -p new/e; echo x > new/e/x; echo changed > known/deep/a; chmod 000 f still new known; printf said >&2");
    expect(await at.end("1.1")).toEqual(OK);
    expect(at.record.output("1.1")).toEqual(["", `said\nfleetd: can't be read, so not brought back: ${["f", "known", "new"].map(at.file).join(", ")}\n`]);
    expect([at.has("f"), at.has("known/deep/a"), at.has("still"), at.has("new/e/x")]).toEqual([undefined, "a", "still", undefined]);
    // An edit can't get there either, and what is there stands.
    at.edit({ [at.file("known/deep/b")]: "b", [at.file("known/deep/a")]: null, [at.file("ok")]: "ok" });
    at.begin("1.2", "cat ok", { edits: { after: at.record.lot, to: at.record.lot } });
    expect(await at.end("1.2")).toEqual(OK);
    expect([...at.record.refused.values()]).toEqual([[at.file("known/deep/b"), at.file("known/deep/a")]]);
    at.begin("1.3", "chmod 600 f; chmod 700 new known");
    expect(await at.end("1.3")).toEqual(OK);
    // Which is said, as the record has it gone.
    expect([at.record.output("1.2"), at.record.output("1.3")]).toEqual([["ok", `fleetd: can't be read, so not brought back: ${at.file("known")}\n`], ["", ""]]);
    expect([at.has("f"), at.has("known/deep/a"), at.has("new/e/x")]).toEqual(["f\n", "changed\n", "x\n"]);
    at.begin("1.4", "chmod 600 still");
    await at.end("1.4");
    await alike(at);
  });

  test("a folder that went and was made again doesn't take a file of who hadn't heard", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("d/a")]: "a", [at.file("ok")]: "" });
    at.begin("1.1", "rm -r d ok; sleep 0.5; mkdir d; echo b > d/b; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("d/b")), 5_000);
    at.edit({ [at.file("d/y")]: "y" });
    await waitFor(() => at.record.refused.size > 0, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("d/y")]]);
    at.join();
    await alike(at);
    expect(tree(at.work).map(([path]) => path)).toEqual(["d", "d/b"]);
  });

  test("takes no lot with a path outside, and what the disk was made with is no change", async () => {
    const at = await setup();
    await at.place.close();
    rmSync(at.options.state, { recursive: true });
    at.write("cloned", "from elsewhere");
    await at.open({ base: 5 });
    Object.assign(at.record, { line: 5, lot: 5, us: 5 });
    at.join();
    at.begin("1.1", "cat cloned; echo x > x");
    await at.end("1.1");
    expect([at.record.output("1.1")[0], ...at.record.files.keys()]).toEqual(["from elsewhere", at.file("x")]);
    at.keeper.edit({ [join(at.dir, "state/state.sqlite")]: "" });
    await Bun.sleep(100);
    at.join();
    at.begin("1.2", "echo x");
    await Bun.sleep(200);
    expect([at.op("1.2").end, at.record.us]).toEqual([undefined, 5]);
  });

  test("its own writing doesn't come back as changes", async () => {
    const at = await setup();
    at.join();
    for (let i = 0; i < 5; i++) at.keeper.edit({ [at.file("a/b")]: `${i}`, [at.file(`a/c${i}`)]: "c", [at.file(`a/c${i - 1}`)]: null });
    at.begin("1.1", "ls a; sleep 0.5");
    await at.end("1.1");
    expect([at.record.output("1.1")[0], at.record.own]).toEqual(["b\nc4\n", 0]);
  });

  test("sets the variables whose values no message holds, or says which it lacks", async () => {
    const at = await setup();
    await at.place.close();
    await at.open({ secret: (name) => (name === "KEY" ? "value" : undefined) });
    at.join();
    at.begin("1.1", "echo $KEY; echo two >&2; echo three", { secrets: ["KEY"], merge: true });
    await at.end("1.1");
    expect(at.record.output("1.1")).toEqual(["value\ntwo\nthree\n", ""]);
    at.begin("1.2", "echo", { secrets: ["OTHER"] });
    expect((await at.end("1.2")).result).toEqual({ how: "not run", why: "OTHER isn't known here" });
    at.begin("1.3", "echo", { cwd: at.file("none") });
    expect((await at.end("1.3")).result).toMatchObject({ how: "not run" });
    expect(at.ran()).toEqual(["1.1"]);
  });

  test("answers the newest keeper only", async () => {
    const at = await setup();
    at.join();
    at.keeper = new FakeKeeper(at.record);
    at.join();
    at.begin("1.1", "echo x");
    await at.end("1.1");
    const [a, b] = link();
    at.place.join(b);
    const said: unknown[] = [];
    const reader = new Reader(keeperward);
    a.listen({ bytes: (chunk) => said.push(...reader.push(chunk).map((m) => m.message)), closed: () => said.push("closed") });
    a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    await waitFor(() => said.length > 1, 5_000);
    expect(said).toEqual([{ t: "refused", why: "holder" }, "closed"]);
    at.begin("1.2", "echo y");
    expect(await at.end("1.2")).toMatchObject(OK);
  });
});

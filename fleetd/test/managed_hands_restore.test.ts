// A new disk's first lot (src/managed/hands/in.ts): folders that aren't there are built aside by a thread (./unpack.ts)
// and come into their place whole. Whatever happens on the way, it ends as if each file had come by itself.
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os, { getPriority } from "node:os";
import { join, relative } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Incoming } from "../src/managed/hands/in.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { Unpacking } from "../src/managed/hands/unpack.ts";
import { BASE, type Entry, LATE, type Lot, type Spent } from "../src/shared/managed/files.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { link } from "./fake-managed.ts";
import { tree } from "./hands-copy.ts";
import { tempHome, waitFor } from "./helpers.ts";
import { done, setup as anew, tidy, useCgroup } from "./managed_hands_kit.ts";

const cgroup = useCgroup();
/** Whether this process is one in which $TMPDIR is a small disk of its own. */
const SMALL = !!process.env.FLEETD_TEST_SMALL_DISK;
const UNPACK = join(import.meta.dir, "../src/managed/hands/unpack.ts");
type At = Awaited<ReturnType<typeof anew>>;
type Said = Record<string, unknown> & { t: string };

/** The lot that the disk was made with: that of a checkout, as the keeper's returning agents have it, or none. */
let after = BASE;

async function setup(more: Parameters<typeof anew>[0] = {}) {
  const at = await anew({ base: after, ...more });
  // A folder that its owner can't write to can't be emptied either.
  done.push(() => Bun.spawnSync(["chmod", "-R", "u+rwX", at.dir]));
  return at;
}

/** What a keeper sends: paths in the work folder, the pieces they come in. */
const file = (path: string, text: string, mode = 0o644, part?: [number, number]): [Partial<Entry>, string] => [{ path, kind: "file", mode, mtime: 1_700_000_000_000 + text.length, ...(part && { part }) }, text];
const dir = (path: string, mode = 0o755): [Partial<Entry>, string] => [{ path, kind: "dir", mode }, ""];
const to = (path: string, target: string): [Partial<Entry>, string] => [{ path, kind: "link" }, target];
const PIECES = [
  [dir("pkg", 0o750), dir("pkg/a", 0o555), file("pkg/a/one", "one"), file("pkg/a/run", "#!/bin/sh\necho ran\n", 0o755), file("top", "top")],
  [to("pkg/link", "a/one"), to("pkg/folder", "a"), to("pkg/nowhere", "/not/there"), file("pkg/big", "first ", 0o640, [0, 2])],
  [file("pkg/big", "second", 0o640, [1, 2]), file("pkg/implied/deep/file", "deep"), file("pkg/empty", "", 0o444), dir("pkg/nothing", 0o700), file("other/b", "b", 0o600)],
];
const run = (at: At, script: string) => ({ t: "begin", op: "1", disk: "d1", argv: ["/bin/sh", "-c", script], cwd: at.work, env: { PATH: process.env.PATH! }, secrets: [], merge: false, input: false, edits: { after: 0, to: after } });
const names = (dir: string) => tree(dir).map(([path]) => path);

/** A link to the place, and all it says on it. */
function joined(at: At) {
  const [mine, its] = link();
  const said: Said[] = [];
  let closed = false;
  const reader = new Reader(keeperward);
  mine.listen({ closed: () => (closed = true), bytes: (chunk) => void said.push(...reader.push(chunk).map(({ message }) => message as unknown as Said)) });
  (at.apart ?? at.place).join(its);
  mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: after, own: 0 }));
  return {
    said,
    close: () => mine.close(),
    get closed() {
      return closed;
    },
    of: (t: string) => said.filter((m) => m.t === t),
    /** What it says changed there, by its name in the work folder. */
    own: () => Object.fromEntries(said.filter((m) => m.t === "lot").flatMap((m) => (m as unknown as Lot).entries.map((e) => [e.path.slice(at.work.length + 1), e.kind]))),
    async heard(t: string) {
      await waitFor(() => said.some((m) => m.t === t), 4_000, `${t} after ${said.map((m) => m.t)}`);
      return said.find((m) => m.t === t)!;
    },
    say: (message: Record<string, unknown>) => void mine.send(encode(message as Parameters<typeof encode>[0])),
    send(piece: number, pieces = PIECES, initial = true, more: Partial<Lot> = {}) {
      const last = piece === pieces.length - 1;
      const some = pieces[piece]!;
      const data = Buffer.from(some.map(([, text]) => text).join(""));
      const entries = some.map(([entry, text]) => ({ ...entry, path: at.file(entry.path!), size: Buffer.byteLength(text) }) as Entry);
      mine.send(encode({ t: "lot", no: after + 1, after, seen: 0, piece, last, ...(initial && { initial }), entries, ...more }, data));
    },
    async gate(n = 1) {
      mine.send(encode({ t: "gate", n }));
      await waitFor(() => said.some((m) => m.t === "gated" && m.n === n), 10_000, "the gate");
    },
  };
}
async function restore(at: At, pieces = PIECES) {
  const keeper = joined(at);
  await keeper.heard("ready");
  for (const i of pieces.keys()) keeper.send(i, pieces);
  await keeper.heard("got");
  return keeper;
}
const aside = (at: At) => readdirSync(join(at.options.state, "in"));

for (const base of [BASE, 0]) describe.skipIf(!cgroup)(`a new disk's first files after ${base ? "a checkout" : "nothing"}`, () => {
  /** What a place that takes each file by itself makes of the same. */
  let plain: ReturnType<typeof tree>;
  beforeAll(async () => {
    after = base;
    const at = await setup({ unpack: undefined });
    await restore(at);
    plain = tree(at.work);
    expect(plain.length).toBe(16);
    await tidy();
  });

  test("come as whole folders, with their rights, times and links, and nothing of them goes back", async () => {
    const at = await setup();
    const [move, put] = [spyOn(Tree.prototype, "move"), spyOn(Tree.prototype, "put")];
    try {
      const keeper = await restore(at);
      expect(tree(at.work)).toEqual(plain);
      // `top` is in a folder that was there.
      expect([move.mock.calls.length, put.mock.calls.length]).toEqual([2, 1]);
      await waitFor(() => !aside(at).length, 5_000, "nothing left aside");
      await keeper.gate();
      expect(keeper.own()).toEqual({});
      const spent = keeper.of("got")[0]!.spent as Spent;
      expect(spent).toMatchObject({ entries: 14, places: 1 });
      expect(spent.processors).toBeGreaterThan(0);
    } finally {
      move.mockRestore();
      put.mockRestore();
    }
  });

  test("take no more of the disk for the empty space in them than where they were made", async () => {
    const at = await setup();
    const parts = ["\0".repeat(1 << 20), `${"\0".repeat(300_000)}middle${"\0".repeat(700_000)}`, "\0".repeat(1 << 20)];
    const paths = ["empty", "pkg/a/empty"];
    await restore(at, paths.flatMap((path) => parts.map((text, i) => [file(path, text, 0o644, [i, 3])])));
    for (const path of paths) {
      expect(readFileSync(at.file(path), "utf8") === parts.join("")).toBe(true);
      expect(statSync(at.file(path)).blocks * 512).toBeLessThan(200_000);
    }
  });

  test("are watched from the first moment: what changes in them goes out, and only that", async () => {
    const at = await setup();
    const keeper = await restore(at);
    at.write("pkg/implied/deep/file", "changed");
    at.write("pkg/implied/new", "new");
    at.write("pkg/nothing/in", "in");
    rmSync(at.file("pkg/big"));
    chmodSync(at.file("pkg/empty"), 0o600);
    await keeper.gate();
    expect(keeper.own()).toEqual({ "pkg/implied/deep/file": "file", "pkg/implied/new": "file", "pkg/nothing/in": "file", "pkg/big": "gone", "pkg/empty": "same" });
  });

  test("aren't there before the last piece is, and a cut connection starts them over", async () => {
    const at = await setup();
    const first = joined(at);
    await first.heard("ready");
    first.send(0);
    first.send(1);
    await waitFor(() => aside(at).some((name) => existsSync(join(at.options.state, "in", name, "link"))), 5_000, "a folder that is being built");
    expect(names(at.work)).toEqual([]);
    first.close();
    const keeper = await restore(at);
    expect(tree(at.work)).toEqual(plain);
    expect(aside(at)).toEqual([]);
    await keeper.gate();
    expect(keeper.own()).toEqual({});
  });

  test("come one by one after the thread ended halfway", async () => {
    const at = await setup();
    await at.place.close();
    const program = join(at.dir, "dies.ts");
    writeFileSync(program, `import { parentPort } from "node:worker_threads";\nlet n = 0;\nparentPort?.prependListener("message", () => ++n === 2 && process.exit(1));\nimport ${JSON.stringify(UNPACK)};\n`);
    await at.open({ unpack: program });
    const first = joined(at);
    await first.heard("ready");
    for (const i of PIECES.keys()) first.send(i);
    expect(await first.heard("refused")).toMatchObject({ why: "files", detail: "EWORKER" });
    await waitFor(() => first.closed, 5_000, "the link's end");
    expect(names(at.work)).toEqual([]);
    const keeper = await restore(at);
    expect(tree(at.work)).toEqual(plain);
    await keeper.gate();
    expect(keeper.own()).toEqual({});
  });

  test("that the disk has no room for leave nothing, and the disk isn't used", async () => {
    const at = await setup();
    await at.place.close();
    const program = join(at.dir, "full.ts");
// The first thing after a file's first part was written.
    writeFileSync(program, `import { isMainThread } from "node:worker_threads";\nimport { ContentHash } from ${JSON.stringify(join(import.meta.dir, "../src/managed/hands/out.ts"))};\nimport ${JSON.stringify(UNPACK)};\nif (!isMainThread) ContentHash.prototype.push = () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); };\n`);
    await at.open({ unpack: program });
    const first = joined(at);
    await first.heard("ready");
    for (const i of PIECES.keys()) first.send(i);
    expect(await first.heard("refused")).toEqual({ t: "refused", why: "room" });
    expect(names(at.work)).toEqual([]);
    expect(aside(at)).toEqual([]);
    expect(await joined(at).heard("refused")).toEqual({ t: "refused", why: "room" });
  });

  for (const when of ["before the last piece", "as it is moved there"]) {
    test(`meet a folder that came ${when}`, async () => {
      const ends = [];
      for (const unpack of [undefined, UNPACK]) {
        const at = await setup({ unpack });
        const appear = () => {
          mkdirSync(at.file("pkg/a"), { recursive: true });
          for (const [path, text] of [["pkg/a/one", "theirs"], ["pkg/mine", "mine"]] as const) {
            at.write(path, text);
            utimesSync(at.file(path), 1, 1);
          }
        };
        const own = Tree.prototype.move;
        const move = spyOn(Tree.prototype, "move").mockImplementation(function (this: Tree, from, path) {
          if (when === "as it is moved there" && path === at.file("pkg")) appear();
          return own.call(this, from, path);
        });
        try {
          const keeper = joined(at);
          await keeper.heard("ready");
          keeper.send(0);
          keeper.send(1);
          if (when === "before the last piece") appear();
          keeper.send(2);
          await keeper.heard("got");
          await keeper.gate();
          // The one by one way never meets the second moment.
          const met = unpack || when === "before the last piece";
          if (met) ends.push({ tree: tree(at.work), own: keeper.own() });
          // With nothing before it, the lot is all there is to be.
          expect(at.read("pkg/a/one")).toBe(after && met ? "theirs" : "one");
        } finally {
          move.mockRestore();
        }
      }
      if (ends.length === 2) expect(ends[1]).toEqual(ends[0]!);
      else expect(ends[0]!.tree.map(([path]) => path).filter((path) => path !== "pkg/mine")).toEqual(plain.map(([path]) => path));
    });
  }

  test("lose no change that is made in the moment they are there", async () => {
    const at = await setup();
    const own = Tree.prototype.move;
    const move = spyOn(Tree.prototype, "move").mockImplementation(function (this: Tree, from, path) {
      const moved = own.call(this, from, path);
      if (path === at.file("pkg")) {
        rmSync(at.file("pkg/big"));
        at.write("pkg/implied/deep/file", "changed");
        at.write("pkg/new", "new");
      }
      return moved;
    });
    try {
      const keeper = await restore(at);
      await keeper.gate();
      expect(keeper.own()).toEqual({ "pkg/big": "gone", "pkg/implied/deep/file": "file", "pkg/new": "file" });
      expect(existsSync(at.file("pkg/big"))).toBe(false);
      expect([at.read("pkg/implied/deep/file"), at.read("pkg/new")]).toEqual(["changed", "new"]);
    } finally {
      move.mockRestore();
    }
  });

  test("are put right by the same lot after the process was killed with a folder moved and not written down", async () => {
    const at = await setup();
    await at.place.close();
    const helper = await at.helper({ step: "whole" });
    const first = joined(at);
    await first.heard("ready");
    for (const i of PIECES.keys()) first.send(i);
    await helper.exited;
    expect(statSync(at.file("pkg/a/one")).size).toBe(3);
    expect(first.of("got")).toEqual([]);
    at.apart = undefined;
    await at.open();
    const keeper = await restore(at);
    expect(tree(at.work)).toEqual(plain);
    await keeper.gate();
    // Nobody can say any more that they came with the lot, so they go out as the same again. None goes missing.
    expect(keeper.own()).not.toContainValue("gone");
  });

  test("are put right by the same lot after the process was killed while a folder was built", async () => {
    const at = await setup();
    await at.place.close();
    const helper = await at.helper();
    const first = joined(at);
    await first.heard("ready");
    first.send(0);
    first.send(1);
    await waitFor(() => aside(at).some((name) => existsSync(join(at.options.state, "in", name, "link"))), 5_000, "a folder that is being built");
    helper.kill("SIGKILL");
    await helper.exited;
    expect(names(at.work)).toEqual([]);
    at.apart = undefined;
    await at.open();
    const keeper = await restore(at);
    expect(tree(at.work)).toEqual(plain);
    expect(aside(at)).toEqual([]);
    await keeper.gate();
    expect(keeper.own()).toEqual({});
  });

  test("end with the place while they are built", async () => {
    const at = await setup();
    const keeper = joined(at);
    await keeper.heard("ready");
    keeper.send(0);
    await at.place.close();
    const had = aside(at).map((name) => names(join(at.options.state, "in", name)));
    await Bun.sleep(50);
    expect(aside(at).map((name) => names(join(at.options.state, "in", name)))).toEqual(had);
  });

  test("come whole too when only the first piece says that they are the first", async () => {
    const at = await setup();
    const move = spyOn(Tree.prototype, "move");
    try {
      const keeper = joined(at);
      await keeper.heard("ready");
      for (const i of PIECES.keys()) keeper.send(i, PIECES, i === 0);
      await keeper.heard("got");
      expect(move.mock.calls.length).toBe(2);
      expect(tree(at.work)).toEqual(plain);
    } finally {
      move.mockRestore();
    }
  });

  test("that are one thing and then another come one by one", async () => {
    const at = await setup();
    const pieces = [[file("pkg/a", "a")], [[{ path: "pkg", kind: "gone" }, ""] as [Partial<Entry>, string], file("pkg", "a file")]];
    const first = joined(at);
    await first.heard("ready");
    for (const i of pieces.keys()) first.send(i, pieces);
    await first.heard("refused");
    await restore(at, pieces);
    expect(at.read("pkg")).toBe("a file");
  });
});

describe.skipIf(!cgroup)("a checkout's first lot", () => {
  /** A disk that was made with a checkout, and a lot that changes it and brings the packages. */
  const LOT = [
    [[{ path: "src/old", kind: "gone" }, ""] as [Partial<Entry>, string], file("src/changed", "theirs"), file("src/new/file", "new")],
    [file("node_modules/a/index.js", "a"), to("node_modules/.bin/a", "../a/index.js")],
  ];
  async function checkout(unpack: string | undefined, before = (_: At) => {}) {
    after = BASE;
    const at = await setup({ unpack });
    await at.place.close();
    rmSync(at.options.state, { recursive: true });
    mkdirSync(at.file("src"));
    for (const name of ["keep", "src/old", "src/changed", "src/kept"]) at.write(name, `${name} of the checkout`);
    for (const name of ["keep", "src/old", "src/changed", "src/kept"]) utimesSync(at.file(name), 1, 1);
    await at.open();
    before(at);
    const move = spyOn(Tree.prototype, "move");
    try {
      const keeper = await restore(at, LOT);
      await keeper.gate();
      return { at, keeper, moved: move.mock.calls.map(([, path]) => path.slice(at.work.length + 1)) };
    } finally {
      move.mockRestore();
    }
  }

  test("leaves what it doesn't name, and brings each folder that is new whole", async () => {
    const one = await checkout(undefined);
    const { at, keeper, moved } = await checkout(UNPACK);
    expect(moved).toEqual(["src/new", "node_modules"]);
    expect(tree(at.work)).toEqual(tree(one.at.work));
    expect([at.read("keep"), at.read("src/kept"), at.read("src/changed")]).toEqual(["keep of the checkout", "src/kept of the checkout", "theirs"]);
    expect(existsSync(at.file("src/old"))).toBe(false);
    expect(keeper.own()).toEqual({});
  });

  test("brings nothing into a folder that was removed here in the meantime", async () => {
    const gone = (at: At) => rmSync(at.file("src"), { recursive: true });
    const one = await checkout(undefined, gone);
    const { at, keeper } = await checkout(UNPACK, gone);
    expect(names(at.work)).toEqual(["keep", "node_modules", "node_modules/.bin", "node_modules/.bin/a", "node_modules/a", "node_modules/a/index.js"]);
    expect(tree(at.work)).toEqual(tree(one.at.work));
    const refused = (of: Pick<typeof one, "at" | "keeper">) => of.keeper.of("got").flatMap((m) => m.refused as string[] ?? []).map((path) => relative(of.at.work, path)).toSorted();
    expect(refused({ at, keeper })).toEqual(["src/changed", "src/new/file"]);
    expect(refused(one)).toEqual(["src/changed", "src/new/file"]);
    expect(keeper.own()).toEqual(one.keeper.own());
  });
});

describe.skipIf(!cgroup)("a late lot", () => {
  let plain: ReturnType<typeof tree>;
  beforeAll(async () => {
    after = BASE;
    const at = await setup({ unpack: undefined });
    await restore(at);
    plain = tree(at.work);
    await tidy();
  });

  /** Sends it as a keeper does, with so many pieces on the way, for as long as the link is there. */
  const late = (keeper: ReturnType<typeof joined>, most = LATE) => {
    let over = false;
    done.push(() => (over = true));
    void (async () => {
      for (const i of PIECES.keys()) {
        while (!over && !keeper.closed && keeper.of("piece").length <= i - most) await Bun.sleep(1);
        if (over || keeper.closed) return;
        keeper.send(i, PIECES, false, { late: true });
      }
    })();
  };
  /** A place whose thread waits with its first piece until it is let go. With `then`, that runs in it first. */
  async function held(then = "") {
    after = BASE;
    const at = await setup();
    await at.place.close();
    const [program, go, prio] = ["held.ts", "go", "priority"].map((name) => join(at.dir, name)) as [string, string, string];
    writeFileSync(program, `import { parentPort } from "node:worker_threads";
import { existsSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
const nap = new Int32Array(new SharedArrayBuffer(4));
const on = parentPort!.on.bind(parentPort!);
let n = 0;
parentPort!.on = (name, take) => on(name, (message) => {
  if (!n++) {
    writeFileSync(${JSON.stringify(prio)}, String(getPriority()));
    while (!existsSync(${JSON.stringify(go)})) Atomics.wait(nap, 0, 0, 5);
    ${then}
  }
  take(message);
});
await import(${JSON.stringify(UNPACK)});
`);
    await at.open({ unpack: program });
    done.push(() => writeFileSync(go, ""));
    return Object.assign(at, { program, go: () => writeFileSync(go, ""), priority: () => readFileSync(prio, "utf8") });
  }
  const building = (at: Awaited<ReturnType<typeof held>>) => waitFor(() => existsSync(join(at.dir, "priority")), 5_000, "the thread to begin");
  const whole = async (at: At, keeper: ReturnType<typeof joined>) => {
    await keeper.heard("got");
    expect(tree(at.work)).toEqual(plain);
    await keeper.gate(9);
    expect(keeper.own()).toEqual({});
    await waitFor(() => !aside(at).length, 5_000, "nothing left aside");
  };

  test("is built while the place does everything else, and after it", async () => {
    const own = getPriority();
    const at = await held();
    const keeper = joined(at);
    expect(await keeper.heard("ready")).toMatchObject({ late: true });
    late(keeper);
    await building(at);
    expect([at.priority(), getPriority()]).toEqual(["19", own]);
    await keeper.gate();
    keeper.say(run(at, "echo made > made"));
    expect(await keeper.heard("end")).toMatchObject({ op: "1", result: { how: "exit", code: 0 } });
    // What isn't there yet is never said to be gone.
    expect(keeper.own()).toEqual({ made: "file" });
    expect(keeper.of("got")).toEqual([]);
    expect(names(at.work)).toEqual(["made"]);
    at.go();
    expect((await keeper.heard("got")).spent).toMatchObject({ entries: 14, places: 1 });
    expect(tree(at.work).filter(([path]) => path !== "made")).toEqual(plain);
    await keeper.gate(2);
    expect(keeper.own()).toEqual({ made: "file" });
  });

  test("that is cut off while it is built leaves nothing, and comes again", async () => {
    const at = await held();
    const first = joined(at);
    await first.heard("ready");
    late(first);
    await building(at);
    first.close();
    at.go();
    await waitFor(() => !aside(at).length, 5_000, "nothing left aside");
    expect(names(at.work)).toEqual([]);
    const keeper = joined(at);
    expect(await keeper.heard("ready")).toMatchObject({ us: after, late: true });
    late(keeper);
    await whole(at, keeper);
  });

  for (const pieces of [1, PIECES.length]) {
    test(`gives way to the same lot on a new link after ${pieces} pieces`, async () => {
      const at = await held();
      const first = joined(at);
      await first.heard("ready");
      for (let i = 0; i < pieces; i++) first.send(i, PIECES, false, { late: true });
      await building(at);
      const keeper = joined(at);
      at.go();
      expect(await keeper.heard("ready")).toMatchObject({ us: after });
      late(keeper);
      await whole(at, keeper);
      expect(first.of("got")).toEqual([]);
    });
  }

  test("is there before the next lot is, which builds on it", async () => {
    const at = await held();
    const keeper = joined(at);
    await keeper.heard("ready");
    late(keeper, PIECES.length);
    keeper.send(0, [[file("pkg/implied/deep/file", "newer")]], false, { no: after + 2, after: after + 1 });
    await building(at);
    at.go();
    await waitFor(() => keeper.of("got").some((m) => m.no === after + 2), 5_000, "both");
    expect(at.read("pkg/implied/deep/file")).toBe("newer");
    expect(at.read("pkg/a/one")).toBe("one");
    expect(keeper.of("got").map((m) => m.no)).toEqual([after + 1, after + 2]);
  });

  test("doesn't take the place of what was made there in the meantime", async () => {
    const ends = [];
    for (const by of ["one by one", "whole"]) {
      const at = by === "whole" ? await held() : await setup({ unpack: undefined });
      const keeper = joined(at);
      await keeper.heard("ready");
      const mine = () => {
        mkdirSync(at.file("pkg/a"), { recursive: true });
        at.write("pkg/a/one", "theirs");
        utimesSync(at.file("pkg/a/one"), 1, 1);
      };
      if (by === "one by one") mine();
      late(keeper);
      if (by === "whole") {
        await building(at as Awaited<ReturnType<typeof held>>);
        mine();
        (at as Awaited<ReturnType<typeof held>>).go();
      }
      const got = await keeper.heard("got");
      await keeper.gate();
      ends.push({ tree: tree(at.work), refused: (got.refused as string[]).map((path) => relative(at.work, path)), own: keeper.own() });
    }
    expect(ends[1]).toEqual(ends[0]!);
    expect(ends[1]!.refused).toContain("pkg/a/one");
    expect(ends[1]!.own).not.toContainValue("gone");
  });

  test("that the disk has no room for leaves the disk in use, and can come again", async () => {
    const at = await held(`throw Object.assign(new Error("no space"), { code: "ENOSPC" });`);
    await at.place.close();
    writeFileSync(at.program, `import { isMainThread } from "node:worker_threads";\nimport { ContentHash } from ${JSON.stringify(join(import.meta.dir, "../src/managed/hands/out.ts"))};\nimport ${JSON.stringify(UNPACK)};\nif (!isMainThread) ContentHash.prototype.push = () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); };\n`);
    await at.open({ unpack: at.program });
    const first = joined(at);
    await first.heard("ready");
    late(first);
    expect(await first.heard("refused")).toEqual({ t: "refused", why: "room" });
    expect([names(at.work), aside(at)]).toEqual([[], []]);
    await first.gate();
    const keeper = joined(at);
    // It won't be built beside everything else again.
    expect((await keeper.heard("ready")).late).toBeUndefined();
    late(keeper);
    await whole(at, keeper);
  });

  test("says when it is through with each piece, also of one that it can't build whole", async () => {
    for (const unpack of [UNPACK, undefined]) {
      const at = await setup({ unpack });
      const keeper = joined(at);
      expect((await keeper.heard("ready")).late).toBe(unpack ? true : undefined);
      for (const i of PIECES.keys()) {
        keeper.send(i, PIECES, false, { late: true });
        await waitFor(() => keeper.of("piece").length > i, 5_000, `piece ${i}`);
      }
      expect(keeper.of("piece")).toEqual([...PIECES.keys()].map((piece) => ({ t: "piece", no: after + 1, piece })));
      await whole(at, keeper);
    }
  });

  test("comes again after the thread that builds it ended", async () => {
    const at = await held("process.exit(1);");
    const first = joined(at);
    await first.heard("ready");
    late(first);
    at.go();
    expect(await first.heard("refused")).toMatchObject({ why: "files", detail: "EWORKER" });
    await waitFor(() => first.closed, 5_000, "the link's end");
    expect(names(at.work)).toEqual([]);
    const keeper = joined(at);
    await keeper.heard("ready");
    late(keeper);
    await whole(at, keeper);
  });

  for (const moved of [false, true]) {
    test(`comes again after the process was killed ${moved ? "with a folder moved and not written down" : "while it was built"}`, async () => {
      const at = await held();
      await at.place.close();
      at.options.unpack = moved ? UNPACK : at.program;
      const helper = await at.helper(moved ? { step: "whole" } : undefined);
      const first = joined(at);
      await first.heard("ready");
      late(first);
      if (!moved) {
        await building(at);
        helper.kill("SIGKILL");
      }
      await helper.exited;
      expect(first.of("got")).toEqual([]);
      at.apart = undefined;
      at.go();
      await at.open();
      const keeper = joined(at);
      expect(await keeper.heard("ready")).toMatchObject({ us: after });
      late(keeper);
      await keeper.heard("got");
      expect(tree(at.work)).toEqual(plain);
      await keeper.gate();
      expect(keeper.own()).not.toContainValue("gone");
    });
  }

  test("has nothing come back that a command moved out of it in the moment before the process was killed", async () => {
    after = BASE;
    const at = await setup();
    await at.place.close();
    const helper = await at.helper();
    const first = joined(at);
    await first.heard("ready");
    first.say(run(at, "until [ -e node_modules/last ]; do :; done; mv node_modules/last moved"));
    const pieces = Array.from({ length: 10 }, (_, piece) => Array.from({ length: 500 }, (_, i) => file(`node_modules/${piece}/${i}`, "x")));
    pieces.at(-1)!.push(file("node_modules/last", "last"));
    const all = (keeper: ReturnType<typeof joined>) => pieces.keys().forEach((i) => keeper.send(i, pieces, false, { late: true }));
    all(first);
    await waitFor(() => existsSync(at.file("moved")), 20_000, "the command", 1);
    helper.kill("SIGKILL");
    await helper.exited;
    expect(first.of("got")).toEqual([]);
    at.apart = undefined;
    await at.open();
    const keeper = joined(at);
    await keeper.heard("ready");
    all(keeper);
    await waitFor(() => keeper.of("got").length > 0, 20_000, "the lot");
    await keeper.gate();
    expect([existsSync(at.file("node_modules/last")), at.read("moved"), readdirSync(at.file("node_modules")).length]).toEqual([false, "last", 10]);
    expect(keeper.own()).toEqual({ moved: "file", "node_modules/last": "gone" });
  }, 60_000);

  test("leaves a folder that a command made its rights", async () => {
    const at = await held();
    const keeper = joined(at);
    await keeper.heard("ready");
    late(keeper);
    await building(at);
    keeper.say(run(at, "mkdir -p pkg && mkdir -m 700 pkg/a && echo mine > pkg/a/new"));
    expect(await keeper.heard("end")).toMatchObject({ result: { how: "exit", code: 0 } });
    at.go();
    await keeper.heard("got");
    await keeper.gate();
    expect(statSync(at.file("pkg/a")).mode & 0o777).toBe(0o700);
    expect([at.read("pkg/a/new"), at.read("pkg/a/one")]).toEqual(["mine\n", "one"]);
  });

  test("is hurried once something waits for it", async () => {
    const raise = spyOn(os, "setPriority").mockImplementation(() => {});
    try {
      const at = await held();
      const keeper = joined(at);
      await keeper.heard("ready");
      const pieces = [[file("pkg/one", "one")], [file("pkg/two", "two")]];
      for (const i of pieces.keys()) keeper.send(i, pieces, false, { late: true });
      await building(at);
      await keeper.gate();
      expect(raise).not.toHaveBeenCalled();
      keeper.send(0, [[file("pkg/one", "newer")]], false, { no: after + 2, after: after + 1 });
      await waitFor(() => raise.mock.calls.length > 0, 5_000, "the thread to be raised");
      const [thread, to] = raise.mock.calls[0]! as unknown as [number, number];
      expect([to, existsSync(`/proc/self/task/${thread}`), thread === process.pid]).toEqual([0, true, false]);
      at.go();
      await waitFor(() => keeper.of("got").some((m) => m.no === after + 2), 5_000, "both");
    } finally {
      raise.mockRestore();
    }
  });

  test("stops between two folders at its end", async () => {
    const dir = (await setup()).dir;
    const aside = join(dir, "built");
    mkdirSync(aside);
    const unpacking = new Unpacking(UNPACK, openSync(aside, constants.O_RDONLY | constants.O_DIRECTORY), undefined, true);
    const many = 20_000;
    await unpacking.add(Array.from({ length: many }, (_, i) => ({ folder: 0, at: `/${i}`, from: 0, entry: { path: `/x/${i}`, kind: "dir", mode: 0o755, size: 0 } as Entry })), new Uint8Array());
    await unpacking.idle();
    const mode = (i: number) => statSync(join(aside, "t0", String(i))).mode & 0o777;
    const built = unpacking.finish().catch((e: Error) => e.message);
    await waitFor(() => mode(0) === 0o755, 5_000, "the first folder", 1);
    await unpacking.stop();
    expect(mode(many - 1)).toBe(0o700);
    expect(await built).toBe("stopped");
  });

  test("ends with the place while it is built", async () => {
    const at = await held();
    const keeper = joined(at);
    await keeper.heard("ready");
    late(keeper);
    await building(at);
    const closing = at.place.close();
    at.go();
    await closing;
    expect(names(at.work)).toEqual([]);
    expect(keeper.of("got")).toEqual([]);
  });

  /** In two folders, with names so long that the rows take what those of an agent's packages do. */
  const LONG = Array.from({ length: 3 }, () => "a-long-name".repeat(20)).join("/");
  const MANY = Array.from({ length: 10 }, (_, piece) => Array.from({ length: 500 }, (_, i) => file(`${piece < 5 ? "node_modules" : "other"}/${piece}/${LONG}/${i}.js`, "x")));
  const many = (keeper: ReturnType<typeof joined>) => MANY.keys().forEach((i) => keeper.send(i, MANY, false, { late: true }));
  const full = () => Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });

  for (const moved of [0, 1]) {
    test(`leaves the place open and its room free when its rows can't be cleared, with ${moved} folders in their place`, async () => {
      const at = await setup();
      const { came } = State.prototype;
      const { move } = Tree.prototype;
      let isFull = true;
      let moves = 0;
      const spies = [
        spyOn(State.prototype, "came").mockImplementation(function (this: State, path) {
          if (isFull) throw full();
          came.call(this, path);
        }),
        spyOn(Tree.prototype, "move").mockImplementation(function (this: Tree, from, path) {
          if (isFull && ++moves > moved) throw full();
          return move.call(this, from, path);
        }),
      ];
      try {
        const first = joined(at);
        await first.heard("ready");
        const pieces = [[dir("one", 0o555), file("one/a", "a")], [file("two/b", "b")]];
        for (const i of pieces.keys()) first.send(i, pieces, false, { late: true });
        expect(await first.heard("refused")).toEqual({ t: "refused", why: "room" });
        for (const again of [false, true]) {
          if (again) await at.place.close();
          if (again) await at.open();
          const keeper = joined(at);
          expect(await keeper.heard("ready")).toMatchObject({ us: after });
          // Only the names of those that never came, by which it knows.
          expect(names(join(at.options.state, "in")).filter((name) => name.includes("/"))).toEqual([]);
          for (const i of pieces.keys()) keeper.send(i, pieces, false, { late: true });
          expect(await keeper.heard("refused")).toEqual({ t: "refused", why: "room" });
        }
        isFull = false;
        const keeper = joined(at);
        await keeper.heard("ready");
        for (const i of pieces.keys()) keeper.send(i, pieces, false, { late: true });
        await keeper.heard("got");
        await keeper.gate();
        expect(names(at.work)).toEqual(["one", "one/a", "two", "two/b"]);
        expect(keeper.own()).not.toContainValue("gone");
        expect(aside(at)).toEqual([]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  }

  // The full disk leaves a folder of the lot in one of two states, in which commands go on and change it: it is in its
  // place and the index has none or all of its rows, or it is still aside. Whatever comes next has to find what they did.
  const PKG = [[file("one/a", "a"), file("one/b", "b"), file("one/c", "c"), file("one/in/d", "d"), file("one/in/e", "e")], [file("two/f", "f")]];
  const CHANGES: Record<string, { script: string; own: Record<string, string>; disk: string[] }> = {
    "an edit, a removal and a move in it": {
      script: "echo mine > one/a; rm one/b; mv one/c out; mv one/in/d one/d; echo new > one/new",
      own: { "one/a": "file", "one/b": "gone", "one/c": "gone", out: "file", "one/in/d": "gone", "one/d": "file", "one/new": "file" },
      disk: ["one", "one/a", "one/d", "one/in", "one/in/e", "one/new", "out"],
    },
    "its removal": { script: "rm -r one", own: { one: "gone" }, disk: [] },
    "its move": { script: "mv one moved", own: { one: "gone", moved: "dir", "moved/a": "file", "moved/b": "file", "moved/c": "file", "moved/in": "dir", "moved/in/d": "file", "moved/in/e": "file" }, disk: ["moved", "moved/a", "moved/b", "moved/c", "moved/in", "moved/in/d", "moved/in/e"] },
  };
  /** A place whose database takes nothing more from `part` of the folder's coming on, until `frees`. */
  async function fullAt(part: "move" | "rows" | "more rows" | "came", pieces = PKG) {
    const again = (keeper: ReturnType<typeof joined>) => pieces.keys().forEach((i) => keeper.send(i, pieces, false, { late: true }));
    const at = await setup();
    const { move } = Tree.prototype;
    const { came } = State.prototype;
    const { putAll } = Files.prototype;
    let isFull = true;
    const spies = [
      spyOn(Tree.prototype, "move").mockImplementation(function (this: Tree, from, path) {
        if (isFull && part === "move") throw full();
        return move.call(this, from, path);
      }),
      spyOn(Files.prototype, "putAll").mockImplementation(function (this: Files, ...args) {
        if (isFull && (part === "rows" || (part === "more rows" && args[1][0]!.at))) throw full();
        putAll.apply(this, args);
      }),
      spyOn(State.prototype, "came").mockImplementation(function (this: State, path) {
        if (isFull) throw full();
        came.call(this, path);
      }),
    ];
    const first = joined(at);
    await first.heard("ready");
    again(first);
    expect(await first.heard("refused")).toEqual({ t: "refused", why: "room" });
    return { at, first, again, frees: () => void (isFull = false), [Symbol.dispose]: () => spies.forEach((spy) => spy.mockRestore()) };
  }
  const NEXT = ["a look", "a new link", "a new link before it and after it", "the lot again", "a new process"] as const;
  /** What the place says of its own after `next`, with room again, until it says that this was all. */
  async function goesOn({ at, first, again, frees }: Awaited<ReturnType<typeof fullAt>>, next: (typeof NEXT)[number], script: string) {
    let keeper = first;
    const links = [first];
    const anew = async () => {
      links.push((keeper = joined(at)));
      await keeper.heard("ready");
    };
    if (next.includes("before")) await anew();
    keeper.say(run(at, script));
    expect(await keeper.heard("end")).toMatchObject({ result: { how: "exit", code: 0 } });
    // As long as it can't be written down, nobody is told that this was all.
    keeper.say({ t: "gate", n: 7, check: true });
    expect(await keeper.heard("gated")).toMatchObject({ n: 7, incomplete: true });
    if (next !== "a new process") frees();
    else {
      await at.place.close();
      frees();
      await at.open();
    }
    if (next.includes("new")) await anew();
    if (next !== "the lot again") {
      await keeper.gate();
      expect(keeper.of("gated").at(-1)!.incomplete).toBeFalsy();
    }
    const own = () => Object.assign({}, ...links.map((l) => l.own())) as Record<string, string>;
    const said = next === "the lot again" ? undefined : own();
    again(keeper);
    await waitFor(() => keeper.of("got").length > 0, 5_000, "the lot");
    await keeper.gate(2);
    expect(aside(at)).toEqual([]);
    return { said, own: own(), disk: names(at.work).filter((name) => !/^two/.test(name)) };
  }

  for (const part of ["rows", "came"] as const) for (const [what, { script, own, disk }] of Object.entries(CHANGES)) for (const next of NEXT) {
    test(`hears of ${what} after the disk was full for its ${part}, by ${next}`, async () => {
      using at = await fullAt(part);
      const end = await goesOn(at, next, script);
      // Files that the index had no row of may be said too, as they are. Nothing else is gone.
      const isGone = (path: string) => end.own[path] === "gone" || (own.one === "gone" && end.own.one === "gone");
      for (const some of end.said ? [end.said, end.own] : [end.own]) {
        expect(some).toMatchObject(own);
        expect(Object.keys(some).filter((path) => some[path] === "gone" && own[path] !== "gone" && !(own.one && path.startsWith("one/")))).toEqual([]);
      }
      expect(isGone("one/in/e")).toBe(own.one === "gone");
      expect(end.disk).toEqual(disk);
    });
  }

  // The command goes on for long enough that a look in between has found what it did.
  const NAMED = [[dir("one"), dir("one/in"), dir("one/in/deep"), file("one/a", "a"), file("one/in/deep/d", "d")], [file("two/f", "f")]];
  const REPLACED: Record<string, { part: "rows" | "more rows"; pieces: typeof PKG; script: string; own: Record<string, string>; disk: string[] }> = {
    "a file in its place": { part: "rows", pieces: NAMED, script: "rm -r one; echo mine > one", own: { one: "file" }, disk: ["one"] },
    "a link in its place": { part: "rows", pieces: NAMED, script: "rm -r one; ln -s two one", own: { one: "link" }, disk: ["one"] },
    "a file in the place of a folder in it": { part: "rows", pieces: NAMED, script: "rm -r one/in; echo mine > one/in", own: { "one/in": "file" }, disk: ["one", "one/a", "one/in"] },
    "its removal, with more folders than are written down at once": {
      part: "more rows",
      pieces: [[dir("one"), ...Array.from({ length: 1_200 }, (_, i) => dir(`one/${i}`))], [file("two/f", "f")]],
      script: "rm -r one",
      own: { one: "gone" },
      disk: [],
    },
  };
  for (const [what, { part, pieces, script, own, disk }] of Object.entries(REPLACED)) for (const next of NEXT) {
    test(`says nothing of what was in it after ${what}, by ${next}`, async () => {
      using at = await fullAt(part, pieces);
      const end = await goesOn(at, next, `${script}; sleep 0.6`);
      for (const some of end.said ? [end.said, end.own] : [end.own]) {
        expect(some).toMatchObject(own);
        expect(Object.keys(some).filter((path) => some[path] !== "gone" && !disk.includes(path))).toEqual([]);
      }
      expect(end.disk).toEqual(disk);
    });
  }

  test("hears of a removal once when a new link comes at the end of its command, with room again", async () => {
    using full = await fullAt("rows");
    const { at, first, frees } = full;
    frees();
    first.say(run(at, "rm one/b"));
    const keepers = [first];
    for (let i = 0; i < 20 && !keepers.some((k) => k.of("end").length); i++) {
      keepers.push(joined(at));
      await Bun.sleep(3);
    }
    const last = joined(at);
    await last.heard("ready");
    await last.gate();
    expect(last.of("gated").at(-1)!.incomplete).toBeFalsy();
    const own = Object.assign({}, ...[...keepers, last].map((k) => k.own())) as Record<string, string>;
    expect(Object.keys(own).filter((path) => own[path] === "gone")).toEqual(["one/b"]);
    expect(aside(at)).toEqual([]);
  });

  for (const next of NEXT) {
    test(`keeps what a command made in the place of one that the full disk left aside, by ${next}`, async () => {
      using at = await fullAt("move");
      const end = await goesOn(at, next, "mkdir one && echo mine > one/a");
      if (end.said) expect(end.said).toEqual({ one: "dir", "one/a": "file" });
      expect(end.own).not.toContainValue("gone");
      expect(at.at.read("one/a")).toBe("mine\n");
      expect(end.disk).toEqual(["one", "one/a", "one/b", "one/c", "one/in", "one/in/d", "one/in/e"]);
    });
  }

  test("isn't taken for removed when the process is killed between clearing what came of it and its rows", async () => {
    after = BASE;
    const at = await setup();
    await at.place.close();
    const pieces = [[file("one/a", "a")], [file("two/b", "b")]];
    for (const step of ["moves", "rows"] as const) {
      const helper = await at.helper({ step }).catch(() => undefined);
      if (step === "moves") {
        const keeper = joined(at);
        await keeper.heard("ready");
        for (const i of pieces.keys()) keeper.send(i, pieces, false, { late: true });
      }
      await helper?.exited;
      expect(aside(at).sort()).toEqual(["t0", "t1"]);
    }
    expect(names(join(at.options.state, "in")).sort()).toEqual(["t0", "t1"]);
    at.apart = undefined;
    await at.open();
    const keeper = joined(at);
    await keeper.heard("ready");
    await keeper.gate();
    expect([keeper.own(), aside(at)]).toEqual([{}, []]);
  });

  // In a mount of its own (below), which takes a root.
  for (const kb of SMALL ? [1_000, 3_000, 6_000, 9_000, 12_000] : []) {
    test(`into a disk with ${kb} KB left comes whole or not at all, and the place goes on`, async () => {
      after = BASE;
      const at = await setup();
      const filler = join(at.dir, "filler");
      const free = () => {
        const { bavail, bsize } = statfsSync(at.dir);
        return bavail * bsize;
      };
      const comes = spyOn(State.prototype, "comes");
      const apply = Incoming.prototype.apply;
      const spy = spyOn(Incoming.prototype, "apply").mockImplementation(function (this: Incoming, ...args) {
        if (!existsSync(filler)) writeFileSync(filler, Buffer.alloc(Math.max(0, free() - kb * 1024), 1));
        return apply.apply(this, args);
      });
      try {
        const first = joined(at);
        await first.heard("ready");
        many(first);
        await waitFor(() => first.of("got").length + first.of("refused").length > 0, 30_000, "an answer");
        const got = first.of("got").length > 0;
        // Less than what the rows take is said before anything is written.
        if (!got) expect([first.of("refused"), comes.mock.calls.length, names(at.work)]).toEqual([[{ t: "refused", why: "room" }], 0, []]);
        if (kb !== 9_000) expect(got).toBe(kb > 9_000);
        for (const again of [false, true]) {
          if (again) await at.place.close();
          if (again) await at.open();
          const keeper = joined(at);
          expect(await keeper.heard("ready")).toMatchObject({ us: got ? after + 1 : after });
          expect([aside(at), keeper.own()]).toEqual([[], {}]);
        }
        // Once is enough: the building takes long on a busy machine.
        if (kb !== 6_000) return;
        rmSync(filler);
        spy.mockRestore();
        const keeper = joined(at);
        await keeper.heard("ready");
        many(keeper);
        await waitFor(() => keeper.of("got").length > 0, 30_000, "the lot");
        await keeper.gate();
        expect(keeper.own()).toEqual({});
      } finally {
        comes.mockRestore();
        spy.mockRestore();
      }
    }, 60_000);
  }
});

// Mounts take a root, which on most machines anybody can be in a namespace of its own.
const asRoot = SMALL || !cgroup ? undefined : Bun.spawnSync(["unshare", "-Urm", "true"]).exitCode === 0 ? ["unshare", "-Urm"] : process.env.GITHUB_ACTIONS ? ["sudo", "-n", "unshare", "-m"] : undefined;
test.skipIf(!asRoot)("a late lot into a small disk", async () => {
  const home = tempHome();
  const script = 'mount -t tmpfs -o size=300M none "$1" && TMPDIR="$1" FLEETD_TEST_SMALL_DISK=1 exec "$2" test "$3" -t "into a disk with"';
  const child = Bun.spawn([...asRoot!, "sh", "-c", script, "sh", home.dir, process.execPath, import.meta.path], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect([code, / 5 pass\b/.test(err)], err).toEqual([0, true]);
  } finally {
    home.done();
  }
}, 120_000);

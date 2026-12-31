// Runs on fixtures/reused-dir.c in its own mount namespace.
import { strict as assert } from "node:assert";
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Files } from "../src/managed/hands/files.ts";
import * as libc from "../src/managed/hands/libc.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { hashBytes, hashOf, outgoing } from "../src/managed/hands/out.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";

const mnt = Bun.argv[2]!;
const work = mnt + "/w";
const bin = mnt + "/bin";
const state = new State(":memory:", "d", 0, "a");
const notices = new Notices();
const tree = new Tree([{ path: work, dir: work }], bin);
const files = new Files(state, tree, notices, (path) => hashOf(tree, path), () => []);
const d = work + "/d";
const a = work + "/a";
const ab = a + "/b";
const abc = ab + "/c";

const probe = (dir: string) => {
  const fd = openSync(dir, libc.O_PATH | constants.O_DIRECTORY | libc.O_CLOEXEC);
  try {
    return libc.probeDeadDir(fd);
  } finally {
    closeSync(fd);
  }
};

const fill = (bytes: number, seed: number): Buffer => {
  const buf = Buffer.allocUnsafe(bytes);
  for (let i = 0; i < bytes; i += 4096) buf.fill((seed + (i >>> 12)) & 0xff, i, Math.min(i + 4096, bytes));
  return buf;
};

const spinMs = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
};

// 1. Ordinary remade folder across look + outgoing leaves no dead directory.
mkdirSync(d);
await files.first();
let after = 0;
for (const text of ["x", "next"]) {
  rmSync(d, { recursive: true });
  mkdirSync(d);
  writeFileSync(d + "/base", text);
  await files.look(true);
  const no = files.seal();
  const pieces = [...outgoing(files, tree, { no, after, seen: 0 })];
  assert.equal(pieces.map((p) => p.data.toString()).join(""), text);
  after = no;
}

// 2. Direct probeDeadDir + Tree.heal on a broken FUSE directory preserves mode (including umask-masked bits)
// and leaves living directories untouched.
process.umask(0o022);
rmSync(d, { recursive: true });
mkdirSync(d);
chmodSync(d, 0o775);
assert.equal(probe(d), "alive");
assert.equal(tree.heal(d), false);
assert.equal(tree.has(d), true); // holds d open in Tree.#held
rmSync(d, { recursive: true });
mkdirSync(d);
chmodSync(d, 0o775);
tree.forget(); // even after releasing, the kernel inode stays S_DEAD
assert.equal(probe(d), "dead");
assert.throws(() => writeFileSync(d + "/base", "dead"), { code: "ENOENT" });
assert.equal(tree.heal(d), true);
assert.equal(probe(d), "alive");
assert.equal(lstatSync(d).mode & 0o777, 0o775);
writeFileSync(d + "/base", "healed");
assert.equal(readFileSync(d + "/base", "utf8"), "healed");
// Living directory with files is untouched by heal().
assert.equal(tree.heal(d), false);
assert.equal(readFileSync(d + "/base", "utf8"), "healed");

// 3. Automatic healing at the end of a Files.steps() slice when d is remade while held in that slice.
await files.look(true);
await files.steps(
  (function* () {
    assert.deepEqual(tree.names(d), ["base"]); // holds d open in this slice
    rmSync(d, { recursive: true });
    mkdirSync(d);
    chmodSync(d, 0o750);
    assert.throws(() => writeFileSync(d + "/base", "mid-slice"), { code: "ENOENT" });
    yield;
  })(),
);
// Slice ended -> Files.heal() healed d automatically, preserving 0o750.
assert.equal(probe(d), "alive");
assert.equal(lstatSync(d).mode & 0o777, 0o750);
writeFileSync(d + "/base", "after-slice");
assert.equal(readFileSync(d + "/base", "utf8"), "after-slice");

// 4. Automatic healing at the end of an outgoing() piece when d is remade while outgoing holds d open.
await files.look(true);
{
  const no = files.seal();
  const origOpen = tree.open.bind(tree);
  let remade = false;
  tree.open = (path: string) => {
    const res = origOpen(path);
    if (!remade && path === d + "/base") {
      remade = true;
      rmSync(d, { recursive: true });
      mkdirSync(d);
      chmodSync(d, 0o755);
      assert.throws(() => writeFileSync(d + "/base", "mid-out"), { code: "ENOENT" });
    }
    return res;
  };
  const pieces = [...outgoing(files, tree, { no, after, seen: 0 })];
  tree.open = origOpen;
  after = no;
  assert.equal(remade, true);
  assert.ok(pieces.length >= 1);
  assert.equal(probe(d), "alive");
  writeFileSync(d + "/base", "after-out");
  assert.equal(readFileSync(d + "/base", "utf8"), "after-out");
}

// 5. Two-level and three-level ancestor S_DEAD: holding a/b or a/b/c pins `a`, and `rm -rf a && mkdir -p a/b`
// is healed top-down at slice end so `a` and its descendants are alive again.
mkdirSync(ab, { recursive: true });
writeFileSync(ab + "/base", "v1");
await files.look(true);
await files.steps(
  (function* () {
    assert.deepEqual(tree.names(ab), ["base"]); // holds a/b open -> pins `a` too
    rmSync(a, { recursive: true });
    mkdirSync(a);
    assert.equal(probe(a), "dead");
    assert.throws(() => mkdirSync(ab), { code: "ENOENT" });
    yield;
  })(),
);
assert.equal(probe(a), "alive");
mkdirSync(abc, { recursive: true });
writeFileSync(abc + "/base", "deep");
await files.look(true);
await files.steps(
  (function* () {
    assert.deepEqual(tree.names(abc), ["base"]); // holds a/b/c open -> pins `a/b` and `a`
    rmSync(a, { recursive: true });
    mkdirSync(a);
    assert.equal(probe(a), "dead");
    assert.throws(() => mkdirSync(ab), { code: "ENOENT" });
    yield;
  })(),
);
assert.equal(probe(a), "alive");
mkdirSync(abc, { recursive: true });
writeFileSync(abc + "/base", "deep-healed");
assert.equal(readFileSync(abc + "/base", "utf8"), "deep-healed");

// 6. Narrow madeFd window inside Tree.heal: remaking `d` while `madeFd` is open for chmod is healed again.
process.umask(0o022);
rmSync(d, { recursive: true });
mkdirSync(d);
chmodSync(d, 0o775);
await files.look(true);
{
  const origTraced = libc.traced;
  let injected = false;
  const { spyOn } = await import("bun:test");
  const spy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
    const res = origTraced(call, kind, fn, check);
    if (!injected && call === "chmod" && kind === "dir") {
      injected = true;
      // `madeFd` is still open right here -> remaking `d` makes it S_DEAD again.
      rmSync(d, { recursive: true });
      mkdirSync(d);
      assert.equal(probe(d), "dead");
    }
    return res;
  });
  try {
    await files.steps(
      (function* () {
        assert.equal(tree.has(d), true);
        rmSync(d, { recursive: true });
        mkdirSync(d);
        chmodSync(d, 0o775);
        assert.equal(probe(d), "dead");
        yield;
      })(),
    );
  } finally {
    spy.mockRestore();
  }
  assert.equal(injected, true);
  assert.equal(probe(d), "alive");
  writeFileSync(d + "/base", "after-madefd");
  assert.equal(readFileSync(d + "/base", "utf8"), "after-madefd");
}

// 7. Over 8 MiB outgoing(): nothing is open across piece yields, and remaking during part 0 or between parts heals cleanly.
rmSync(a, { recursive: true });
mkdirSync(ab, { recursive: true });
const big9 = fill(9 << 20, 17);
writeFileSync(ab + "/base", big9);
await files.look(true);
{
  const no = files.seal();
  const pieces = [...outgoing(files, tree, { no, after, seen: 0 })];
  after = no;
  const filePieces = pieces.filter((p) => p.message.entries.some((e) => e.path === ab + "/base"));
  assert.equal(filePieces.length, 2);
  assert.deepEqual(filePieces[0]!.message.entries.find((e) => e.path === ab + "/base")?.part, [0, 2]);
  assert.deepEqual(filePieces[1]!.message.entries.find((e) => e.path === ab + "/base")?.part, [1, 2]);
  const received = Buffer.concat(
    filePieces.map((p) => {
      let at = 0;
      for (const e of p.message.entries) {
        const slice = p.data.subarray(at, (at += e.size));
        if (e.path === ab + "/base") return slice;
      }
      return Buffer.alloc(0);
    }),
  );
  assert.equal(Buffer.compare(received, big9), 0);
}
// 7b. Remake `a` while outgoing() is suspended between part 0 and part 1 -> nothing is open, so `a` never goes S_DEAD.
writeFileSync(ab + "/base", fill(9 << 20, 29));
await files.look(true);
{
  const no = files.seal();
  const gen = outgoing(files, tree, { no, after, seen: 0 });
  const p0 = gen.next();
  assert.equal(p0.done, false);
  assert.deepEqual(p0.value.message.entries.find((e) => e.path === ab + "/base")?.part, [0, 2]);
  rmSync(a, { recursive: true });
  mkdirSync(ab, { recursive: true });
  assert.equal(probe(a), "alive");
  assert.equal(probe(ab), "alive");
  writeFileSync(ab + "/base", "replaced-between-parts");
  const rest = [];
  for (let n = gen.next(); !n.done; n = gen.next()) rest.push(n.value);
  after = no;
  const part1 = rest.flatMap((p) => p.message.entries).find((e) => e.path === ab + "/base");
  assert.deepEqual(part1?.part, [1, 2]);
  assert.equal(part1?.size, 0);
  assert.equal(files.get(ab + "/base")?.ino, 0);
  assert.equal(probe(a), "alive");
  assert.equal(probe(ab), "alive");
  await files.look(true);
  const no2 = files.seal();
  const retryPieces = [...outgoing(files, tree, { no: no2, after, seen: 0 })];
  after = no2;
  assert.equal(retryPieces.map((p) => p.data.toString()).join(""), "replaced-between-parts");
}
// 7c. Remake `a` while part 0's fd is open -> fd closes before yield* send(), so `a` is healed immediately at piece 0 yield.
writeFileSync(ab + "/base", fill(9 << 20, 41));
await files.look(true);
{
  const no = files.seal();
  const origOpen = tree.open.bind(tree);
  let remadePart0 = false;
  tree.open = (path: string) => {
    const res = origOpen(path);
    if (!remadePart0 && path === ab + "/base") {
      remadePart0 = true;
      rmSync(a, { recursive: true });
      mkdirSync(a);
      assert.equal(probe(a), "dead");
    }
    return res;
  };
  const gen = outgoing(files, tree, { no, after, seen: 0 });
  const p0 = gen.next();
  tree.open = origOpen;
  assert.equal(remadePart0, true);
  assert.equal(p0.done, false);
  assert.equal(probe(a), "alive"); // already healed at piece 0 yield!
  for (let n = gen.next(); !n.done; n = gen.next()) {}
  after = no;
  mkdirSync(ab, { recursive: true });
  writeFileSync(ab + "/base", "after-9m-part0");
  assert.equal(readFileSync(ab + "/base", "utf8"), "after-9m-part0");
}

// 8. Over 4 MiB hashOf(): closes fd before each yield so slice boundary heals `a` and pauses pin nothing.
const big5 = fill(5 << 20, 53);
writeFileSync(ab + "/base", big5);
await files.look(true);
{
  // 8a. Clean multi-chunk hash matches hashBytes().
  let got: string | undefined;
  await files.steps(
    (function* () {
      got = yield* hashOf(tree, ab + "/base");
    })(),
  );
  assert.equal(got, hashBytes(big5));

  // 8b. Remake `a` during chunk 0 read and force an 8 ms slice break before chunk 1 -> heals `a` at the slice break.
  const origOpen = tree.open.bind(tree);
  let remadeChunk0 = false;
  tree.open = (path: string) => {
    const res = origOpen(path);
    if (!remadeChunk0 && path === ab + "/base") {
      remadeChunk0 = true;
      rmSync(a, { recursive: true });
      mkdirSync(a);
      assert.equal(probe(a), "dead");
      spinMs(12); // force slice break on the yield after chunk 0
    }
    return res;
  };
  let hashAfterRemake: string | undefined = "sentinel";
  await files.steps(
    (function* () {
      hashAfterRemake = yield* hashOf(tree, ab + "/base");
    })(),
  );
  tree.open = origOpen;
  assert.equal(remadeChunk0, true);
  assert.equal(hashAfterRemake, undefined);
  assert.equal(probe(a), "alive");
  mkdirSync(ab, { recursive: true });
  writeFileSync(ab + "/base", big5);
  await files.look(true);

  // 8c. Remake `a` while hashOf() is paused between slices -> nothing open, `a` never goes S_DEAD, hashOf returns undefined.
  let healCalls = 0;
  let paused = false;
  let hashChanged: string | undefined = "sentinel";
  const origHeal = files.heal.bind(files);
  files.heal = () => {
    origHeal();
    if (!paused && ++healCalls === 1) {
      paused = true;
      rmSync(a, { recursive: true });
      mkdirSync(ab, { recursive: true });
      assert.equal(probe(a), "alive");
      assert.equal(probe(ab), "alive");
      writeFileSync(ab + "/base", "replaced-mid-hash");
    }
  };
  try {
    await files.steps(
      (function* () {
        const gen = hashOf(tree, ab + "/base");
        const first = gen.next();
        assert.equal(first.done, false);
        spinMs(12); // force slice break right after chunk 0's yield
        yield;
        // Slice resumed (after setImmediate where the remake ran) -> continue chunk 1.
        for (;;) {
          const n = gen.next();
          if (n.done) {
            hashChanged = n.value;
            break;
          }
          yield;
        }
      })(),
    );
  } finally {
    files.heal = origHeal;
  }
  assert.equal(paused, true);
  assert.equal(hashChanged, undefined);
  assert.equal(probe(a), "alive");
  assert.equal(probe(ab), "alive");
}

// 9. Tree.#judge across an 8 ms slice boundary: `Tree.forget()` closes `#held` before heal, so `a` heals mid-`known`.
rmSync(a, { recursive: true });
mkdirSync(ab, { recursive: true });
writeFileSync(ab + "/base", "judge-me");
await files.look(true);
{
  let aliveAfterSlice = false;
  await files.steps(
    tree.clear(ab + "/base", function* () {
      // `a/b` is still held in Tree.#held before the slice break -> remaking `a` makes it S_DEAD.
      rmSync(a, { recursive: true });
      mkdirSync(a);
      assert.equal(probe(a), "dead");
      spinMs(12); // force Files.steps() slice boundary at the yield below
      yield;
      // After the slice break, Files.heal() called tree.forget() and healed `a`!
      aliveAfterSlice = probe(a) === "alive";
      return true;
    }),
  );
  assert.equal(aliveAfterSlice, true);
  assert.equal(probe(a), "alive");
  mkdirSync(ab, { recursive: true });
  writeFileSync(ab + "/base", "after-judge");
  assert.equal(readFileSync(ab + "/base", "utf8"), "after-judge");
}

// 10. Small file hitting `needsCut` in outgoing(): `d/base` is NOT open across the yield before its piece.
writeFileSync(ab + "/base", fill((8 << 20) - 50, 67));
writeFileSync(d + "/base", "x".repeat(100));
await files.look(true);
{
  const no = files.seal();
  const gen = outgoing(files, tree, { no, after, seen: 0 });
  const p0 = gen.next();
  assert.equal(p0.done, false);
  // Piece 0 carried `a/b/base` and cut before `d/base` (100 bytes) -> nothing is open for `d`.
  assert.equal(p0.value.message.entries.some((e) => e.path === d + "/base"), false);
  rmSync(d, { recursive: true });
  mkdirSync(d);
  assert.equal(probe(d), "alive");
  writeFileSync(d + "/base", "remade-at-needs-cut");
  const rest = [];
  for (let n = gen.next(); !n.done; n = gen.next()) rest.push(n.value);
  after = no;
  assert.equal(probe(d), "alive");
  assert.equal(readFileSync(d + "/base", "utf8"), "remade-at-needs-cut");
  assert.ok(rest.length >= 1);
}

// 11. `mv a a_old && mkdir -p a/b`: moving `a` clears `watched(a)` even though no IN_IGNORED arrives,
// so opening and remaking `a/b` under the unwatched new `a` in the same slice still heals `a/b`.
await files.look(true);
assert.equal(notices.watched(a), true);
renameSync(a, work + "/a_old");
mkdirSync(ab, { recursive: true });
writeFileSync(ab + "/base", "under-new-a");
// Drain the move/create events before the slice starts so `takeDirEvents()` is empty for `a/b`.
files.markSlice();
assert.equal(notices.watched(a), false);
await files.steps(
  (function* () {
    assert.deepEqual(tree.names(ab), ["base"]); // holds new `a/b` open while new `a` has no watch
    rmSync(ab, { recursive: true });
    mkdirSync(ab);
    assert.equal(probe(ab), "dead");
    yield;
  })(),
);
assert.equal(probe(ab), "alive");
writeFileSync(ab + "/base", "healed-after-mv");
assert.equal(readFileSync(ab + "/base", "utf8"), "healed-after-mv");

notices.close();
await tree.close();
state.close();

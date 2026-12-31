// Runs on fixtures/reused-dir.c in its own mount namespace.
import { strict as assert } from "node:assert";
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Files } from "../src/managed/hands/files.ts";
import { O_CLOEXEC, O_PATH, probeDeadDir } from "../src/managed/hands/libc.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { hashOf, outgoing } from "../src/managed/hands/out.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";

const work = Bun.argv[2]!;
const state = new State(":memory:", "d", 0, "a");
const notices = new Notices();
const tree = new Tree([{ path: work, dir: work }], Bun.argv[3]!);
const files = new Files(state, tree, notices, (path) => hashOf(tree, path), () => []);
const d = work + "/d";

const probe = (dir: string) => {
  const fd = openSync(dir, O_PATH | constants.O_DIRECTORY | O_CLOEXEC);
  try {
    return probeDeadDir(fd);
  } finally {
    closeSync(fd);
  }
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
assert.equal(remade, true);
assert.ok(pieces.length >= 1);
assert.equal(probe(d), "alive");
writeFileSync(d + "/base", "after-out");
assert.equal(readFileSync(d + "/base", "utf8"), "after-out");

notices.close();
await tree.close();
state.close();

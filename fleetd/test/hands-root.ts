// A place that is root's, and commands of another user in it (managed_hands_computer.test.ts): what that user may do with
// the files, this process does as that user, and no more. Run as root, on a cgroup of its own.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Place } from "../src/managed/hands/place.ts";
import { launchHere } from "../src/managed/hands/run.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { FakeKeeper, FakeRecord, link } from "./fake-managed.ts";
import { tree } from "./hands-copy.ts";
import { waitFor } from "./helpers.ts";

const cgroup = process.argv[2]!;
const USER = 12_345;
const theirs = (path: string) => [lstatSync(path).uid, lstatSync(path).gid];
const PLAIN = [USER, USER];

/** `sudo`: the commands' user may become root, as on a computer. */
async function check(sudo: boolean): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "hands-root-"));
  chmodSync(base, 0o711);
  const work = join(base, "work");
  mkdirSync(work);
  chownSync(work, USER, USER);
  const file = (name: string) => join(work, name);
  const own = join(cgroup, sudo ? "sudo" : "box");
  mkdirSync(own);
  writeFileSync(join(own, "cgroup.subtree_control"), "+memory");
  const place = await Place.open({
    disk: "d1",
    state: join(base, "state"),
    files: [{ path: work, dir: work }],
    cgroup: own,
    output: { path: join(base, "output"), dir: join(base, "output") },
    owner: { uid: USER, gid: USER, ...(sudo && { sudo }) },
    launch: ({ argv, ...command }, leaf) => launchHere({ ...command, argv: ["setpriv", `--reuid=${USER}`, `--regid=${USER}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "--", ...argv] }, leaf),
  });
  try {
    const record = new FakeRecord("d1");
    const keeper = new FakeKeeper(record);
    const [a, b] = link();
    place.join(b);
    keeper.join(a);
    let n = 0;
    const run = async (script: string, before?: () => void) => {
      const op = `1.${++n}`;
      keeper.begin(op, ["/bin/sh", "-c", `${script}\nexit 0`], { cwd: work, env: { PATH: process.env.PATH! }, edits: { after: record.lot, to: record.lot } });
      before?.();
      await waitFor(() => !!record.ops.get(op)!.end, 10_000, `the end of ${op}`);
      assert.deepEqual(record.ops.get(op)!.end!.result, { how: "exit", code: 0 }, record.output(op)[1]);
      return record.output(op);
    };
    const answered = () => waitFor(() => record.us === record.lot, 5_000, "the edit to be answered");

    keeper.edit({ [file("a/in")]: "in" });
    // What it shuts to itself comes back, with its rights.
    assert.deepEqual(await run('id -u; id -G; cat a/in; echo x > shut; mkdir -p d/e; echo y > d/e/y; echo z > a/z; chmod 000 shut d; chmod 555 a'), [`${USER}\n${USER}\nin`, ""]);
    for (const name of ["a", "a/in"]) assert.deepEqual(theirs(file(name)), PLAIN);
    assert.deepEqual(["shut", "d/e/y", "a/z"].map((name) => record.text(file(name))), ["x\n", "y\n", "z\n"]);
    // An edit gets there too, and changes no rights but its own.
    keeper.edit({ [file("d/e/new")]: "new", [file("d/e/y")]: null, [file("a/in")]: "in 2", [file("shut")]: "shut 2" });
    await answered();
    assert.deepEqual([...record.refused], []);
    assert.deepEqual(["d", "a", "d/e/new", "a/in", "shut"].map((name) => lstatSync(file(name)).mode & 0o777), [0, 0o555, 0o644, 0o644, 0o644]);
    for (const name of ["d", "d/e/new", "a/in", "shut"]) assert.deepEqual(theirs(file(name)), PLAIN);
    assert.deepEqual([existsSync(file("d/e/y")), readFileSync(file("d/e/new"), "utf8"), readFileSync(file("a/in"), "utf8")], [false, "new", "in 2"]);
    keeper.edit({ [file("d")]: null });
    await answered();
    assert.equal(existsSync(file("d")), false);

    // What is another's, here root's: that user's own rights count.
    const secret = join(base, "secret");
    writeFileSync(secret, "root's", { mode: 0o600 });
    const others = () => {
      renameSync(secret, file("secret"));
      mkdirSync(file("roots/in"), { recursive: true });
      writeFileSync(file("roots/in/x"), "x");
      chmodSync(file("roots"), 0o700);
      writeFileSync(file("open"), "open");
    };
    const [, said] = await run("sleep 0.5", others);
    assert.equal(record.text(file("open")), "open");
    if (sudo) {
      assert.deepEqual([said, record.text(file("secret")), record.text(file("roots/in/x"))], ["", "root's", "x"]);
      keeper.edit({ [file("roots/in/new")]: "new", [file("secret")]: "edited" });
      await answered();
      assert.deepEqual([...record.refused], []);
      assert.deepEqual([theirs(file("roots/in/new")), theirs(file("secret")), theirs(file("roots"))], [PLAIN, PLAIN, [0, 0]]);
      keeper.edit({ [file("roots")]: null });
      await answered();
      assert.equal(existsSync(file("roots")), false);
    } else {
      assert.deepEqual([said, record.text(file("secret")), record.text(file("roots/in/x"))], [`fleetd: can't be read, so not brought back: ${file("roots")}, ${file("secret")}\n`, undefined, undefined]);
      keeper.edit({ [file("roots/in/new")]: "new", [file("roots")]: null, [file("open")]: "mine now" });
      await answered();
      assert.deepEqual([...record.refused.values()], [[file("roots/in/new"), file("roots")]]);
      assert.deepEqual([tree(file("roots")).map(([path]) => path), theirs(file("roots")), theirs(file("open"))], [["in", "in/x"], [0, 0], PLAIN]);
    }
    // What goes back is that user's too, and so is the folder made for it as its own went in that moment.
    keeper.edit({ [file("back/x")]: "x" });
    await answered();
    const { clear } = Tree.prototype;
    const { known } = Files.prototype;
    Tree.prototype.clear = function (...args) {
      Tree.prototype.clear = clear;
      appendFileSync(file("back/x"), " more");
      return clear.apply(this, args);
    };
    Files.prototype.known = function (...args) {
      Files.prototype.known = known;
      rmSync(file("back"), { recursive: true });
      return known.apply(this, args);
    };
    keeper.edit({ [file("back/x")]: null });
    await answered();
    assert.deepEqual([readFileSync(file("back/x"), "utf8"), theirs(file("back/x")), theirs(file("back"))], ["x more", PLAIN, PLAIN]);
    // And nothing of all that stays where this process keeps its own.
    await waitFor(() => tree(join(base, "state/bin")).every(([name]) => name === "note") && tree(join(base, "state/in")).length === 0, 5_000, "the bin to be empty");
    assert.equal(statSync(join(base, "state")).uid, 0);
    assert.match(readFileSync("/proc/self/status", "utf8"), /^Uid:(\t0){4}\nGid:(\t0){4}$/m);
  } finally {
    await place.close();
    rmSync(base, { recursive: true });
    Bun.spawnSync(["rmdir", own]);
  }
}

await check(false);
await check(true);
console.log("all of it");
process.exit(0);

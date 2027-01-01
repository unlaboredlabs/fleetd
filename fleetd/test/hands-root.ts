// A place that is root's, and commands of another user in it (managed_hands_computer.test.ts): what that user may do with
// the files, this process does as that user, and no more. Run as root, on a cgroup of its own.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Place } from "../src/managed/hands/place.ts";
import { launchHere } from "../src/managed/hands/run.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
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
  const tmp = join(base, "tmp");
  mkdirSync(tmp);
  chmodSync(tmp, 0o1777);
  const file = (name: string) => join(work, name);
  const tmpFile = (name: string) => join(tmp, name);
  const own = join(cgroup, sudo ? "sudo" : "box");
  mkdirSync(own);
  writeFileSync(join(own, "cgroup.subtree_control"), "+memory");
  const place = await Place.open({
    disk: "d1",
    state: join(base, "state"),
    files: [{ path: work, dir: work }, { path: "/tmp", dir: tmp }],
    cgroup: own,
    output: { path: join(base, "output"), dir: join(base, "output") },
    owner: { uid: USER, gid: USER, ...(sudo && { sudo }) },
    launch: ({ argv, ...command }, leaf) => launchHere({ ...command, argv: ["setpriv", `--reuid=${USER}`, `--regid=${USER}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "--", ...argv] }, leaf),
  });
  try {
    const record = new FakeRecord("d1");
    const keeper = new FakeKeeper(record, { also: ["/tmp"] });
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
    // Deleting a file that the box already lacks under an owned 000 folder must not stall further lots.
    keeper.edit({ [file("d/missing")]: null });
    await answered();
    assert.deepEqual([...record.refused], []);
    keeper.edit({ [file("d")]: null });
    await answered();
    assert.equal(existsSync(file("d")), false);

    // Owned 555 and 000 folders directly under root-owned /tmp (01777) can be removed and replaced,
    // and missing deletes under a 000 folder in /tmp succeed too.
    await run(`mkdir -p ${tmp}/ro ${tmp}/shut ${tmp}/rep ${tmp}/zero; echo r > ${tmp}/ro/f; echo s > ${tmp}/shut/g; echo p > ${tmp}/rep/h; echo z > ${tmp}/zero/f; chmod 555 ${tmp}/ro ${tmp}/rep; chmod 000 ${tmp}/shut ${tmp}/zero`);
    keeper.edit({ "/tmp/zero/missing": null, "/tmp/ro": null, "/tmp/shut": null, "/tmp/rep": "replaced" });
    await answered();
    assert.deepEqual([...record.refused], []);
    assert.deepEqual([existsSync(tmpFile("ro")), existsSync(tmpFile("shut")), readFileSync(tmpFile("rep"), "utf8"), lstatSync(tmpFile("zero")).mode & 0o777], [false, false, "replaced", 0]);
    keeper.edit({ "/tmp/zero": null });
    await answered();
    assert.equal(existsSync(tmpFile("zero")), false);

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

    // Another user's (root's) entries and symlinks directly under /tmp: never removed, replaced, entered, or followed without sudo.
    const outside = join(base, "outside");
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "secret"), "outside-secret");
    await run(`mkdir -p ${tmp}/mine; echo m > ${tmp}/mine/keep; chmod 555 ${tmp}/mine; ln -s ${outside} ${tmp}/outlink`);
    mkdirSync(tmpFile("rootro"));
    writeFileSync(tmpFile("rootro/x"), "rootro");
    chmodSync(tmpFile("rootro"), 0o555);
    mkdirSync(tmpFile("rootsecret"), { mode: 0o700 });
    writeFileSync(tmpFile("rootsecret/s"), "rootsecret");
    writeFileSync(tmpFile("rootfile"), "rootfile", { mode: 0o600 });
    symlinkSync(tmpFile("mine"), tmpFile("rootlink"));
    await run(`ln -s ${tmp}/rootro ${tmp}/userlink`);
    if (!sudo) {
      keeper.edit({
        "/tmp/rootro": null,
        "/tmp/rootsecret/s": null,
        "/tmp/rootfile": "hijack",
        "/tmp/rootlink": null,
        "/tmp/userlink/x": null,
        "/tmp/outlink/secret": null,
        "/tmp/ok": "ok",
      });
      await answered();
      assert.deepEqual(record.refused.get(record.lot), ["/tmp/rootro", "/tmp/rootsecret/s", "/tmp/rootfile", "/tmp/rootlink"]);
      keeper.edit({ "/tmp/userlink": "link-replaced", "/tmp/outlink": null });
      await answered();
      assert.deepEqual(
        [
          readFileSync(tmpFile("rootro/x"), "utf8"),
          readFileSync(tmpFile("rootsecret/s"), "utf8"),
          readFileSync(tmpFile("rootfile"), "utf8"),
          lstatSync(tmpFile("rootlink")).isSymbolicLink(),
          readFileSync(tmpFile("mine/keep"), "utf8"),
          readFileSync(join(outside, "secret"), "utf8"),
          readFileSync(tmpFile("userlink"), "utf8"),
          existsSync(tmpFile("outlink")),
          readFileSync(tmpFile("ok"), "utf8"),
        ],
        ["rootro", "rootsecret", "rootfile", true, "m\n", "outside-secret", "link-replaced", false, "ok"],
      );
    } else {
      assert.equal(readlinkSync(tmpFile("rootlink")), tmpFile("mine"));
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

/** A new disk's folders, which a thread builds: they are that user's, and nothing in them was ever anyone else's to change. */
async function first(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "hands-root-"));
  chmodSync(base, 0o711);
  const work = join(base, "work");
  mkdirSync(work);
  chownSync(work, USER, USER);
  const own = join(cgroup, "first");
  mkdirSync(own);
  const place = await Place.open({
    disk: "d1",
    state: join(base, "state"),
    files: [{ path: work, dir: work }],
    cgroup: own,
    output: { path: join(base, "output"), dir: join(base, "output") },
    owner: { uid: USER, gid: USER },
    unpack: join(import.meta.dir, "../src/managed/hands/unpack.ts"),
  });
  const { move } = Tree.prototype;
  let whole = 0;
  Tree.prototype.move = function (...args) {
    const moved = move.apply(this, args);
    if (moved) whole++;
    return moved;
  };
  try {
    const [a, b] = link();
    place.join(b);
    const said: string[] = [];
    const reader = new Reader(keeperward);
    a.listen({ closed: () => {}, bytes: (chunk) => void said.push(...reader.push(chunk).map(({ message }) => message.t)) });
    a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    const at = (name: string) => join(work, name);
    a.send(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, initial: true, entries: [
      { path: at("p/shut"), kind: "dir", mode: 0, size: 0 },
      { path: at("p/shut/in"), kind: "file", mode: 0o400, mtime: 1_000, size: 2 },
      { path: at("p/link"), kind: "link", size: 4 },
      // Looked at and then kept beside the folder, in the same moment.
      { path: at("top"), kind: "file", mode: 0o600, mtime: 1_000, size: 3 },
    ] }, Buffer.from("inshuttop")));
    await waitFor(() => said.includes("got"), 10_000, "the answer");
    assert.equal(whole, 1);
    for (const name of ["p", "p/shut", "p/shut/in", "p/link", "top"]) assert.deepEqual(theirs(at(name)), PLAIN);
    assert.deepEqual(["p", "p/shut", "p/shut/in"].map((name) => lstatSync(at(name)).mode & 0o777), [0o755, 0, 0o400]);
    assert.equal(statSync(join(base, "state")).uid, 0);
  } finally {
    Tree.prototype.move = move;
    await place.close();
    rmSync(base, { recursive: true });
    Bun.spawnSync(["rmdir", own]);
  }
}

await first();
await check(false);
await check(true);
console.log("all of it");
process.exit(0);

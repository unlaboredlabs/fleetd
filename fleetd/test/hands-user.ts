// Root/user-namespace child checks for `User` (managed_hands_user.test.ts): another thread spawned during `User.as()`
// inherits empty effective capabilities permanently, and constructing another `User` afterwards must keep the process
// alive without dropping `User.as()`'s supplementary-group and permission guarantees.
import assert from "node:assert/strict";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCapabilities, setFsGroup, setFsUser } from "../src/managed/hands/libc.ts";
import { User } from "../src/managed/hands/user.ts";

const { i32, u64, ptr: pointer } = FFIType;
const libc = dlopen("libc.so.6", {
  pthread_create: { args: [pointer, pointer, pointer, pointer], returns: i32 },
  dlsym: { args: [pointer, pointer], returns: pointer },
  setgroups: { args: [u64, pointer], returns: i32 },
}).symbols;

const USER = 12_345;
const EXTRA_GID = 12_346;
const mode = process.argv[2] ?? "thread";

function statusField(text: string, key: string): string {
  const match = text.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"));
  assert.ok(match, `missing ${key} in status`);
  return match[1]!.trim();
}

function caplessThreads(): number {
  const selfTid = String(process.pid);
  let count = 0;
  for (const tid of readdirSync("/proc/self/task")) {
    if (tid === selfTid) continue;
    try {
      const status = readFileSync(`/proc/self/task/${tid}/status`, "utf8");
      if (statusField(status, "CapEff") === "0000000000000000") count++;
    } catch {}
  }
  return count;
}

function expectDenied(work: () => unknown, what: string): void {
  let code: string | undefined;
  try {
    work();
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code;
  }
  assert.equal(code, "EACCES", `expected EACCES for ${what}, got ${code ?? "no error"}`);
}

function hot(n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s = (s + i * 3) | 0;
  return s;
}

function makeFixture(): { base: string; rootOnly: string; work: string } {
  const base = mkdtempSync(join(tmpdir(), "hands-user-"));
  chmodSync(base, 0o711);
  const rootOnly = join(base, "root-only");
  writeFileSync(rootOnly, "root", { mode: 0o600 });
  const work = join(base, "work");
  mkdirSync(work, { mode: 0o700 });
  chownSync(work, USER, USER);
  return { base, rootOnly, work };
}

if (mode === "thread") {
  const { base, rootOnly, work } = makeFixture();
  let worker: Worker | undefined;
  try {
    const u1 = new User({ uid: USER, gid: USER });
    const pauseFn = libc.dlsym(null, ptr(Buffer.from("pause\0")));
    assert.ok(pauseFn, "dlsym(pause) failed");
    const tid = new BigUint64Array(1);
    u1.as(() => {
      assert.equal(libc.pthread_create(ptr(tid), null, pauseFn, null), 0);
      worker = new Worker(URL.createObjectURL(new Blob(["setInterval(() => {}, 1000);"], { type: "application/javascript" })));
    });
    for (let i = 0; i < 100 && caplessThreads() < 2; i++) await Bun.sleep(20);
    assert.ok(caplessThreads() >= 2, `expected at least 2 capless threads, saw ${caplessThreads()}`);

    // Constructing another User after threads diverged must not abort the process.
    const u2 = new User({ uid: USER, gid: USER });
    for (const [i, u] of [u1, u2].entries()) {
      const target = join(work, `made-${i}`);
      u.as(() => {
        assert.equal(setFsUser(-1), USER);
        assert.equal(setFsGroup(-1), USER);
        expectDenied(() => readFileSync(rootOnly), `root-only via u${i + 1}`);
        writeFileSync(target, `u${i + 1}`);
      });
      const st = lstatSync(target);
      assert.deepEqual([st.uid, st.gid], [USER, USER]);
    }
    assert.equal(readFileSync(rootOnly, "utf8"), "root");
  } finally {
    worker?.terminate();
    rmSync(base, { recursive: true, force: true });
  }
} else if (mode === "stress") {
  const { base, rootOnly, work } = makeFixture();
  try {
    let acc = 0;
    for (let round = 0; round < 20; round++) {
      const user = new User({ uid: USER, gid: USER });
      user.as(() => {
        for (let k = 0; k < 2000; k++) acc += hot(1000);
        const objs: unknown[] = [];
        for (let i = 0; i < 100_000; i++) objs.push({ i, round, pair: [i, round] });
        Bun.gc(true);
        if (acc === -1) console.error(objs.length);
        writeFileSync(join(work, `f-${round}`), String(round));
      });
      const st = lstatSync(join(work, `f-${round}`));
      assert.deepEqual([st.uid, st.gid], [USER, USER]);
    }
    assert.ok(caplessThreads() >= 1, `expected engine threads spawned in as(), saw ${caplessThreads()}`);
    const last = new User({ uid: USER, gid: USER });
    last.as(() => {
      expectDenied(() => readFileSync(rootOnly), "root-only after stress");
      assert.equal(setFsUser(-1), USER);
      assert.equal(setFsGroup(-1), USER);
    });
    assert.equal(readFileSync(rootOnly, "utf8"), "root");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
} else if (mode === "groups") {
  const { base, rootOnly, work } = makeFixture();
  try {
    const extra = new Uint32Array([EXTRA_GID]);
    assert.equal(libc.setgroups(1, ptr(extra)), 0);
    assert.ok(statusField(readFileSync("/proc/self/status", "utf8"), "Groups").split(/\s+/).includes(String(EXTRA_GID)));

    const byExtra = join(base, "by-extra");
    writeFileSync(byExtra, "extra");
    chownSync(byExtra, 0, EXTRA_GID);
    chmodSync(byExtra, 0o640);

    const byGroup = join(base, "by-group");
    writeFileSync(byGroup, "group");
    chownSync(byGroup, 0, USER);
    chmodSync(byGroup, 0o640);

    const byOwner = join(base, "by-owner");
    writeFileSync(byOwner, "owner");
    chownSync(byOwner, USER, USER);
    chmodSync(byOwner, 0o600);

    const u = new User({ uid: USER, gid: USER });
    assert.equal(statusField(readFileSync("/proc/self/status", "utf8"), "Groups"), "");

    u.as(() => {
      assert.equal(setFsUser(-1), USER);
      assert.equal(setFsGroup(-1), USER);
      expectDenied(() => readFileSync(byExtra), "supplementary group file");
      expectDenied(() => readFileSync(rootOnly), "root-only file");
      assert.equal(readFileSync(byGroup, "utf8"), "group");
      assert.equal(readFileSync(byOwner, "utf8"), "owner");
      writeFileSync(join(work, "made"), "ok");
    });

    const st = lstatSync(join(work, "made"));
    assert.deepEqual([st.uid, st.gid], [USER, USER]);
    assert.equal(readFileSync(rootOnly, "utf8"), "root");
    assert.match(readFileSync("/proc/self/status", "utf8"), /^Uid:(\t0){4}\nGid:(\t0){4}$/m);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }

  // Fails closed when capabilities cannot drop supplementary groups.
  setCapabilities(new Uint32Array(6));
  assert.throws(() => new User({ uid: USER, gid: USER }), /the groups can't be changed/);
} else {
  throw new Error(`unknown mode: ${mode}`);
}

console.log("ok");
process.exit(0);

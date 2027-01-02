// Managed hands throughput invariants: 8 MiB pieces with 4 MiB hash compatibility,
// restart-safe empty-bin fast path in `settle()`, own-notice consumption in `files.put()`,
// and batched `tree.as` in `Incoming.add()` that still yields outside `tree.as`.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Incoming } from "../src/managed/hands/in.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { ContentHash, hashBytes, hashOf, outgoing } from "../src/managed/hands/out.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import type { Entry, Lot } from "../src/shared/managed/files.ts";
import { CHECKOUTS_MOST } from "../src/shared/managed/parts.ts";
import { encode, LIMITS } from "../src/shared/managed/wire.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function makeHarness() {
  const root = join(process.env.TMPDIR ?? "/tmp", `hands-throughput-${crypto.randomUUID()}`);
  const work = join(root, "work");
  const bin = join(root, "bin");
  const aside = join(root, "aside");
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(aside, { recursive: true });
  const state = new State(join(root, "state.db"), "disk1", 0, "r1");
  const tree = new Tree([{ path: "/work", dir: work }], bin);
  const notices = new Notices();
  const files = new Files(state, tree, notices, (p) => hashOf(tree, p), () => []);
  await files.first();
  const incoming = new Incoming(files, tree, aside, undefined);
  const close = async () => {
    incoming.close();
    notices.close();
    await tree.close();
    state.db.close();
    rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { root, work, bin, aside, state, tree, notices, files, incoming, close };
}

test("outgoing packs up to 8 MiB per piece while keeping 4 MiB chunked content hashes compatible", async () => {
  const h = await makeHarness();
  const sixMiB = new Uint8Array(6 << 20);
  const tenMiB = new Uint8Array(10 << 20);
  for (let i = 0; i < sixMiB.length; i += 4096) sixMiB[i] = (i >> 12) & 0xff;
  for (let i = 0; i < tenMiB.length; i += 4096) tenMiB[i] = ((i >> 12) * 3) & 0xff;
  writeFileSync(join(h.work, "six.bin"), sixMiB);
  writeFileSync(join(h.work, "ten.bin"), tenMiB);

  expect(await h.files.look(true)).toBe(true);
  const no = h.files.seal();
  const pieces = [...outgoing(h.files, h.tree, { no, after: 0, seen: 0 })];

  // 6 MiB fits in a single 8 MiB piece; 10 MiB splits into 8 MiB + 2 MiB.
  const sixPieces = pieces.filter((p) => p.message.entries.some((e) => e.path === "/work/six.bin"));
  const tenPieces = pieces.filter((p) => p.message.entries.some((e) => e.path === "/work/ten.bin"));
  expect(sixPieces.length).toBe(1);
  expect(sixPieces[0]!.message.entries.find((e) => e.path === "/work/six.bin")?.part).toBeUndefined();
  expect(tenPieces.length).toBe(2);
  expect(tenPieces[0]!.data.length).toBe(LIMITS.dataBytes);
  expect(tenPieces[1]!.data.length).toBe((10 << 20) - LIMITS.dataBytes);

  // Stored hashes match 4 MiB-chunked hashBytes, hashOf, and ContentHash fed in 4 MiB chunks.
  const compatHash = (buf: Uint8Array) => {
    const c = new ContentHash();
    for (let at = 0; at < buf.length; at += 4 << 20) c.push(buf.subarray(at, at + (4 << 20)));
    return c.finish();
  };
  expect(h.files.get("/work/six.bin")?.hash).toBe(hashBytes(sixMiB));
  expect(h.files.get("/work/six.bin")?.hash).toBe(compatHash(sixMiB));
  expect(h.files.get("/work/ten.bin")?.hash).toBe(hashBytes(tenMiB));
  expect(h.files.get("/work/ten.bin")?.hash).toBe(compatHash(tenMiB));

  let fromDisk: string | undefined;
  const gen = hashOf(h.tree, "/work/ten.bin");
  for (let step = gen.next(); ; step = gen.next()) {
    if (step.done) {
      fromDisk = step.value;
      break;
    }
  }
  expect(fromDisk).toBe(h.files.get("/work/ten.bin")?.hash ?? undefined);
});

test("a growing log sends the bytes counted at each scan and catches up when writing stops", async () => {
  const { work, state, files, tree } = await makeHarness();
  files.work = { root: { path: "/work", dir: work }, most: CHECKOUTS_MOST };
  const path = "/work/log";
  const log = join(work, "log");
  writeFileSync(log, Buffer.alloc(5_000_000));
  const send = () => {
    const no = files.seal();
    const pieces = [...outgoing(files, tree, { no, after: state.meta.got, seen: 0 })];
    state.got(no);
    return Buffer.concat(pieces.map((p) => p.data));
  };

  // Each open falls after the next append, even on a quiet machine.
  const writer = setInterval(() => appendFileSync(log, "more\n"), 20);
  try {
    for (let i = 0; i < 2; i++) {
      await files.look(true);
      await files.fitWork(undefined);
      const { size, ino } = files.get(path)!;
      await Bun.sleep(30);
      const now = readFileSync(log);
      expect(now.length).toBeGreaterThan(size);
      const sent = send();
      expect(sent.length).toBe(size);
      expect(sent.equals(now.subarray(0, size))).toBeTrue();
      expect(files.get(path)).toMatchObject({ size, ino: -ino, hash: null });
    }
  } finally {
    clearInterval(writer);
  }

  await files.look(true);
  const complete = readFileSync(log);
  expect(send().equals(complete)).toBeTrue();
  expect(files.get(path)).toMatchObject({ size: complete.length, hash: hashBytes(complete) });
});

test("a rewritten growing file stays dirty and a replacement or shorter file waits for a new scan", async () => {
  const { work, state, files, tree } = await makeHarness();
  files.work = { root: { path: "/work", dir: work }, most: CHECKOUTS_MOST };
  for (const name of ["growing", "replaced", "shorter"]) writeFileSync(join(work, name), "old");
  await files.look(true);
  const no = files.seal();
  const { ino } = files.get("/work/growing")!;
  // The first send cached hashes, but the link closed before the keeper acknowledged it.
  Array.from(outgoing(files, tree, { no, after: 0, seen: 0 }));
  expect(files.get("/work/growing")?.hash).toBe(hashBytes(Buffer.from("old")));
  writeFileSync(join(work, "growing"), "new body");
  writeFileSync(join(work, "other"), "new");
  renameSync(join(work, "other"), join(work, "replaced"));
  writeFileSync(join(work, "shorter"), "x");
  for (let attempt = 0; attempt < 2; attempt++) {
    const [piece] = outgoing(files, tree, { no, after: 0, seen: 0 });
    expect(piece!.message.entries.map((e) => [e.path, e.size])).toEqual([["/work/growing", 3]]);
    expect(Buffer.from(piece!.data).toString()).toBe("new");
    expect(files.get("/work/growing")).toMatchObject({ size: 3, ino: -ino, hash: null });
  }
  state.got(no);
  await files.look(true);
  const [next] = outgoing(files, tree, { no: files.seal(), after: no, seen: 0 });
  expect(next!.message.entries.map((e) => [e.path, e.size])).toEqual([["/work/growing", 8], ["/work/replaced", 3], ["/work/shorter", 1]]);
  expect(files.get("/work/growing")?.hash).toBe(hashBytes(Buffer.from("new body")));
});

test("settle skips empty-bin peeks during apply, re-arms after bin writes, and still recovers after restart", async () => {
  const h = await makeHarness();
  let peekCalls = 0;
  let forgetCalls = 0;
  let healCalls = 0;
  const origPeek = h.tree.peek.bind(h.tree);
  h.tree.peek = (at) => {
    peekCalls++;
    return origPeek(at);
  };
  const origForget = h.tree.forget.bind(h.tree);
  h.tree.forget = () => {
    forgetCalls++;
    origForget();
  };
  const origHeal = h.files.heal.bind(h.files);
  h.files.heal = () => {
    healCalls++;
    origHeal();
  };

  // Apply 200 new files in 5 folders.
  const payload = new Uint8Array(512).fill(65);
  const entries: Entry[] = [];
  const chunks: Uint8Array[] = [];
  const mtime = Date.now() - 5_000;
  for (let d = 0; d < 5; d++) {
    for (let f = 0; f < 40; f++) {
      entries.push({ path: `/work/pkg-${d}/f-${f}.js`, kind: "file", mode: 0o644, mtime, size: payload.length });
      chunks.push(payload);
    }
  }
  const lot: Lot = { t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries };
  await h.incoming.add(lot, Buffer.concat(chunks));
  peekCalls = 0;
  forgetCalls = 0;
  healCalls = 0;
  const refused = await h.incoming.apply(lot);
  expect(refused).toEqual([]);
  // `steps()` inspects `bin` once at entry (3 peeks), then `caughtUp()` does 0 peeks across all 200 files (vs 603 before).
  expect(peekCalls).toBe(3);
  // Own file-move notices are consumed by `files.put()`, so forget runs only for folder switches/notices (~35 vs >450),
  // plus 2 calls per 8 ms `steps()` yield (`healSuspects` + re-opening the current folder) on a busy runner.
  expect(forgetCalls - healCalls * 2).toBeLessThan(60);

  // Overwriting an existing file uses `bin` and must re-arm `settle()` to check `bin` once more.
  const updated = new Uint8Array(512).fill(66);
  const lot2: Lot = {
    t: "lot",
    no: 2,
    after: 1,
    seen: 0,
    piece: 0,
    last: true,
    entries: [{ path: "/work/pkg-0/f-0.js", kind: "file", mode: 0o644, mtime: mtime + 1000, size: updated.length }],
  };
  await h.incoming.add(lot2, updated);
  peekCalls = 0;
  expect(await h.incoming.apply(lot2)).toEqual([]);
  // `put` replaced an existing file -> next settle inspects bin (3 peeks) and clears dirty again.
  for (const _ of h.tree.settle(h.incoming.known)) {
  }
  expect(peekCalls).toBeGreaterThanOrEqual(3);
  expect(readFileSync(join(h.work, "pkg-0/f-0.js"))[0]).toBe(66);

  // Concurrent local write to a placed file is still detected (never swallowed by own-notice consumption).
  writeFileSync(join(h.work, "pkg-0/f-1.js"), "local-edit");
  expect(await h.files.look(true)).toBe(true);
  expect(h.files.get("/work/pkg-0/f-1.js")?.lot).toBeGreaterThan(0);

  // Restart safety: a brand new `Tree` instance MUST inspect `bin` and recover a leftover `taken` entry.
  const recoveredPath = join(h.work, "recovered.txt");
  writeFileSync(join(h.bin, "taken"), "from-before-crash");
  writeFileSync(join(h.bin, "note"), JSON.stringify({ path: "/work/recovered.txt" }));
  const restarted = new Tree([{ path: "/work", dir: h.work }], h.bin);
  cleanups.push(() => restarted.close());
  for (const _ of restarted.settle(function* () {
    return false;
  })) {
  }
  expect(readFileSync(recoveredPath, "utf8")).toBe("from-before-crash");
});

test("Incoming.add batches tree.as per slice and yields outside tree.as", async () => {
  const h = await makeHarness();
  let asCalls = 0;
  let inAs = false;
  let yieldedOutsideAs = 0;
  const origAs = h.tree.as.bind(h.tree);
  h.tree.as = <T>(work: () => T): T => {
    asCalls++;
    inAs = true;
    try {
      return origAs(work);
    } finally {
      inAs = false;
    }
  };

  // Create enough small files to exceed TURN_MS (8 ms) so at least one yield happens.
  const payload = new Uint8Array(1024).fill(99);
  const entries: Entry[] = [];
  const chunks: Uint8Array[] = [];
  const mtime = Date.now() - 5_000;
  for (let i = 0; i < 2000; i++) {
    entries.push({ path: `/work/f-${i}.txt`, kind: "file", mode: 0o644, mtime, size: payload.length });
    chunks.push(payload);
  }
  const lot: Lot = { t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries };
  let done = false;
  const timer = (async () => {
    while (!done) {
      await new Promise(setImmediate);
      if (!done) {
        expect(inAs).toBe(false);
        yieldedOutsideAs++;
      }
    }
  })();

  await h.incoming.add(lot, Buffer.concat(chunks));
  done = true;
  await timer;

  // Batched far below 2000 per-file tree.as calls, and yielded to the event loop outside tree.as.
  expect(asCalls).toBeLessThan(200);
  expect(yieldedOutsideAs).toBeGreaterThan(0);
});

test("outgoing cuts before a symlink that would exceed LIMITS.dataBytes", async () => {
  const h = await makeHarness();
  const nearLimit = new Uint8Array(LIMITS.dataBytes - 8);
  writeFileSync(join(h.work, "a-near-limit.bin"), nearLimit);
  const target = "target-longer-than-eight-bytes";
  symlinkSync(target, join(h.work, "z-link"));

  expect(await h.files.look(true)).toBe(true);
  const no = h.files.seal();
  const pieces = [...outgoing(h.files, h.tree, { no, after: 0, seen: 0 })];

  expect(pieces.length).toBe(2);
  expect(pieces[0]!.data.length).toBe(LIMITS.dataBytes - 8);
  expect(pieces[0]!.message.entries.map((e) => e.path)).toEqual(["/work/a-near-limit.bin"]);
  expect(pieces[1]!.data.length).toBe(Buffer.byteLength(target));
  expect(pieces[1]!.message.entries.map((e) => e.path)).toEqual(["/work/z-link"]);
  for (const piece of pieces) {
    expect(piece.data.length).toBeLessThanOrEqual(LIMITS.dataBytes);
    expect(() => encode(piece.message, piece.data)).not.toThrow();
  }
  expect(h.files.get("/work/z-link")?.hash).toBe(Buffer.from(target).toString("base64"));
});

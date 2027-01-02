import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Place } from "../src/managed/hands/place.ts";
import { agents, type Plan } from "../src/managed/vm/guest/agents.ts";
import { ends, link, linked } from "../src/managed/vm/guest/link.ts";
import type { Pairs } from "../src/managed/vm/guest/pairs.ts";
import type { Files, Pair } from "../src/managed/vm/pair.ts";
import { Mux, NODE_CHANNELS, type Target } from "../src/node/sandbox/mux.ts";
import * as operations from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { tempHome } from "./helpers.ts";

const linux = test.skipIf(process.platform !== "linux");

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
}, 30_000);

async function machine() {
  const home = tempHome();
  cleanup.push(home.done);
  const work = join(home.dir, "work");
  fs.mkdirSync(work);
  const place = await Place.open({ disk: "d", state: join(home.dir, "state"), cgroup: home.dir, files: [{ path: "/work", dir: work }], output: { path: "/output", dir: join(home.dir, "output") } });
  cleanup.push(() => place.close());
  const [ours, theirs] = ends();
  link({
    joined() {},
    async make() {},
    async end() {},
    secrets() {},
    async tailnet() {},
    pairs: () => [],
    open(_pair, to) {
      if (to === "driver") return new PassThrough();
      const [near, far] = ends();
      place.join(linked(near));
      return far;
    },
  }).join(theirs);
  const pairs = Promise.withResolvers<void>();
  const mux = new Mux(ours, {
    control: (m) => {
      if (Array.isArray(m.ok)) pairs.resolve();
    },
    open: () => undefined,
    closed() {},
  });
  cleanup.push(() => mux.close("done"));
  const channel = (to: string, id: number) => {
    const [near, far] = ends();
    mux.open(NODE_CHANNELS + id, { agent: "a", make: 1, to } as unknown as Target, far);
    return near;
  };
  const sender = channel("hands", 0);
  const other = channel("driver", 1);
  const echo = Promise.withResolvers<void>();
  other.on("data", (chunk) => {
    if (chunk.toString() === "ping") echo.resolve();
  });
  const reader = new Reader(operations.keeperward);
  const ready = Promise.withResolvers<void>();
  const got = Promise.withResolvers<void>();
  sender.on("data", (chunk) => {
    for (const { message } of reader.push(chunk)) {
      if (message.t === "ready") ready.resolve();
      if (message.t === "got" && message.last) got.resolve();
    }
  });
  sender.write(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d", us: 0, own: 0 }));
  await ready.promise;
  const ping = () => {
    mux.control({ ask: "pairs", id: 1 });
    other.write("ping");
    return Promise.all([pairs.promise, echo.promise]);
  };
  return { work, place, sender, mux, channel, ping, got: got.promise };
}

function pieces(count: number, size: number, noise = 0) {
  const bytes = Buffer.alloc(size);
  randomBytes(noise).copy(bytes);
  return Array.from({ length: count }, (_, piece) => {
    bytes[size - 1] = piece + 1;
    const entries = [{ path: "/work/file", kind: "file", mode: 0o644, mtime: 1, size, part: [piece, count] }];
    return encode({ t: "lot", no: 1, after: 0, seen: 0, piece, last: piece === count - 1, entries }, bytes);
  });
}

linux("a single frame of packed pieces expands one at a time and leaves room for control and another channel", async () => {
  const data = Buffer.concat(pieces(48, 1 << 20));
  // Count unpacked pieces still waiting for a write. Let the spies release each buffer too.
  let waiting = 0;
  let peak = 0;
  let written = 0;
  const check = operations.placeward;
  const read = spyOn(operations, "placeward").mockImplementation((head, bytes) => {
    read.mockClear();
    if (head.t === "lot") peak = Math.max(peak, ++waiting);
    return check(head, bytes);
  });
  cleanup.push(() => read.mockRestore());
  const at = await machine();
  const append = fs.appendFileSync;
  const latency = Promise.withResolvers<number>();
  const write = spyOn(fs, "appendFileSync").mockImplementation((...args) => {
    write.mockClear();
    if (!written) {
      const start = performance.now();
      setImmediate(async () => {
        await at.ping();
        latency.resolve(performance.now() - start);
      });
    }
    Bun.sleepSync(25);
    append(...args);
    waiting--;
    written++;
  });
  cleanup.push(() => write.mockRestore());
  at.sender.write(data);
  await at.got;
  expect(await latency.promise).toBeLessThan(1000);
  expect(peak).toBe(1);
  expect(written).toBe(48);
  const file = Bun.file(join(at.work, "file"));
  expect(file.size).toBe(48 << 20);
  for (let n = 1; n <= 48; n++) expect((await file.slice((n << 20) - 1, n << 20).bytes())[0]).toBe(n);
}, 10_000);

for (const stop of ["link", "place"]) {
  linux(`a slow place holds the sender until the ${stop} closes, leaving the old file intact`, async () => {
    const at = await machine();
    const file = join(at.work, "file");
    fs.writeFileSync(file, "old");
    const source = linked(at.sender);
    // Enough packed bytes to fill the window and both ends of the channel several times over.
    const frames = pieces(64, 1 << 20, 32 << 10);
    const first = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    at.sender.on("end", closed.resolve).on("close", closed.resolve);
    const append = fs.appendFileSync;
    const write = spyOn(fs, "appendFileSync").mockImplementation((...args) => {
      write.mockClear();
      first.resolve();
      Bun.sleepSync(5);
      append(...args);
    });
    cleanup.push(() => write.mockRestore());
    let sent = 0;
    const sending = (async () => {
      for (const frame of frames) {
        if (at.sender.destroyed || at.sender.readableEnded) break;
        await source.send(frame);
        sent++;
      }
    })();
    await first.promise;
    await new Promise(setImmediate);
    const ahead = sent;
    const waiting = at.sender.writableNeedDrain;
    if (stop === "link") at.mux.close("interrupted");
    else await at.place.close();
    await Promise.all([closed.promise, sending]);
    await at.place.close();
    expect(ahead).toBeLessThan(32);
    expect(waiting).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("old");
  }, 10_000);
}

for (const cause of ["disk full", "reconnect"]) {
  linux(`control and other channels keep moving while a partial copy is discarded on ${cause}`, async () => {
    const at = await machine();
    const full = cause === "disk full";
    const staged = Promise.withResolvers<void>();
    const append = fs.appendFileSync;
    let writes = 0;
    const write = spyOn(fs, "appendFileSync").mockImplementation((...args) => {
      if (++writes === 33) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      append(...args);
      if (writes === 32) staged.resolve();
    });
    cleanup.push(() => write.mockRestore());

    // Slow deletions make a small lot exercise several turns even on a fast disk.
    let removed = 0;
    const atReply = Promise.withResolvers<number>();
    const remove = fs.rmSync;
    const drop = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (++removed === 1) setImmediate(() => void at.ping().then(() => atReply.resolve(removed)));
      Bun.sleepSync(2);
      remove(path, options);
    });
    cleanup.push(() => drop.mockRestore());

    const reply = full ? at.sender : at.channel("hands", 2);
    const reader = new Reader(operations.keeperward);
    const done = Promise.withResolvers<number>();
    reply.on("data", (chunk) => {
      for (const { message } of reader.push(chunk)) {
        if (full ? message.t === "refused" && message.why === "room" : message.t === "ready") done.resolve(removed);
      }
    });
    const entries = Array.from({ length: full ? 33 : 32 }, (_, i) => ({ path: `/work/${i}`, kind: "file", mode: 0o644, mtime: 1, size: 1 }));
    at.sender.write(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: false, entries }, Buffer.alloc(entries.length, 1)));
    await staged.promise;
    if (!full) reply.write(encode({ t: "hello", protocol: PROTOCOL, holder: 2, disk: "d", us: 0, own: 0 }));
    // The one that found the disk full is there too, and empty.
    expect(await done.promise).toBe(entries.length);
    expect(await atReply.promise).toBeLessThan(32);
    expect(fs.readdirSync(at.work)).toEqual([]);
  });
}

linux("the answer to a making says how long its folder took, and is true without one", async () => {
  const files = {} as Files;
  const pair = { stands: () => true, doors: { upstream: join(tmpdir(), `up-${process.pid}.sock`) }, async end() {} } as unknown as Pair;
  const all = { get: () => undefined, make: async (make: { fill?: (files: Files) => Promise<void> }) => (await make.fill?.(files), pair) } as unknown as Pairs;
  const filled: Files[] = [];
  const asked = agents(all, async (make) => ({
    ...({} as Plan),
    ...(make.folder ? { fill: async (into: Files) => void (await Bun.sleep(30), filled.push(into)) } : {}),
    stand: async () => ({ open: () => undefined, secrets() {}, async tailnet() {}, joined() {}, async close() {} }),
  }), () => false);
  const [ours, theirs] = ends();
  link(asked).join(theirs);
  const answers: Record<string, unknown>[] = [];
  const mux = new Mux(ours, { control: (m) => void answers.push(m), open: () => undefined, closed() {} });
  cleanup.push(() => mux.close("done"));
  const make = async (id: number, rest: object) => {
    mux.control({ id, ask: "make", make: 1, program: "claude", disk: "d", ...rest });
    while (!answers.some((m) => m.id === id)) await Bun.sleep(1);
    const answer = answers.find((m) => m.id === id)!;
    await asked.end({ agent: (rest as { agent: string }).agent, make: 1 });
    return answer;
  };
  const folder = { repo: "github.com/a/b", may: [], commit: "c", into: { branch: "main", commit: "c" } };
  const { ok } = await make(1, { agent: "a", folder });
  expect(filled).toEqual([files]);
  expect((ok as { folderMs: number }).folderMs).toBeGreaterThanOrEqual(25);
  expect(await make(2, { agent: "b" })).toEqual({ id: 2, ok: true });
});

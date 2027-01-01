// What a channel of a box's link may have in flight (src/node/sandbox/mux.ts), over a stand-in for a far and slow line:
// WINDOW of any channel, and more of one that carries files and asked for it as it was opened.
import { expect, test } from "bun:test";
import { Duplex } from "node:stream";
import { CHUNK, FRAME, Frames, Mux, type Target, WIDE, WINDOW } from "../../src/node/sandbox/mux.ts";

const MS = 100;
/** What a socket holds unsent before its sender waits, as the service's does. */
const UNSENT = 1 << 20;

/** Two ends of a line with `MS` there and back that carries `rate` bytes a second each way. */
function line(rate = Number.POSITIVE_INFINITY): [Duplex, Duplex] {
  class End extends Duplex {
    other!: End;
    #free = 0;
    constructor() {
      super({ writableHighWaterMark: UNSENT, readableHighWaterMark: 64 << 20 });
    }
    override _read() {}
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
      const now = performance.now();
      this.#free = Math.max(now, this.#free) + (chunk.length / rate) * 1000;
      const sent = this.#free - now;
      setTimeout(() => this.other.destroyed || this.other.push(chunk), sent + MS / 2);
      if (sent < 1) done();
      else setTimeout(done, sent);
    }
  }
  const [a, b] = [new End(), new End()];
  [a.other, b.other] = [b, a];
  return [a, b];
}

/** A file of `bytes` as whoever sends it hands it on: a piece at a time, as it is read. `read`: how much was. */
function file(bytes: number) {
  const one = Object.assign(
    new Duplex({
      read() {
        if (one.at >= bytes) return void this.push(null);
        one.at += CHUNK;
        this.push(Buffer.alloc(CHUNK));
      },
      write: (_chunk, _encoding, done) => done(),
    }),
    { at: 0 },
  );
  return one;
}

/** Whoever reads the other end: `all` once `bytes` came. `slow` takes nothing before `go`. */
function reader(bytes: number, slow = false) {
  const all = Promise.withResolvers<number>();
  let [came, held] = [0, slow];
  const waiting: (() => void)[] = [];
  const end = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      came += chunk.length;
      if (came >= bytes) all.resolve(performance.now());
      if (held) waiting.push(done);
      else done();
    },
  });
  return { end, all: all.promise, go: () => ((held = false), waiting.splice(0).forEach((done) => done())) };
}

/** As a side of before windows were asked for: it knows the target and nothing else that is in an OPEN. */
const before = (end: Duplex): Duplex => {
  const frames = new Frames();
  const near = new Duplex({
    read() {},
    write: (chunk: Buffer, _encoding, done) => void (end.write(chunk) ? done() : end.once("drain", done)),
    destroy: (error, done) => (end.destroy(), done(error)),
  });
  end.on("data", (chunk: Buffer) => {
    for (const { type, channel, payload } of frames.push(chunk)) {
      const { window: _, ...known } = type === FRAME.OPEN ? JSON.parse(String(payload)) : {};
      const body = type === FRAME.OPEN ? Buffer.from(JSON.stringify(known)) : payload;
      const head = Buffer.alloc(9);
      head.writeUInt8(type, 0), head.writeUInt32BE(channel, 1), head.writeUInt32BE(body.length, 5);
      near.push(Buffer.concat([head, body]));
    }
  });
  return near;
};

const hooks = (open: (channel: number, target: Target) => Duplex | undefined = () => undefined) => ({ control() {}, closed() {}, open });
const target = (window?: number): Target => ({ dial: { host: "127.0.0.1", port: 1 }, ...(window ? { window } : {}) });
const MB = 1 << 20;

test("files go as fast as the line both ways on a channel that asked for the room, and an end of before keeps to its own", async () => {
  /** Seconds for 8 MB there, and back, over a line without a limit of its own. */
  const took = async (window?: number, old = false) => {
    const [a, b] = line();
    const [there, back] = [reader(8 * MB), reader(8 * MB)];
    const [ours, its] = [file(8 * MB), file(8 * MB)];
    const join = (from: Duplex, to: Duplex) => Object.assign(from, { _write: to._write.bind(to) });
    new Mux(old ? before(b) : b, hooks(() => join(its, there.end)));
    const mux = new Mux(a, hooks());
    const from = performance.now();
    mux.open(2, target(window), join(ours, back.end));
    const seconds = await Promise.all([there.all, back.all].map(async (at) => ((await at) - from) / 1000));
    mux.close("done");
    return seconds as [number, number];
  };
  const [plain, wide, old] = await Promise.all([took(), took(WIDE), took(WIDE, true)]);
  // A window a round trip: 32 of them, and 2.
  for (const s of plain) expect(s).toBeGreaterThan(2.5);
  for (const s of wide) expect(s).toBeLessThan(2);
  // What goes to an end of before is as wide as we send it. What it sends is as before.
  expect(old[0]).toBeLessThan(2);
  expect(old[1]).toBeGreaterThan(2.5);
}, 20_000);

test("an end that asks for nothing, or for too much, gets no more than it may; one that isn't read holds its window and no more", async () => {
  for (const [asked, most] of [[undefined, WINDOW], [1, WINDOW], [WIDE, WIDE], [WIDE * 100, WIDE], ["9999999" as never, WINDOW]] as const) {
    const [a, b] = line();
    const { end, all, go } = reader(16 * MB, true);
    new Mux(b, hooks(() => end));
    const mux = new Mux(a, hooks());
    const sent = file(16 * MB);
    mux.open(2, target(asked), sent);
    await Bun.sleep(3 * MS);
    const waits = sent.at;
    // A piece or two more were read of the file, and wait where they are.
    expect(waits).toBeGreaterThanOrEqual(most);
    expect(waits).toBeLessThanOrEqual(most + 2 * CHUNK);
    await Bun.sleep(2 * MS);
    expect(sent.at).toBe(waits);
    go();
    if (most === WIDE) await all;
    mux.close("done");
  }
}, 20_000);

test("another channel's words get through while large copies fill a slow line, and each copy gets its turn", async () => {
  /** The longest that one of the words took, sent while `copies` run that were there first, and what came of each copy. */
  const run = async (copies: number, window?: number) => {
    const [a, b] = line(5 * MB);
    const came: number[] = [];
    const words = new Duplex({ read() {}, write: (_c, _e, done) => (came.push(performance.now()), done()) });
    const files = Array.from({ length: copies }, () => 0);
    const taken = (n: number) => new Duplex({ read() {}, write: (chunk: Buffer, _e, done) => ((files[n]! += chunk.length), done()) });
    new Mux(b, hooks((channel) => (channel === 100 ? words : taken(channel - 1))));
    const mux = new Mux(a, hooks());
    for (let n = 0; n < copies; n++) mux.open(n + 1, target(window), file(64 * MB));
    const says = new Duplex({ read() {}, write: (_c, _e, done) => done() });
    mux.open(100, target(), says);
    await Bun.sleep(1_500);
    const said: number[] = [];
    for (let n = 0; n < 35; n++) {
      said.push(performance.now());
      says.push(Buffer.from("word"));
      await Bun.sleep(50);
    }
    while (came.length < said.length) await Bun.sleep(10);
    mux.close("done");
    return { longest: Math.max(...said.map((at, n) => came[n]! - at)), files };
  };
  const [plain, wide, two] = await Promise.all([run(1), run(1, WIDE), run(2, WIDE)]);
  // What waits before a word is what the link hasn't sent yet, 0.2 s here, however long the copies go on, and nothing
  // without the room, as one window a round trip doesn't fill this line.
  const most = MS / 2 + (UNSENT / (5 * MB)) * 1000 + 300;
  for (const { longest } of [plain, wide, two]) expect(longest).toBeLessThan(most);
  expect(Math.min(...two.files)).toBeGreaterThan(Math.max(...two.files) / 2);
}, 20_000);

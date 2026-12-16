import { expect, test } from "bun:test";
import { AckFlow, FrameSender, MIN_KBPS } from "../src/hub/browser/flow.ts";
import { jpegSize, Pacer } from "../src/node/browser/fit.ts";
import { jpeg } from "../src/node/desktop/screen.ts";
import { ScreenLane } from "../src/node/link/screens.ts";
import { rawBytesOf } from "../src/node/screen/live.ts";
import { encoderArgs, MAX_KBPS, writeJpeg } from "../src/node/screen/x264.ts";

test("browser JPEG motion fits the link without moving clicks and returns to a sharp still", async () => {
  const width = 480;
  const pixels = new Uint8Array(width * width * 4);
  for (let index = 0; index < pixels.length; index++) pixels[index] = (index * 127) ^ (index >> 4);
  const source = await jpeg(pixels, width, width);
  const frame = { sessionId: "devbox", seq: 1, control: "human" as const, width, height: width, jpegB64: Buffer.from(source).toString("base64") };
  let now = 0;
  const pacer = new Pacer(() => now);
  expect(pacer.wait(undefined)).toBe(0);
  const fitted = await pacer.fit(undefined, frame, true);
  const bytes = Buffer.from(fitted.jpegB64!, "base64").length;
  expect(bytes).toBeLessThan(source.length);
  expect(rawBytesOf(fitted)?.length).toBe(bytes);
  expect(jpegSize(rawBytesOf(fitted)!)).toEqual([width / 2, width / 2]);
  expect([fitted.width, fitted.height]).toEqual([width, width]);
  expect(pacer.linkLimited(undefined)).toBe(false);
  expect(pacer.linkLimited(500)).toBe(true);
  expect(pacer.wait(undefined)).toBeCloseTo((bytes * 8) / MAX_KBPS);
  expect(pacer.wait(500)).toBeGreaterThanOrEqual((bytes * 8) / 500);
  now += pacer.wait(undefined);
  expect(pacer.wait(undefined)).toBe(0);
  expect(await pacer.fit(undefined, frame)).toBe(frame);
});

test("the browser encoder can delimit one JPEG without the next and clocks its rate limit at 60 fps", () => {
  const args = encoderArgs({ jpeg: [1280, 600] }, MAX_KBPS);
  expect(args[args.indexOf("-f") + 1]).toBe("mpjpeg");
  expect(args[args.indexOf("-r") + 1]).toBe("60");
  expect(args[args.indexOf("-maxrate") + 1]).toBe("2500k");
  const chunks: Uint8Array[] = [];
  const jpeg = Uint8Array.of(0xff, 0xd8, 0, 0xff, 0xd9);
  writeJpeg({ write: (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk) }, jpeg);
  const packet = Buffer.concat(chunks);
  const end = packet.indexOf("\r\n\r\n") + 4;
  const size = Number(/Content-Length: (\d+)/.exec(packet.toString("ascii", 0, end))?.[1]);
  expect(packet.subarray(end, end + size)).toEqual(Buffer.from(jpeg));
});

test("a 60 fps takeover fits a 152 ms round trip without dropping the H.264 chain or cutting the budget", () => {
  let now = 0;
  const sent: { seq: number; due: number }[] = [];
  const sender = new FrameSender({
    send: ({ seq }) => sent.push({ seq, due: now + 152 }),
    key: () => {},
    budget: () => {},
  }, undefined, false, () => now);
  try {
    const frame = (seq: number) => sender.offer({ seq, bytes: 4500, h264: true, key: seq === 0, data: null });
    frame(0);
    let acked = 0;
    for (let seq = 1; seq <= 120; seq++) {
      const at = 200 + (seq * 1000) / 60;
      while (sent[acked] && sent[acked]!.due <= at) {
        now = sent[acked]!.due;
        sender.ack(sent[acked++]!.seq);
      }
      now = at;
      frame(seq);
    }
    expect(sender.stats()).toEqual(expect.objectContaining({ rttMs: 152, queueMs: 0, skipped: 0 }));
    expect(sender.flow.kbps()).toBeUndefined();
    expect(sent).toHaveLength(121);
  } finally {
    sender.end();
  }
});

test.each([15, 60])("a %i fps screen limited to 70% of the minimum budget can recover on timely acks", (fps) => {
  const flow = new AckFlow();
  flow.target = MIN_KBPS;
  for (let seq = 1; seq <= fps * 4; seq++) {
    const now = (seq * 1000) / fps;
    flow.admit(seq, 720, now);
    flow.sent(seq, now);
    flow.ack(seq, now + 10);
  }
  expect(flow.target).toBeGreaterThan(MIN_KBPS * 1.2);
});

test.each([18_375, 30_750, 60_000])("a low budget can recover on timely ACKs for %i-byte JPEGs", (bytes) => {
  const flow = new AckFlow();
  flow.target = MIN_KBPS;
  for (let seq = 1; seq <= 12; seq++) {
    const at = seq * bytes / 50;
    flow.update(at);
    flow.admit(seq, bytes, at);
    flow.sent(seq, at);
    flow.ack(seq, at + 152);
  }
  expect(flow.target).toBeGreaterThan(MIN_KBPS * 1.2);
});

test("a 40 ms node hop carries 30 small JPEGs per second without replacing any", () => {
  const pongs: { due: number; crossed: () => void }[] = [];
  let now = 0;
  let sent = 0;
  const lane = new ScreenLane((_, crossed) => {
    sent++;
    pongs.push({ due: now + 40, crossed });
  }, () => {}, () => {});
  for (let seq = 0; seq < 120; seq++) {
    const at = seq * 1000 / 30;
    while (pongs[0] && pongs[0].due <= at) {
      now = pongs[0].due;
      pongs.shift()!.crossed();
    }
    now = at;
    lane.offer({ text: "a".repeat(10_000), h264: false, key: false });
  }
  while (pongs.length) pongs.shift()!.crossed();
  expect(sent).toBe(120);
});

test("the opening JPEG and a burst of large video frames keep the chain through the first round trip", () => {
  const sent: string[] = [];
  const pongs: (() => void)[] = [];
  let keys = 0;
  const lane = new ScreenLane((text, crossed) => {
    sent.push(text[0]!);
    pongs.push(crossed);
  }, () => keys++, () => {});
  lane.offer({ text: "still", h264: false, key: false });
  lane.offer({ text: "key", h264: true, key: true });
  for (const label of "abcdefghi") lane.offer({ text: label.repeat(18_000), h264: true, key: false });
  expect(keys).toBe(0);
  expect(sent.join("")).toBe("skabcde");
  while (pongs.length) pongs.shift()!();
  expect(sent.join("")).toBe("skabcdefghi");
});

test("the node pipelines a round trip of video, but a stalled link loses the chain only once and resumes at a key", () => {
  const sent: string[] = [];
  const pongs: (() => void)[] = [];
  let keys = 0;
  const lane = new ScreenLane((text, crossed) => {
    sent.push(text);
    pongs.push(crossed);
  }, () => keys++, () => {});
  for (let seq = 0; seq < 30; seq++) lane.offer({ text: String(seq), h264: true, key: seq === 0 });
  expect(sent.length).toBeGreaterThanOrEqual(10);
  expect(keys).toBe(1);
  while (pongs.length) pongs.shift()!();
  expect(sent).toEqual(Array.from({ length: sent.length }, (_, seq) => String(seq)));
  const count = sent.length;
  lane.offer({ text: "orphan", h264: true, key: false });
  lane.offer({ text: "new", h264: true, key: true });
  expect(sent.slice(count)).toEqual(["new"]);
});

test("large video frames do not let a small delta jump the queue and JPEG keeps only the newest still", () => {
  const sent: string[] = [];
  const pongs: (() => void)[] = [];
  const lane = new ScreenLane((text, crossed) => {
    sent.push(text[0]!);
    pongs.push(crossed);
  }, () => {}, () => {});
  for (const text of ["a".repeat(60_000), "b".repeat(60_000), "c"]) lane.offer({ text, h264: true, key: false });
  expect(sent).toEqual(["a"]);
  pongs.shift()!();
  expect(sent).toEqual(["a", "b", "c"]);
  for (const text of ["d", "e"]) lane.offer({ text, h264: false, key: false });
  while (pongs.length) pongs.shift()!();
  expect(sent).toEqual(["a", "b", "c", "e"]);
});

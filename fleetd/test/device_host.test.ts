// The Android box's supply chain (src/node/device): the holder's side spawns nothing itself, and the box fetches its
// tools by their pins and digests.
import { PassThrough } from "node:stream";
import { expect, test } from "bun:test";
import { MkvVideo, type Recording, type Video } from "../src/node/browser/recording.ts";
import { AndroidSessions, type AndroidBox, type DeviceHost } from "../src/node/device/devices.ts";
import { BOX_ROOT, boxAgentEnv, toolsScript } from "../src/node/place/box_emulator.ts";
import { AGENT_DEVICE_INTEGRITY, AGENT_DEVICE_URL, CLIENT_PACKAGES } from "../src/node/device/pins.ts";
import { rawBytesOf } from "../src/node/screen/live.ts";
import { findings, readRepo } from "./pkg/purity.ts";

const THREAD = "t-cloud";

test("the holder's side imports nothing that spawns, reads files or reaches past the box's own calls", () => {
  for (const entry of ["fleetd/src/node/device/devices.ts", "fleetd/src/node/place/box_emulator.ts"]) expect(findings(entry, readRepo, { allow: ["network"] })).toEqual([]);
});

test("the box fetches scrcpy's server, the decoder and agent-device by their pins and digests, and the agent's claude finds them", () => {
  const script = toolsScript();
  for (const p of CLIENT_PACKAGES().filter((p) => p.dest !== "sdk")) {
    expect(script).toContain(p.url);
    expect(script).toContain(`${p.sha256}  $R/dl/${p.url.split("/").at(-1)}`);
  }
  expect(script).toContain(AGENT_DEVICE_URL);
  expect(script).toContain(`${Buffer.from(AGENT_DEVICE_INTEGRITY.slice(7), "base64").toString("hex")}  $R/dl/agent-device.tgz" | sha512sum -c -`);
  const env = Object.fromEntries(boxAgentEnv(THREAD, "/usr/bin"));
  expect(env.PATH).toBe(`${BOX_ROOT}/agent-device/bin:/usr/bin`);
  expect(env.FLEETD_DEVICE_CONTROL).toBe(`${BOX_ROOT}/sessions/${THREAD}/device-control`);
  // An id that isn't safe in a path is hashed, never let out of the box's folder.
  expect(Object.fromEntries(boxAgentEnv("../../etc")).AGENT_DEVICE_HOME).toMatch(new RegExp(`^${BOX_ROOT}/sessions/[0-9a-f]{32}/agent-device$`));
});

/** Minimal valid SOF0 JPEG header (576x1280) that `jpegSize` recognizes. */
function fakeJpeg(w: number, h: number): Uint8Array {
  const b = new Uint8Array(12);
  b[0] = 0xff; b[1] = 0xd8; // SOI
  b[2] = 0xff; b[3] = 0xc0; // SOF0
  b[4] = 0x00; b[5] = 0x09; // length
  b[6] = 0x08; // precision
  b[7] = (h >> 8) & 0xff; b[8] = h & 0xff;
  b[9] = (w >> 8) & 0xff; b[10] = w & 0xff;
  b[11] = 0x03;
  return b;
}

function partRecord(type: number, body: Uint8Array): Buffer {
  const out = Buffer.alloc(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  out.set(body, 5);
  return out;
}

function h264Record(seq: number, key: boolean, w: number, h: number, data: Uint8Array): Buffer {
  const body = Buffer.alloc(9 + data.length);
  body.writeUInt32BE(seq, 0);
  body[4] = key ? 1 : 0;
  body.writeUInt16BE(w, 5);
  body.writeUInt16BE(h, 7);
  body.set(data, 9);
  return partRecord(5, body);
}

function jpegRecord(seq: number, jpeg: Uint8Array): Buffer {
  const body = Buffer.alloc(4 + jpeg.length);
  body.writeUInt32BE(seq, 0);
  body.set(jpeg, 4);
  return partRecord(1, body);
}

/** Parses holder→part type-5 want commands sent over a fake PartLink stream. */
function wantParser(onWant: (wantH264Only: boolean, wantKey: boolean) => void) {
  let buf = Buffer.alloc(0);
  let authed = false;
  return (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (!authed) {
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      authed = true;
      buf = buf.subarray(nl + 1);
    }
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const type = buf[4];
      const body = buf.subarray(5, 4 + len);
      buf = buf.subarray(4 + len);
      if (type === 5) onWant(body[0] === 1, body[1] === 1);
    }
  };
}

test("boxed Android requests JPEG decode whenever recording lacks .h264 or refuses H.264, even while an H.264 viewer watches", async () => {
  const runCase = async (makeVideo: () => Video, onH264Sent?: () => void) => {
    const wants: [boolean, boolean][] = [];
    const sent: ({ t: string } & Record<string, unknown>)[] = [];
    const fromPart = new PassThrough();
    const toPart = new PassThrough();
    toPart.on("data", wantParser((h264Only, key) => wants.push([h264Only, key])));
    const origWrite = fromPart.write.bind(fromPart);
    const origDestroy = fromPart.destroy.bind(fromPart);
    const stream = Object.assign(fromPart, {
      write: (chunk: Uint8Array | string) => toPart.write(chunk),
      end: () => toPart.end(),
      destroy: () => {
        origDestroy();
        toPart.destroy();
      },
    });
    const box: AndroidBox = {
      run: async () => ({ exitCode: 0, outputTail: "", timedOut: false }),
      write: async () => {},
      read: async () => new Uint8Array(),
      dial: async () => stream as never,
    };
    const video = makeVideo();
    const recording: Recording = {
      video,
      append: () => {},
      filled: () => {},
      end: async () => ({ files: [] }),
    };
    const host: DeviceHost = {
      call: async () => ({}),
      send: (f) => sent.push(f),
      secrets: () => [],
      inBox: () => box,
      recordings: { open: () => recording, resume: () => recording } as never,
    };
    const sessions = new AndroidSessions(host);
    await sessions.adopt("t1", {
      v: 1,
      id: "B1",
      thread: "t1",
      cwd: "/tmp",
      purpose: "test",
      startedAt: new Date().toISOString(),
      seq: 0,
      control: "agent",
      part: { port: 12345, token: "tok" },
    });
    // Live H.264 viewer joins with relay: false (direct WebRTC path).
    sessions.watch({ sessionId: "B1", on: true, video: true, relay: false });
    const au = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e]);
    origWrite(h264Record(1, true, 576, 1280, au));
    onH264Sent?.();
    origWrite(jpegRecord(2, fakeJpeg(576, 1280)));
    await Bun.sleep(20);
    await sessions.letGo();
    return { wants, sent };
  };

  // Case 1: MkvVideo has no .h264 method -> asks part for JPEG from connect and keeps JPEG on while H.264 viewer watches.
  const mkvChunks: Uint8Array[] = [];
  const mkv = new MkvVideo([576, 1280], { write: (b) => mkvChunks.push(b), end: async () => undefined });
  const c1 = await runCase(() => mkv);
  expect(c1.wants[0]).toEqual([false, false]); // connect asked for JPEG (wantH264Only = false)
  expect(c1.wants[1]).toEqual([false, true]); // watch kept JPEG on while requesting keyframe
  // Live viewer still received native H.264 with attached raw bytes (not empty).
  expect(c1.sent).toHaveLength(1);
  expect(c1.sent[0]!.h264B64).toBe("");
  expect(rawBytesOf(c1.sent[0]!)?.byteLength).toBe(8);

  // Case 2: Video with .h264 returning false while an H.264 viewer is watching -> still flips part to JPEG decode.
  const jpegFrames: Uint8Array[] = [];
  const videoRefusesH264: Video = {
    frame: (j) => jpegFrames.push(j),
    tick: () => {},
    finish: async () => undefined,
    h264: () => false,
  };
  const c2 = await runCase(() => videoRefusesH264);
  expect(c2.wants[0]).toEqual([true, false]); // starts H.264-only
  expect(c2.wants.at(-1)).toEqual([false, false]); // falls back to JPEG even though H.264 viewer is watching
  expect(jpegFrames).toHaveLength(1); // recording received the JPEG frame
  expect(c2.sent).toHaveLength(1); // live H.264 viewer still got H.264 (not polluted with recording JPEG)
});

// src/node/rtc: a screen's peer, answered by the node's werift and driven here by another werift peer as the app's
// RTCPeerConnection would: the offer with its two channels, frames from a whole picture on, chunked and whole again,
// relay off the link only while a peer is open, input only while a person has control, and the ends.
import { afterEach, expect, test } from "bun:test";
import { RTCPeerConnection } from "werift";
import { type BrowserFrame, type BrowserInput } from "../../src/shared/contracts.ts";
import type { BrowserRtcReport, BrowserWatchFrame } from "../../src/shared/screens_wire.ts";
import { Pacer } from "../../src/node/browser/fit.ts";
import { Pump } from "../../src/node/device/live.ts";
import { Peers } from "../../src/node/rtc/index.ts";
import { attachBytes, materializeBase64, rawBytesOf, toBrowserFrame } from "../../src/node/screen/live.ts";

type Got = { head: Record<string, unknown>; data: Buffer };

function harness() {
  const watches: BrowserWatchFrame[] = [];
  const inputs: { sessionId: string; input: BrowserInput }[] = [];
  const reports: BrowserRtcReport[] = [];
  // No STUN in a test: the peers meet on this machine's own addresses.
  const peers = new Peers(
    { watch: (f) => watches.push(f), input: (sessionId, input) => inputs.push({ sessionId, input }), report: (r) => reports.push(r) },
    () => new RTCPeerConnection({}),
  );
  return { peers, watches, inputs, reports };
}

const until = async (what: () => boolean, ms = 10_000) => {
  const end = performance.now() + ms;
  while (!what()) {
    if (performance.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

const apps: RTCPeerConnection[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close().catch(() => {});
});

/** The app's side: offers, takes the answer, and gathers what the frames channel brings. */
async function app(h: ReturnType<typeof harness>, peer = "p1", input = true) {
  const pc = new RTCPeerConnection({});
  apps.push(pc);
  const frames = pc.createDataChannel("frames", { ordered: true });
  const inputCh = pc.createDataChannel("input", { ordered: true });
  const got: Got[] = [];
  const texts: string[] = [];
  let pending: Got | undefined;
  let need = 0;
  frames.onmessage = ({ data }) => {
    if (typeof data === "string") {
      texts.push(data);
      const m = JSON.parse(data) as { t: string; bytes: number };
      if (m.t !== "frame") return;
      pending = { head: m, data: Buffer.alloc(0) };
      need = m.bytes;
      if (need === 0) got.push(pending);
      return;
    }
    if (!pending) return;
    pending.data = Buffer.concat([pending.data, data as Buffer]);
    if (pending.data.length >= need) {
      got.push(pending);
      inputCh.send(JSON.stringify({ t: "ack", seq: pending.head.seq }));
      pending = undefined;
    }
  };
  await pc.setLocalDescription(await pc.createOffer());
  await h.peers.rtc({ sessionId: "s1", peer, offer: pc.localDescription!.sdp, input });
  const answer = h.reports.find((r) => r.peer === peer && r.answer !== undefined);
  expect(answer?.answer).toContain("a=candidate");
  await pc.setRemoteDescription({ type: "answer", sdp: answer!.answer! });
  await until(() => frames.readyState === "open" && inputCh.readyState === "open" && h.peers.peers.get(peer)?.open === true);
  return { pc, frames, input: inputCh, got, texts };
}

const frame = (seq: number, f: Partial<BrowserFrame>): BrowserFrame => ({ sessionId: "s1", seq, width: 800, height: 600, control: "agent", ...f });
const b64 = (n: number, fill: number) => Buffer.alloc(n, fill).toString("base64");

test("input reaches the screen only while a person has control, and only from a key that may drive it", async () => {
  const h = harness();
  h.peers.fromHub({ sessionId: "s1", on: true });
  const a = await app(h);
  const tap = { kind: "mouse", action: "down", x: 1, y: 2 } as unknown as BrowserInput;
  h.peers.frame(frame(1, { jpegB64: b64(4, 1) }));
  a.input.send(JSON.stringify({ t: "input", input: tap }));
  await Bun.sleep(100);
  expect(h.inputs).toEqual([]);
  h.peers.frame(frame(2, { jpegB64: b64(4, 2), control: "human" }));
  a.input.send(JSON.stringify({ t: "input", input: tap }));
  a.input.send(JSON.stringify({ t: "input", input: tap }));
  await until(() => h.inputs.length === 2);
  expect(h.inputs[0]).toEqual({ sessionId: "s1", input: tap });
  // The hub hears of it once a while, for its idle clock.
  expect(h.reports.filter((r) => r.input)).toHaveLength(1);

  const b = await app(h, "p2", false);
  b.input.send(JSON.stringify({ t: "input", input: tap }));
  await Bun.sleep(100);
  expect(h.inputs).toHaveLength(2);
});

test("H.264 and JPEG frames with relay:false keep their raw bytes through toBrowserFrame onto WebRTC and JSON fallback", async () => {
  const h = harness();
  h.peers.fromHub({ sessionId: "s1", on: true, video: true, relay: false });
  const a = await app(h);
  const payload = new Uint8Array(1000).fill(7);
  const pump = new Pump("s1", () => "agent", (f) => {
    h.peers.frame(toBrowserFrame(f));
  }, 5000, false);
  pump.offer({ seq: 1, jpeg: new Uint8Array(0), width: 800, height: 600, atMs: 0, video: { data: payload, key: true } });
  await until(() => a.got.length > 0);
  expect(a.got[0]!.head.bytes).toBe(1000);
  expect(a.got[0]!.data.length).toBe(1000);
  expect(a.got[0]!.data[0]).toBe(7);

  // Wrapping preserves WeakMap raw bytes for JSON fallback materialization and Pacer sizing too.
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const rawFrame = attachBytes(frame(2, { jpegB64: "" }), jpegBytes);
  const wrapped = toBrowserFrame(rawFrame);
  expect(rawBytesOf(wrapped)).toBe(jpegBytes);
  const pacer = new Pacer();
  await pacer.fit(1000, wrapped);
  expect(pacer.wait(1000)).toBeGreaterThanOrEqual(0);
  materializeBase64(wrapped);
  expect(wrapped.jpegB64).toBe(Buffer.from(jpegBytes).toString("base64"));
});

test("cached H.264 keyframe is sent only to a newly opened peer, never replayed to existing peers", async () => {
  const h = harness();
  h.peers.fromHub({ sessionId: "s1", on: true, video: true, relay: false });

  // An H.264 keyframe arrives before any peer is open.
  const keyBytes = new Uint8Array([0, 0, 0, 1, 0x65, 9, 8]);
  h.peers.frame(attachBytes(frame(10, { jpegB64: undefined, h264B64: "", key: true }), keyBytes));

  // Peer 1 opens on the still screen: it immediately receives the cached keyframe (seq 10).
  const p1 = await app(h);
  await until(() => p1.got.length === 1);
  expect(p1.got[0]!.head.seq).toBe(10);
  expect(p1.got[0]!.head.kind).toBe("h264");

  // Peer 2 opens: Peer 2 receives the cached keyframe (seq 10), while Peer 1 does NOT receive a duplicate/stale replay.
  const p2 = await app(h, "p2");
  await until(() => p2.got.length === 1);
  expect(p2.got[0]!.head.seq).toBe(10);
  expect(p1.got.length).toBe(1);

  h.peers.closeAll();
});

test("new peer on a moving screen does not receive a stale cached keyframe followed by an unreferenced delta", async () => {
  const h = harness();
  h.peers.fromHub({ sessionId: "s1", on: true, video: true, relay: false });
  h.peers.frame(attachBytes(frame(10, { jpegB64: undefined, h264B64: "", key: true }), new Uint8Array([0, 0, 0, 1, 0x65, 9])));
  h.peers.frame(attachBytes(frame(11, { jpegB64: undefined, h264B64: "", key: false }), new Uint8Array([0, 0, 0, 1, 0x41, 1])));
  const p1 = await app(h);
  // Delta 12 arrives before a fresh keyframe: peer must wait for a real keyframe (seq 13).
  h.peers.frame(attachBytes(frame(12, { jpegB64: undefined, h264B64: "", key: false }), new Uint8Array([0, 0, 0, 1, 0x41, 2])));
  h.peers.frame(attachBytes(frame(13, { jpegB64: undefined, h264B64: "", key: true }), new Uint8Array([0, 0, 0, 1, 0x65, 3])));
  await until(() => p1.got.length === 1);
  expect(p1.got.map((g) => g.head.seq)).toEqual([13]);
  h.peers.closeAll();
});

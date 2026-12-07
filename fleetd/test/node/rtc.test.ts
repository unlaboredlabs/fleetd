// src/node/rtc: a screen's peer, answered by the node's werift and driven here by another werift peer as the app's
// RTCPeerConnection would: the offer with its two channels, frames from a whole picture on, chunked and whole again,
// relay off the link only while a peer is open, input only while a person has control, and the ends.
import { afterEach, expect, test } from "bun:test";
import { RTCPeerConnection } from "werift";
import { type BrowserFrame, type BrowserInput } from "../../src/shared/contracts.ts";
import type { BrowserRtcReport, BrowserWatchFrame } from "../../src/shared/screens_wire.ts";
import { Peers } from "../../src/node/rtc/index.ts";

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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HubFrame } from "../../../shared/hub";
import { FIRST_FRAME_MS, RtcViewer, type RtcSeams } from "./rtc";

const S = "B68722f97b065412024c7cda6c636fd9a";

/** `x`, there. */
function there<T>(x: T | undefined): T {
  if (x === undefined) throw new Error("missing");
  return x;
}

/** The few parts of a data channel the viewer uses. */
class Channel {
  readyState: RTCDataChannelState = "connecting";
  binaryType = "blob";
  sent: string[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly label: string) {}
  send(text: string) {
    this.sent.push(text);
  }
}

/** A peer that gathers at once and opens its channels when told. */
class Peer {
  channels: Channel[] = [];
  connectionState = "new";
  iceGatheringState = "complete";
  localDescription: { sdp: string } | null = null;
  remote: string | undefined;
  closed = false;
  onconnectionstatechange: (() => void) | null = null;
  constructor(readonly config: RTCConfiguration) {}
  createDataChannel(label: string) {
    const c = new Channel(label);
    this.channels.push(c);
    return c;
  }
  createOffer() {
    return Promise.resolve({ type: "offer", sdp: "v=0 offer" });
  }
  setLocalDescription(d: { sdp: string }) {
    this.localDescription = d;
    return Promise.resolve();
  }
  setRemoteDescription(d: { sdp: string }) {
    this.remote = d.sdp;
    return Promise.resolve();
  }
  close() {
    this.closed = true;
  }
  addEventListener() {}
  removeEventListener() {}
  channel(label: string) {
    return there(this.channels.find((c) => c.label === label));
  }
  /** Both channels open; the node's messages land on `frames`. */
  open() {
    for (const c of this.channels) c.readyState = "open";
  }
  deliver(data: unknown) {
    this.channel("frames").onmessage?.({ data });
  }
}

function harness() {
  const peers: Peer[] = [];
  const signals: [string, string | null][] = [];
  const watches: (string | null)[] = [];
  const frames: HubFrame[] = [];
  let offs = 0;
  let answer: ((f: Extract<HubFrame, { t: "browser_rtc" }>) => void) | undefined;
  const seams: RtcSeams = {
    signal: (peer, offer) => signals.push([peer, offer]),
    watch: (peer) => watches.push(peer),
    frame: (f) => frames.push(f),
    off: () => offs++,
    answers: (fn) => {
      answer = fn;
      return () => (answer = undefined);
    },
    peer: (config) => {
      const p = new Peer(config);
      peers.push(p);
      return p as unknown as RTCPeerConnection;
    },
  };
  const viewer = new RtcViewer(S, seams);
  return { viewer, peers, signals, watches, frames, offs: () => offs, answer: (f: Extract<HubFrame, { t: "browser_rtc" }>) => answer?.(f) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a window's peer for a screen", () => {
  const made: unknown[] = [];
  beforeEach(() => {
    made.length = 0;
    // The browser's peer, counted: none may be made, nor STUN asked, where nothing would answer it.
    vi.stubGlobal(
      "RTCPeerConnection",
      class {
        constructor() {
          made.push(this);
        }
        createDataChannel() {
          return { readyState: "connecting" };
        }
        createOffer() {
          return new Promise(() => undefined);
        }
        close() {}
      },
    );
    vi.stubGlobal("window", { fleetd: { hub: { rtc: vi.fn(() => Promise.resolve()), rtcWatch: vi.fn(() => Promise.resolve()), input: vi.fn() } } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("falls back promptly when a connected peer sends no first frame within FIRST_FRAME_MS", async () => {
    const h = harness();
    h.viewer.start();
    await vi.advanceTimersByTimeAsync(0);
    const p = there(h.peers[0]);
    p.connectionState = "connected";
    p.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(FIRST_FRAME_MS + 1);
    expect(p.closed).toBe(true);
    expect(h.watches).toEqual([]);
    h.viewer.stop();
  });
});

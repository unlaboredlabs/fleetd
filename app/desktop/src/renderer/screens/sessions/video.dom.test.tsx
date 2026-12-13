// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachFrameBytes, type HubFrame } from "../../../shared/hub";
import { FIRST_HUB } from "../../../shared/hubs";
import { createDataLayer } from "../../src/data/queries";
import { HubScope, useData } from "../../src/data/react";
import { useVideo } from "./video";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S = "B68722f97b065412024c7cda6c636fd9a";

class StubEncodedVideoChunk {
  constructor(readonly init: EncodedVideoChunkInit) {}
}

class StubVideoDecoder {
  static instances: StubVideoDecoder[] = [];
  state: CodecState = "unconfigured";
  decoded: StubEncodedVideoChunk[] = [];
  closed = 0;
  private readonly output: (frame: VideoFrame) => void;

  constructor(init: VideoDecoderInit) {
    this.output = init.output;
    StubVideoDecoder.instances.push(this);
  }

  configure() {
    this.state = "configured";
  }

  decode(chunk: StubEncodedVideoChunk) {
    this.decoded.push(chunk);
    const frame = {
      timestamp: chunk.init.timestamp,
      displayWidth: 800,
      displayHeight: 600,
      close: vi.fn(),
    } as unknown as VideoFrame;
    this.output(frame);
  }

  close() {
    this.state = "closed";
    this.closed++;
  }
}

afterEach(() => {
  StubVideoDecoder.instances = [];
  vi.unstubAllGlobals();
});

describe("useVideo steady-state fast path", () => {
  it("draws a still JPEG on first texture demand, then keeps the decoder open across metadata changes until a real link change", async () => {
    vi.stubGlobal("VideoDecoder", StubVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", StubEncodedVideoChunk);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    const layer = createDataLayer(
      {
        call: () => Promise.resolve({ ok: true, output: {} }),
        subscribe: () => () => {},
        resync: () => Promise.resolve(),
        chat: () => Promise.resolve(),
        focus: () => Promise.resolve(),
      },
      () => Date.now(),
      FIRST_HUB,
    );
    const deliver = (frame: HubFrame) => layer.frame(frame);

    const again = vi.fn();
    const jpeg = vi.fn();
    let showing = false;
    let surface: ReturnType<typeof useVideo>["surface"] | undefined;
    const bitmap = vi.fn(() => Promise.resolve({ width: 800, height: 600, close: vi.fn() }));
    vi.stubGlobal("createImageBitmap", bitmap);

    let lastJpeg: Extract<HubFrame, { t: "browser_frame" }>["frame"] | undefined;
    function Viewer() {
      const frame = useData((st) => (st.browserFrame?.sessionId === S ? st.browserFrame : undefined));
      if (frame?.jpegB64 !== undefined) lastJpeg = frame;
      const { on, surface: current } = useVideo(S, true, lastJpeg?.seq, again, jpeg, lastJpeg);
      surface = current;
      showing = on;
      return <div data-on={String(on)} />;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const hub = { id: FIRST_HUB, name: "hub", colour: "#000", layer } as never;

    act(() => {
      root.render(
        <HubScope hub={hub}>
          <Viewer />
        </HubScope>,
      );
    });

    // 1. Opening JPEG on hub WS (link: 1).
    act(() => {
      deliver({
        t: "browser_frame",
        frame: { sessionId: S, seq: 1, link: 1, jpegB64: "AA==", width: 800, height: 600, control: "agent", url: "https://a.com" },
      });
    });
    expect(showing).toBe(false);
    expect(bitmap).not.toHaveBeenCalled();
    const picture = vi.fn();
    let off: (() => void) | undefined;
    act(() => {
      off = surface?.onPicture(picture);
    });
    await Promise.resolve();
    expect(picture).toHaveBeenCalledOnce();
    act(() => off?.());

    // 2. Steady-state H.264 keyframe + delta via direct fast path (metadata unchanged -> store.browserVideo stays undefined).
    act(() => {
      deliver({
        t: "browser_frame",
        frame: attachFrameBytes(
          { sessionId: S, seq: 2, link: 1, h264B64: "", key: true, width: 800, height: 600, control: "agent", url: "https://a.com" },
          new Uint8Array([0, 0, 0, 1, 0x67]),
        ),
      });
      deliver({
        t: "browser_frame",
        frame: attachFrameBytes(
          { sessionId: S, seq: 3, link: 1, h264B64: "", key: false, width: 800, height: 600, control: "agent", url: "https://a.com" },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      });
    });
    expect(showing).toBe(true);
    expect(StubVideoDecoder.instances).toHaveLength(1);
    const dec1 = StubVideoDecoder.instances[0];
    expect(dec1).toBeDefined();
    expect(dec1?.closed).toBe(0);
    expect(dec1?.decoded.map((c) => c.init.timestamp / 1000)).toEqual([2, 3]);

    // 3. Take Over (control changes to "human") and URL navigation on H.264 delta frames: Zustand now populates
    // browserVideo.link = 1, which must NOT close the live decoder or revert to the opening JPEG.
    act(() => {
      deliver({
        t: "browser_frame",
        frame: attachFrameBytes(
          { sessionId: S, seq: 4, link: 1, h264B64: "", key: false, width: 800, height: 600, control: "human", url: "https://a.com" },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      });
      deliver({
        t: "browser_frame",
        frame: attachFrameBytes(
          { sessionId: S, seq: 5, link: 1, h264B64: "", key: false, width: 800, height: 600, control: "human", url: "https://b.com" },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      });
    });
    expect(showing).toBe(true);
    expect(StubVideoDecoder.instances).toHaveLength(1);
    expect(dec1?.closed).toBe(0);
    expect(dec1?.decoded.map((c) => c.init.timestamp / 1000)).toEqual([2, 3, 4, 5]);
    expect(again).not.toHaveBeenCalled();

    // 4. WebRTC peer takeover (rtc: true, link: -1) is a genuine link change: resets old decoder and decodes new stream.
    act(() => {
      deliver({
        t: "browser_frame",
        rtc: true,
        frame: attachFrameBytes(
          { sessionId: S, seq: 2, link: -1, h264B64: "", key: true, width: 800, height: 600, control: "human", url: "https://b.com" },
          new Uint8Array([0, 0, 0, 1, 0x67]),
        ),
      });
    });
    expect(dec1?.closed).toBe(1);
    expect(StubVideoDecoder.instances).toHaveLength(2);
    expect(StubVideoDecoder.instances[1]?.decoded.map((c) => c.init.timestamp / 1000)).toEqual([2]);
    expect(showing).toBe(true);

    act(() => root.unmount());
    host.remove();
  });
});

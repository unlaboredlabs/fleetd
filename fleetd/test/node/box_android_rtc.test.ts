import { describe, expect, test } from "bun:test";
import { connect, createServer } from "node:net";
import { serveAndroidRtc } from "../../src/node/device/box_rtc.ts";

function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

function fakePeerFactory() {
  const sent: (Buffer | string)[] = [];
  let onInput: ((e: { data: unknown }) => void) | undefined;
  let onFrames: ((e: { data: unknown }) => void) | undefined;
  const make = () => {
    let ondc: ((e: { channel: unknown }) => void) | undefined;
    const ch = (label: string) => ({
      label,
      readyState: "open",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: (d: Buffer | string) => sent.push(d),
      close: () => {},
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onmessage: null as ((e: { data: unknown }) => void) | null,
    });
    const pc = {
      localDescription: { sdp: "v=0 answer" },
      connectionStateChange: { subscribe: () => {} },
      set ondatachannel(fn: (e: { channel: unknown }) => void) {
        ondc = fn;
      },
      async setRemoteDescription() {},
      async createAnswer() {
        return { type: "answer", sdp: "v=0 answer" };
      },
      async setLocalDescription() {
        const frames = ch("frames");
        const input = ch("input");
        ondc?.({ channel: frames });
        ondc?.({ channel: input });
        frames.onopen?.();
        input.onopen?.();
        onFrames = frames.onmessage ?? undefined;
        onInput = input.onmessage ?? undefined;
      },
      async close() {},
    };
    return pc as never;
  };
  return {
    make,
    sent,
    sendInput: (data: string) => onInput?.({ data }),
    ack: (seq: number) => onFrames?.({ data: JSON.stringify({ t: "ack", seq }) }),
  };
}

describe("box-android-rtc", () => {
  test("delivers H.264 frames directly over WebRTC, suppresses relay when relay:false, and forwards input to part", async () => {
    const partReceived: { type: number; body: Buffer }[] = [];
    let partSock: ReturnType<typeof connect> | undefined;
    const partServer = createServer((s) => {
      partSock = s as never;
      let authed = false;
      let buf = Buffer.alloc(0);
      s.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!authed) {
          const nl = buf.indexOf(10);
          if (nl < 0) return;
          authed = true;
          buf = buf.subarray(nl + 1);
        }
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0);
          if (buf.length < 4 + len) break;
          const body = buf.subarray(4, 4 + len);
          buf = buf.subarray(4 + len);
          if (body.length >= 1) partReceived.push({ type: body[0]!, body: Buffer.from(body.subarray(1)) });
        }
      });
    });
    await new Promise<void>((r) => partServer.listen(0, "127.0.0.1", r));
    const partPort = (partServer.address() as { port: number }).port;

    const fake = fakePeerFactory();
    const run = await serveAndroidRtc({
      partPort,
      partToken: "part-tok",
      port: 0,
      cookie: "rtc-cookie",
      sessionId: "S1",
      peer: fake.make,
    });

    const holderReceived: { type: number; body: Buffer }[] = [];
    const holder = connect({ host: "127.0.0.1", port: run.port });
    await new Promise<void>((r) => holder.once("connect", r));
    let hbuf = Buffer.alloc(0);
    holder.on("data", (chunk: Buffer) => {
      hbuf = Buffer.concat([hbuf, chunk]);
      while (hbuf.length >= 4) {
        const len = hbuf.readUInt32BE(0);
        if (hbuf.length < 4 + len) break;
        const body = hbuf.subarray(4, 4 + len);
        hbuf = hbuf.subarray(4 + len);
        if (body.length >= 1) holderReceived.push({ type: body[0]!, body: Buffer.from(body.subarray(1)) });
      }
    });

    holder.write("rtc-cookie\n");
    await Bun.sleep(50);

    // Watch with relay:false and offer a peer.
    holder.write(pack(6, Buffer.from(JSON.stringify({ record: false, watch: { sessionId: "S1", on: true, video: true, relay: false }, control: "human" }))));
    holder.write(pack(6, Buffer.from(JSON.stringify({ rtc: { peer: "P1", offer: "v=0 offer", input: true } }))));
    await Bun.sleep(50);

    // Holder received the WebRTC answer.
    const answerRec = holderReceived.find((r) => r.type === 6 && JSON.parse(r.body.toString("utf8")).rtc);
    expect(answerRec).toBeDefined();
    expect(JSON.parse(answerRec!.body.toString("utf8")).rtc.answer).toBe("v=0 answer");

    // Part emits an H.264 keyframe (type 5): seq=1, key=1, 576x1280, payload [0,0,0,1,0x65].
    const h264Body = Buffer.alloc(9 + 5);
    h264Body.writeUInt32BE(1, 0);
    h264Body[4] = 1;
    h264Body.writeUInt16BE(576, 5);
    h264Body.writeUInt16BE(1280, 7);
    Buffer.from([0, 0, 0, 1, 0x65]).copy(h264Body, 9);
    partSock!.write(pack(5, h264Body));
    await Bun.sleep(50);

    // Frame went directly to the WebRTC peer, and was NOT relayed to the holder.
    expect(fake.sent.length).toBeGreaterThan(0);
    expect(holderReceived.filter((r) => r.type === 5).length).toBe(0);

    // Direct WebRTC touch input is converted and sent as type-3 scrcpy control bytes to the part.
    fake.sendInput(JSON.stringify({ t: "input", input: { kind: "mouse", action: "pressed", button: "left", x: 100, y: 200 } }));
    await Bun.sleep(50);
    expect(partReceived.some((r) => r.type === 3 && r.body.length > 0)).toBe(true);

    holder.destroy();
    run.stop();
    partServer.close();
  });
});

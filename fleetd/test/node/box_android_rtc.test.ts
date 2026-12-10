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

function waiter<T>() {
  const items: T[] = [];
  const pending: { pred: (x: T) => boolean; resolve: (x: T) => void }[] = [];
  return {
    items,
    push(x: T) {
      items.push(x);
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i]!.pred(x)) {
          const p = pending.splice(i, 1)[0]!;
          p.resolve(x);
        }
      }
    },
    next(pred: (x: T) => boolean, ms = 3_000): Promise<T> {
      const hit = items.find(pred);
      if (hit !== undefined) return Promise.resolve(hit);
      return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timed out waiting for event")), ms);
        pending.push({
          pred,
          resolve: (x) => {
            clearTimeout(t);
            resolve(x);
          },
        });
      });
    },
  };
}

function fakePeerFactory() {
  const sent = waiter<Buffer | string>();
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
  test("delivers H.264 directly over WebRTC, skips duplicate JPEG, syncs control after hand-back, and forwards input", async () => {
    const partReceived = waiter<{ type: number; body: Buffer }>();
    const partConnected = Promise.withResolvers<ReturnType<typeof connect>>();
    const partServer = createServer((s) => {
      let authed = false;
      let buf: Buffer = Buffer.alloc(0);
      s.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!authed) {
          const nl = buf.indexOf(10);
          if (nl < 0) return;
          authed = true;
          partConnected.resolve(s as never);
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

    const holderReceived = waiter<{ type: number; body: Buffer }>();
    const holder = connect({ host: "127.0.0.1", port: run.port });
    await new Promise<void>((r) => holder.once("connect", r));
    let hbuf: Buffer = Buffer.alloc(0);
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
    await holderReceived.next((r) => r.type === 6 && JSON.parse(r.body.toString("utf8")).ready === true);
    const partSock = await partConnected.promise;

    // Watch with relay:false and offer a peer.
    holder.write(pack(6, Buffer.from(JSON.stringify({ record: false, watch: { sessionId: "S1", on: true, video: true, relay: false }, control: "human" }))));
    holder.write(pack(6, Buffer.from(JSON.stringify({ rtc: { peer: "P1", offer: "v=0 offer", input: true } }))));
    const answerRec = await holderReceived.next((r) => r.type === 6 && Boolean(JSON.parse(r.body.toString("utf8")).rtc?.answer));
    expect(JSON.parse(answerRec.body.toString("utf8")).rtc.answer).toBe("v=0 answer");

    // Part emits an H.264 keyframe (type 5): seq=1, key=1, 576x1280, payload [0,0,0,1,0x65].
    const h264Body = Buffer.alloc(9 + 5);
    h264Body.writeUInt32BE(1, 0);
    h264Body[4] = 1;
    h264Body.writeUInt16BE(576, 5);
    h264Body.writeUInt16BE(1280, 7);
    Buffer.from([0, 0, 0, 1, 0x65]).copy(h264Body, 9);
    partSock.write(pack(5, h264Body));
    const firstMeta = await fake.sent.next((d) => typeof d === "string" && JSON.parse(d).t === "frame");
    expect(JSON.parse(firstMeta as string).control).toBe("human");
    expect(holderReceived.items.filter((r) => r.type === 5).length).toBe(0);

    // Direct WebRTC touch input is converted and sent as type-3 scrcpy control bytes to the part.
    fake.sendInput(JSON.stringify({ t: "input", input: { kind: "mouse", action: "pressed", button: "left", x: 100, y: 200 } }));
    const ctrlRec = await partReceived.next((r) => r.type === 3 && r.body.length > 0);
    expect(ctrlRec.body.length).toBeGreaterThan(0);

    // Hand back to agent: next H.264 frame over direct WebRTC reports control === "agent", and JPEG is not duplicated.
    fake.ack(1);
    holder.write(pack(6, Buffer.from(JSON.stringify({ control: "agent" }))));
    const jpegBody = Buffer.alloc(4 + 4);
    jpegBody.writeUInt32BE(2, 0);
    partSock.write(pack(1, jpegBody));
    const h264Body2 = Buffer.from(h264Body);
    h264Body2.writeUInt32BE(3, 0);
    partSock.write(pack(5, h264Body2));
    const secondMeta = await fake.sent.next((d) => typeof d === "string" && JSON.parse(d).t === "frame" && JSON.parse(d).seq === 3);
    expect(JSON.parse(secondMeta as string).control).toBe("agent");
    expect(fake.sent.items.filter((d) => typeof d === "string" && JSON.parse(d).seq === 2).length).toBe(0);

    holder.destroy();
    run.stop();
    partServer.close();
  });
});

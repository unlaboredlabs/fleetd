import { describe, expect, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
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

  test("android_part does not send RESET_VIDEO before the first frame, then sends it on later key requests", async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawn } = await import("node:child_process");

    const dir = mkdtempSync(join(tmpdir(), "android-part-test-"));
    const scrcpySockets: Socket[] = [];
    const ctrlReceived = waiter<Buffer>();
    const scrcpyServer = createServer((s) => {
      scrcpySockets.push(s);
      if (scrcpySockets.length === 1) {
        // Video socket: send dummy byte so connect() opens control socket next.
        s.write(Buffer.from([0]));
      } else if (scrcpySockets.length === 2) {
        s.on("data", (d) => ctrlReceived.push(Buffer.from(d)));
      }
    });
    await new Promise<void>((r) => scrcpyServer.listen(0, "127.0.0.1", r));
    const scrcpyPort = (scrcpyServer.address() as { port: number }).port;

    const fakeAdb = join(dir, "adb");
    writeFileSync(
      fakeAdb,
      `#!/bin/sh\nif [ "$3" = "forward" ] && [ "$4" = "tcp:0" ]; then echo ${scrcpyPort}; exit 0; fi\nif [ "$3" = "shell" ]; then sleep 30; exit 0; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    const portFile = join(dir, "port");
    const cfgFile = join(dir, "config.json");
    writeFileSync(
      cfgFile,
      JSON.stringify({
        portFile,
        token: "tok",
        graceMs: 10_000,
        adb: fakeAdb,
        serial: "emulator-5554",
        env: {},
        jar: "/dev/null",
        serverPath: "/dev/null",
        scid: "00000001",
        packets: true,
        serverArgs: ["fake"],
        ffmpeg: "/bin/false",
        decoderArgs: [],
        jpegArgs: [],
      }),
    );

    const partProc = spawn(process.execPath, [join(import.meta.dir, "../../src/node/device/android_part.mjs"), cfgFile], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    try {
      let partPort = 0;
      for (let i = 0; i < 100; i++) {
        try {
          partPort = Number(readFileSync(portFile, "utf8").trim());
          if (partPort > 0) break;
        } catch {}
        await Bun.sleep(20);
      }
      expect(partPort).toBeGreaterThan(0);

      const client = connect({ host: "127.0.0.1", port: partPort });
      const got = waiter<{ type: number; body: Buffer }>();
      let cbuf: Buffer = Buffer.alloc(0);
      client.on("data", (chunk: Buffer) => {
        cbuf = cbuf.length ? Buffer.concat([cbuf, chunk]) : chunk;
        while (cbuf.length >= 4) {
          const len = cbuf.readUInt32BE(0);
          if (cbuf.length < 4 + len) break;
          const body = cbuf.subarray(4, 4 + len);
          cbuf = cbuf.subarray(4 + len);
          if (body.length >= 1) got.push({ type: body[0]!, body: Buffer.from(body.subarray(1)) });
        }
      });
      await new Promise<void>((r) => client.once("connect", r));
      // Send token + early wantKey=1 before scrcpy emits any frame.
      client.write("tok\n");
      client.write(pack(5, Buffer.from([1, 1])));

      // Wait until both scrcpy sockets are connected.
      for (let i = 0; i < 100 && scrcpySockets.length < 2; i++) await Bun.sleep(20);
      expect(scrcpySockets.length).toBe(2);
      await Bun.sleep(50);
      // Must NOT have sent RESET_VIDEO (17) before the first frame.
      expect(ctrlReceived.items.length).toBe(0);

      // Emit codec + size + config + first keyframe on scrcpy video socket.
      const v = scrcpySockets[0]!;
      const hdr = Buffer.alloc(4 + 12 + 12 + 4 + 12 + 5);
      let off = 0;
      hdr.writeUInt32BE(0x68_32_36_34, off);
      off += 4;
      hdr.writeUInt32BE(0x8000_0000, off);
      hdr.writeUInt32BE(576, off + 4);
      hdr.writeUInt32BE(1280, off + 8);
      off += 12;
      hdr.writeUInt32BE(0x4000_0000, off);
      hdr.writeUInt32BE(0, off + 4);
      hdr.writeUInt32BE(4, off + 8);
      off += 12;
      Buffer.from([0, 0, 0, 1]).copy(hdr, off);
      off += 4;
      hdr.writeUInt32BE(0x2000_0000, off);
      hdr.writeUInt32BE(0, off + 4);
      hdr.writeUInt32BE(5, off + 8);
      off += 12;
      Buffer.from([0, 0, 0, 1, 0x65]).copy(hdr, off);
      v.write(hdr);

      const firstFrame = await got.next((r) => r.type === 5);
      expect(firstFrame.body[4]).toBe(1);

      // After the first frame, wantKey=1 must send RESET_VIDEO (17).
      client.write(pack(5, Buffer.from([1, 1])));
      const reset = await ctrlReceived.next((b) => b.includes(17));
      expect(reset[0]).toBe(17);

      client.destroy();
    } finally {
      partProc.kill("SIGKILL");
      for (const s of scrcpySockets) s.destroy();
      scrcpyServer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

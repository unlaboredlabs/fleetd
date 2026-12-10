// Direct WebRTC bridge in a hosted box for Android screens (`fleetd box-android-rtc`): sits between the cloud holder
// (`AndroidSessions`) and the box's `android_part.mjs` over loopback TCP, answering `browser_rtc` offers with `Peers`
// right next to scrcpy so frames and touch/key input travel straight between the box and the app.
//
// Wire (both ways): same binary framing as `android_part.mjs` (u32BE length, u8 type, body):
//   1 JPEG frame (part -> holder), 2 note (part -> holder), 3 control bytes (holder -> part),
//   4 stop (holder -> part), 5 H.264 frame (part -> holder) / stream mode (holder -> part),
//   6 UTF-8 JSON control/RTC envelope:
//     holder -> bridge: { watch?, control?, rtc?, record? }
//     bridge -> holder: { rtc }
import { timingSafeEqual } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import type { BrowserControl, BrowserFrame, BrowserInput } from "../../shared/contracts.ts";
import type { BrowserRtcFrame, BrowserRtcReport, BrowserWatchFrame } from "../../shared/screens_wire.ts";
import { jpegSize } from "../browser/fit.ts";
import { Peers } from "../rtc/index.ts";
import { attachBytes } from "../screen/live.ts";
import { deviceInput } from "./live.ts";
import { messages } from "./scrcpy_wire.ts";

const WAIT_MS = 30_000;
const BACKLOG = 2 * 1024 * 1024;
const USAGE = "usage: fleetd box-android-rtc --part-port P --port R --session ID (FLEETD_PART_TOKEN, FLEETD_RTC_COOKIE)";

function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

function readRecords(s: Socket, onRecord: (type: number, body: Buffer) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  s.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      if (body.length < 1) continue;
      onRecord(body[0]!, body.subarray(1));
    }
  });
}

export type ServeOptions = {
  partPort: number;
  partToken: string;
  port: number;
  cookie: string;
  sessionId: string;
  peer?: ConstructorParameters<typeof Peers>[1];
};

/** Runs `box-android-rtc` for one holder connection, then closes. */
export async function serveAndroidRtc(o: ServeOptions): Promise<{ port: number; closed: Promise<void>; stop(): void }> {
  const expected = Buffer.from(o.cookie, "utf8");
  let served = false;
  let holder: Socket | undefined;
  let part: Socket | undefined;
  let peers: Peers | undefined;
  const closed = Promise.withResolvers<void>();

  const finish = () => {
    peers?.closeAll();
    peers = undefined;
    try {
      part?.destroy();
    } catch {}
    try {
      holder?.destroy();
    } catch {}
    server.close();
    closed.resolve();
  };

  const server = createServer({ noDelay: true }, (s) => {
    s.setNoDelay(true);
    if (served) return void s.destroy();
    served = true;
    clearTimeout(waitTimer);
    holder = s;

    let authed = false;
    let head: Buffer = Buffer.alloc(0);
    let control: BrowserControl = "agent";
    let size: [number, number] | undefined;
    let wantH264 = true;
    let wantVideo = true;
    let hasH264 = false;
    let recording = false;
    let heldJpeg: Buffer | undefined;
    let waitKey = false;
    let lastKeyReq = 0;
    let newestKeyH264: { frame: BrowserFrame; bytes: Uint8Array } | undefined;
    let newestJpeg: { frame: BrowserFrame; bytes: Uint8Array } | undefined;
    const pressed = { down: false };

    const sendHolder = (type: number, body: Buffer | Uint8Array) => {
      if (!s.destroyed) s.write(pack(type, body));
    };
    const offerHolderFrame = (type: number, body: Buffer, key = true) => {
      if (s.destroyed) return;
      if (type === 1) {
        if (s.writableLength > BACKLOG) {
          heldJpeg = Buffer.from(body);
          return;
        }
        heldJpeg = undefined;
        s.write(pack(type, body));
        return;
      }
      // H.264: on a stalled link, drop until the next keyframe and ask the encoder for one (rate-limited) so recovery is immediate.
      if (s.writableLength > BACKLOG) {
        waitKey = true;
        const now = performance.now();
        if (now - lastKeyReq >= 500) {
          lastKeyReq = now;
          sendPart(5, Buffer.from([wantH264 ? 1 : 0, 1]));
        }
        return;
      }
      if (waitKey && !key) return;
      waitKey = false;
      s.write(pack(type, body));
    };
    s.on("drain", () => {
      if (heldJpeg && !s.destroyed && s.writableLength <= BACKLOG) {
        const j = heldJpeg;
        heldJpeg = undefined;
        s.write(pack(1, j));
      }
    });
    const sendPart = (type: number, body: Buffer | Uint8Array) => {
      if (part && !part.destroyed) part.write(pack(type, body));
    };

    peers = new Peers(
      {
        watch: (f: BrowserWatchFrame) => {
          if (f.key) {
            if (wantVideo && newestKeyH264) {
              peers?.frame(attachBytes({ ...newestKeyH264.frame, control }, newestKeyH264.bytes));
            } else if (!wantVideo && newestJpeg) {
              peers?.frame(attachBytes({ ...newestJpeg.frame, control }, newestJpeg.bytes));
            }
            sendPart(5, Buffer.from([wantH264 ? 1 : 0, 1]));
          }
        },
        input: (_id: string, input: BrowserInput) => {
          const dev = deviceInput(input, pressed);
          if (!dev || control !== "human" || !size) return;
          for (const msg of messages(dev, size)) {
            if (msg.length) sendPart(3, msg);
          }
        },
        report: (r: BrowserRtcReport) => {
          sendHolder(6, Buffer.from(JSON.stringify({ rtc: r }), "utf8"));
        },
        machine: null,
      },
      o.peer,
    );

    const onHolderRecord = (type: number, body: Buffer) => {
      if (type === 6) {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg.record === "boolean") recording = msg.record;
        if ("watch" in msg) {
          const w = msg.watch as BrowserWatchFrame | null;
          if (w) {
            wantVideo = w.video === true;
            peers?.fromHub(w);
          } else {
            peers?.fromHub({ sessionId: o.sessionId, on: false });
          }
        }
        if (typeof msg.control === "string") {
          const c = msg.control as BrowserControl;
          control = c;
          pressed.down = false;
          if (c === "human" || c === "agent") {
            peers?.fromHubControl({ sessionId: o.sessionId, control: c === "human" ? "human" : "agent", by: "holder" });
          }
        }
        if (typeof msg.rtc === "object" && msg.rtc !== null) {
          const r = msg.rtc as Omit<BrowserRtcFrame, "sessionId">;
          if (typeof r.peer === "string") void peers?.rtc({ ...r, sessionId: o.sessionId });
        }
        return;
      }
      if (type === 5 && body.length >= 1) wantH264 = body[0] === 1;
      sendPart(type, body);
    };

    const connectPart = () => {
      const p = connect({ host: "127.0.0.1", port: o.partPort, noDelay: true });
      p.setNoDelay(true);
      part = p;
      p.once("connect", () => {
        p.write(`${o.partToken}\n`);
        sendHolder(6, Buffer.from(JSON.stringify({ ready: true }), "utf8"));
      });
      readRecords(p, (type, body) => {
        if (type === 1 && body.length > 4) {
          const seq = body.readUInt32BE(0);
          const jpeg = new Uint8Array(body.buffer, body.byteOffset + 4, body.byteLength - 4);
          const sz = jpegSize(jpeg);
          if (sz) size = sz;
          let relay = true;
          const bf: BrowserFrame = attachBytes(
            {
              sessionId: o.sessionId,
              seq,
              jpegB64: "",
              width: Math.max(size?.[0] ?? 576, 1),
              height: Math.max(size?.[1] ?? 1280, 1),
              control,
            },
            jpeg,
          );
          newestJpeg = { frame: bf, bytes: Uint8Array.from(jpeg) };
          if (!wantVideo || !hasH264) {
            relay = peers?.frame(bf) ?? true;
          }
          if (relay || recording) offerHolderFrame(type, body, true);
          return;
        }
        if (type === 5 && body.length > 9) {
          hasH264 = true;
          const seq = body.readUInt32BE(0);
          const key = (body[4]! & 1) === 1;
          const width = body.readUInt16BE(5);
          const height = body.readUInt16BE(7);
          const data = new Uint8Array(body.buffer, body.byteOffset + 9, body.byteLength - 9);
          size = [width, height];
          let relay = true;
          const bf: BrowserFrame = attachBytes(
            {
              sessionId: o.sessionId,
              seq,
              h264B64: "",
              key,
              width: Math.max(width, 1),
              height: Math.max(height, 1),
              control,
            },
            data,
          );
          if (key) newestKeyH264 = { frame: bf, bytes: Uint8Array.from(data) };
          if (wantVideo) {
            relay = peers?.frame(bf) ?? true;
          }
          if (relay || recording) offerHolderFrame(type, body, key);
          return;
        }
        sendHolder(type, body);
      });
      p.on("close", finish);
      p.on("error", finish);
    };

    let recBuf: Buffer = Buffer.alloc(0);
    const feedHolder = (chunk: Buffer) => {
      recBuf = recBuf.length ? Buffer.concat([recBuf, chunk]) : chunk;
      while (recBuf.length >= 4) {
        const len = recBuf.readUInt32BE(0);
        if (recBuf.length < 4 + len) break;
        const body = recBuf.subarray(4, 4 + len);
        recBuf = recBuf.subarray(4 + len);
        if (body.length < 1) continue;
        onHolderRecord(body[0]!, body.subarray(1));
      }
    };

    s.on("data", (chunk: Buffer) => {
      if (authed) return feedHolder(chunk);
      head = head.length ? Buffer.concat([head, chunk]) : chunk;
      const nl = head.indexOf(10);
      if (nl < 0) {
        if (head.length > 512) s.destroy();
        return;
      }
      const got = head.subarray(0, nl);
      const rest = head.subarray(nl + 1);
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
        s.destroy();
        return;
      }
      authed = true;
      connectPart();
      if (rest.length) feedHolder(rest);
    });
    s.on("close", finish);
    s.on("error", finish);
  });

  const waitTimer = setTimeout(() => {
    if (!served) finish();
  }, WAIT_MS);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  return { port: addr.port, closed: closed.promise, stop: finish };
}

/** `fleetd box-android-rtc`: CLI entry point inside a hosted box. */
export async function main(argv: string[]): Promise<number> {
  const arg = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const partPort = Number(arg("--part-port"));
  const port = Number(arg("--port"));
  const sessionId = arg("--session") ?? "";
  const partToken = process.env.FLEETD_PART_TOKEN ?? "";
  const cookie = process.env.FLEETD_RTC_COOKIE ?? "";
  if (!Number.isFinite(partPort) || !Number.isFinite(port) || !sessionId || !partToken || !cookie) {
    process.stderr.write(`fleetd box-android-rtc: ${USAGE}\n`);
    return 1;
  }
  try {
    const run = await serveAndroidRtc({ partPort, partToken, port, cookie, sessionId });
    await run.closed;
    return 0;
  } catch (e) {
    process.stderr.write(`fleetd box-android-rtc: ${(e as Error).message}\n`);
    return 1;
  }
}

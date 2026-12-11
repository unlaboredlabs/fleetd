// Holder's side of `fleetd box-android-rtc` (./box_rtc.ts): starts the bridge in the box and speaks the same binary
// framing as `android_part.mjs`, plus type-6 JSON envelopes for WebRTC signaling, watch state and control.
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { BrowserControl } from "../../shared/contracts.ts";
import type { BrowserRtcFrame, BrowserRtcReport, BrowserWatchFrame } from "../../shared/screens_wire.ts";
import type { AndroidBox, PartEvents, PartHandle, PartLink } from "../place/box_emulator.ts";
import { BOX_DIR } from "../sandbox/remote/bootstrap.ts";

export type RtcPartEvents = PartEvents & {
  rtc(report: BrowserRtcReport): void;
};

export type RtcPartLink = Pick<PartLink, "open" | "control" | "stop" | "want" | "drop"> & {
  watch(frame: BrowserWatchFrame | null): void;
  controlTo(control: BrowserControl): void;
  rtc(frame: Omit<BrowserRtcFrame, "sessionId">): void;
  closePeers(): void;
  record(on: boolean): void;
};

function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

const shq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Starts `fleetd box-android-rtc` in `box` and dials it; throws if the box doesn't support it. */
export async function startAndDialRtc(
  box: AndroidBox,
  part: PartHandle,
  sessionId: string,
  events: RtcPartEvents,
  ms = 8_000,
): Promise<RtcPartLink> {
  const at = 41_000 + Math.floor(Math.random() * 8_999);
  const cookie = randomBytes(16).toString("hex");
  const cmd = `if [ ! -x ${shq(`${BOX_DIR}/fleetd`)} ]; then exit 127; fi; setsid ${shq(`${BOX_DIR}/fleetd`)} box-android-rtc --part-port ${part.port} --port ${at} --session ${shq(sessionId)} </dev/null >/dev/null 2>&1 & echo box-android-rtc:started`;
  const r = await box.run({
    argv: ["sh", "-c", cmd],
    cwd: "/",
    env: { FLEETD_PART_TOKEN: part.token, FLEETD_RTC_COOKIE: cookie },
    timeoutSec: 15,
  });
  if (r.notRun || r.exitCode !== 0 || !r.outputTail.includes("box-android-rtc:started")) {
    throw new Error(r.notRun ?? `box-android-rtc launch exited ${r.exitCode}`);
  }

  const deadline = Date.now() + Math.min(ms, 8_000);
  let sock: Duplex | undefined;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      sock = await box.dial("127.0.0.1", at);
      break;
    } catch (e) {
      lastErr = e;
      await Bun.sleep(100);
    }
  }
  if (!sock) throw new Error(`box-android-rtc didn't answer: ${(lastErr as Error | undefined)?.message ?? "timeout"}`);

  let open = true;
  let buf: Buffer = Buffer.alloc(0);
  const ready = Promise.withResolvers<void>();
  sock.write(`${cookie}\n`);

  sock.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      if (body.length < 1) continue;
      const type = body[0]!;
      const payload = body.subarray(1);
      if (type === 1 && payload.length > 4) {
        events.frame(payload.readUInt32BE(0), new Uint8Array(payload.buffer, payload.byteOffset + 4, payload.byteLength - 4));
      } else if (type === 2) {
        events.note(payload.toString("utf8"));
      } else if (type === 5 && payload.length > 9) {
        const seq = payload.readUInt32BE(0);
        const key = (payload[4]! & 1) === 1;
        const w = payload.readUInt16BE(5);
        const h = payload.readUInt16BE(7);
        events.h264?.(seq, key, w, h, new Uint8Array(payload.buffer, payload.byteOffset + 9, payload.byteLength - 9));
      } else if (type === 6) {
        try {
          const msg = JSON.parse(payload.toString("utf8")) as { ready?: boolean; rtc?: BrowserRtcReport };
          if (msg.ready) ready.resolve();
          if (msg.rtc) events.rtc(msg.rtc);
        } catch {}
      }
    }
  });

  const onEnd = () => {
    ready.reject(new Error("box-android-rtc closed before ready"));
    if (!open) return;
    open = false;
    sock.destroy();
    events.closed();
  };
  sock.on("end", onEnd);
  sock.on("close", onEnd);
  sock.on("error", onEnd);

  try {
    await Promise.race([
      ready.promise,
      Bun.sleep(Math.min(ms, 4_000)).then(() => Promise.reject(new Error("box-android-rtc ready timeout"))),
    ]);
  } catch (e) {
    open = false;
    sock.destroy();
    throw e;
  }

  const send = (type: number, body: Buffer | Uint8Array): boolean => {
    if (!open || sock.destroyed) return false;
    sock.write(pack(type, body));
    return true;
  };
  const sendJson = (obj: Record<string, unknown>) => {
    send(6, Buffer.from(JSON.stringify(obj), "utf8"));
  };

  return {
    get open() {
      return open;
    },
    control: (msgs) => {
      for (const b of msgs) if (!send(3, b)) return false;
      return true;
    },
    stop: () => {
      send(4, Buffer.alloc(0));
      open = false;
      sock.end();
      sock.destroy();
    },
    want: (h264, key) => {
      send(5, Buffer.from([h264 ? 1 : 0, key ? 1 : 0]));
    },
    drop: () => {
      open = false;
      sock.destroy();
    },
    watch: (frame) => sendJson({ watch: frame }),
    controlTo: (control) => sendJson({ control }),
    rtc: (frame) => sendJson({ rtc: frame }),
    closePeers: () => sendJson({ rtcCloseAll: true }),
    record: (on) => sendJson({ record: on }),
  };
}

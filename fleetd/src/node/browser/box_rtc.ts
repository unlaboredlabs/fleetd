// Direct WebRTC bridge in a hosted box for browser screens (`fleetd box-browser-rtc`): sits between the cloud holder
// (`BrowserBroker`) and the box's Chrome pipe (`socat` on loopback) over loopback TCP, answering `browser_rtc` offers
// with `Peers` right next to Chrome so screencast frames travel straight between the box and the app.
//
// Wire (both ways): binary framing (u32BE length, u8 type, body):
//   1 UTF-8 CDP JSON message (without NUL; empty body sends a bare NUL to Chrome to flush a cut frame)
//   2 UTF-8 JSON control/RTC envelope:
//     holder -> bridge: { watch?, control?, rtc?, record?, url?, target?, via?, driver?, driverUpstream?, driverOff?, driverCounts?, pages? }
//     bridge -> holder: { ready?, can?, rtc?, input?, driver?, used?, take?, driverTargets?, driverPage? }
//   `can` with `ready` names what this bridge understands beyond screens ("driver", "pages"): a bridge before it sends
//   none, and the holder then asks it nothing it would leave unanswered.
//
// With `driver`, the bridge also serves the agent's own CDP websocket on the box's loopback (./box_driver.ts): the
// agent's commands then go to Chrome from here, and only the bridge's word on them goes to the holder.
//
// With `pages` (./box_rtc_link.ts `PageHooks`), the bridge answers the holder's page-request hooks itself: a request
// the gate's interception paused goes on from here, and a document the UA hook paused goes on with its headers
// rewritten, each without a trip to the holder and back. Only what needs the holder still goes to it: the gate's auth
// challenges (its token never comes here) and a failed load, which may get the gate's reason (egress.ts `failed`).
import { timingSafeEqual } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import type { BrowserControl, BrowserFrame, BrowserInput } from "../../shared/contracts.ts";
import type { BrowserRtcFrame, BrowserRtcReport, BrowserWatchFrame } from "../../shared/screens_wire.ts";
import type { Peers } from "../rtc/index.ts";
import { attachBytes } from "../screen/live.ts";
import type { BoxDriver, DriverOptions } from "./box_driver.ts";
import { jpegSize } from "./fit.ts";
import { browserPage } from "./session.ts";
import { MkvVideo } from "./recording.ts";
import { rewriteToExpected } from "./user_agent.ts";

const WAIT_MS = 30_000;
const BRIDGE_ID_START = 2_000_000_000;
/** What this bridge understands beyond screens, told to the holder with `ready` (./box_rtc_link.ts). */
const BRIDGE_CAN = ["driver", "pages"];
const USAGE = "usage: fleetd box-browser-rtc --chrome-port P --port R --session ID (FLEETD_RTC_COOKIE)";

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
  chromePort: number;
  port: number;
  cookie: string;
  sessionId: string;
  peer?: ConstructorParameters<typeof Peers>[1];
};

/** Runs `box-browser-rtc` for one holder connection, then closes. */
export async function serveBrowserRtc(o: ServeOptions): Promise<{ port: number; closed: Promise<void>; stop(): void }> {
  const [{ Peers }, { BoxDriver }] = await Promise.all([import("../rtc/index.ts"), import("./box_driver.ts")]);
  const expected = Buffer.from(o.cookie, "utf8");
  let served = false;
  let holder: Socket | undefined;
  let chrome: Socket | undefined;
  let peers: Peers | undefined;
  let driver: BoxDriver | undefined;
  const closed = Promise.withResolvers<void>();

  const finish = () => {
    driver?.stop();
    driver = undefined;
    peers?.closeAll();
    peers = undefined;
    try {
      chrome?.destroy();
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
    let recording = false;
    let watched = false;
    let sealed = false;
    let lastScreencastRaw: Buffer | undefined;
    let localVideo: MkvVideo | undefined;
    let localVideoSock: Socket | undefined;
    let localVideoTicker: ReturnType<typeof setInterval> | undefined;
    let localVideoStart = 0;
    let url: string | undefined;
    let target: string | undefined;
    let via: string | undefined;
    let seq = 0;
    let bridgeId = BRIDGE_ID_START;
    const pendingBridgeIds = new Set<number>();
    /** The holder's page-request hooks answered here (`pages`), and how many requests went on from here. */
    let hooks: { egress?: string; ua?: { session: string; expected: Record<string, string> } } = {};
    let pageRequests = 0;

    const stopLocalVideo = (atMs?: number) => {
      if (localVideoTicker) {
        clearInterval(localVideoTicker);
        localVideoTicker = undefined;
      }
      const v = localVideo;
      localVideo = undefined;
      if (v) void v.finish(atMs ?? Math.max(0, Date.now() - localVideoStart)).catch(() => {});
      try {
        localVideoSock?.end();
      } catch {}
      localVideoSock = undefined;
    };

    const startLocalVideo = (recordPort: number, continued = false, offsetMs = 0) => {
      stopLocalVideo();
      localVideoStart = Date.now() - Math.max(0, offsetMs);
      const vs = connect({ host: "127.0.0.1", port: recordPort, noDelay: true });
      localVideoSock = vs;
      vs.on("error", () => {
        if (localVideoSock === vs) localVideoSock = undefined;
      });
      localVideo = new MkvVideo(
        [1280, 800],
        {
          write: (chunk: Uint8Array) => {
            if (!vs.destroyed && vs.writable) vs.write(chunk);
          },
          end: async () => {
            vs.end();
            return undefined;
          },
        },
        { continued },
      );
      localVideoTicker = setInterval(() => {
        localVideo?.tick(Math.max(0, Date.now() - localVideoStart));
      }, 1000);
    };

    const sendHolder = (type: number, body: Buffer | Uint8Array) => {
      if (!s.destroyed) s.write(pack(type, body));
    };
    const sendHolderJson = (obj: Record<string, unknown>) => {
      sendHolder(2, Buffer.from(JSON.stringify(obj), "utf8"));
    };
    const sendChrome = (text: string) => {
      if (chrome && !chrome.destroyed) chrome.write(`${text}\0`);
    };

    peers = new Peers(
      {
        watch: () => {},
        input: (_id: string, input: BrowserInput) => {
          sendHolderJson({ input });
        },
        report: (r: BrowserRtcReport) => {
          sendHolderJson({ rtc: r });
        },
        machine: null,
      },
      o.peer,
    );

    const onHolderRecord = (type: number, body: Buffer) => {
      if (type === 1) {
        driver?.fromHolder(body);
        if (chrome && !chrome.destroyed) {
          if (body.length === 0) chrome.write("\0");
          else chrome.write(Buffer.concat([body, Buffer.from([0])]));
        }
        return;
      }
      if (type === 2) {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg.record === "boolean") recording = msg.record;
        if (typeof msg.sealed === "boolean") sealed = msg.sealed;
        // Before anything after it on this stream (a fill's own commands): the driver's sockets close here first.
        if (sealed) driver?.seal();
        if (typeof msg.driver === "object" && msg.driver !== null) startDriver(msg.driver as Partial<DriverOptions>);
        if (typeof msg.driverUpstream === "number") driver?.setUpstream(msg.driverUpstream);
        if (msg.driverOff === true) {
          driver?.stop();
          driver = undefined;
        }
        if (typeof msg.pages === "object" && msg.pages !== null) hooks = pageHooks(msg.pages as Record<string, unknown>);
        if (msg.driverCounts === true) sendHolderJson({ driver: { counts: { ...(driver?.counts ?? {}), pageRequests } } });
        if (typeof msg.recordPort === "number" && Number.isInteger(msg.recordPort) && msg.recordPort > 0) {
          recording = false;
          const offsetMs = typeof msg.recordOffsetMs === "number" && Number.isFinite(msg.recordOffsetMs) ? msg.recordOffsetMs : 0;
          startLocalVideo(msg.recordPort, msg.recordContinued === true, offsetMs);
        }
        if (msg.recordPort === null) stopLocalVideo();
        if (typeof msg.url === "string") url = msg.url;
        if (typeof msg.target === "string" && typeof msg.via === "string") {
          target = msg.target;
          via = msg.via;
          lastScreencastRaw = undefined;
        }
        if ("watch" in msg) {
          const w = msg.watch as BrowserWatchFrame | null;
          watched = Boolean(w?.on);
          if (w) peers?.fromHub(w);
          else peers?.fromHub({ sessionId: o.sessionId, on: false });
          if (w?.on && w.relay !== false && lastScreencastRaw !== undefined) {
            const raw = lastScreencastRaw;
            lastScreencastRaw = undefined;
            sendHolder(1, raw);
          }
        }
        if (typeof msg.control === "string") {
          const c = msg.control as BrowserControl;
          control = c;
          driver?.setControl(c);
          if (c === "human" || c === "agent") {
            peers?.fromHubControl({ sessionId: o.sessionId, control: c === "human" ? "human" : "agent", by: "holder" });
          }
        }
        if (msg.rtcCloseAll === true) peers?.closeAll();
        if (typeof msg.rtc === "object" && msg.rtc !== null) {
          const r = msg.rtc as Omit<BrowserRtcFrame, "sessionId">;
          if (typeof r.peer === "string") void peers?.rtc({ ...r, sessionId: o.sessionId });
        }
      }
    };

    /** The agent's driver here, once the holder asks for it (never after the session sealed): its port, to the holder. */
    const startDriver = (o: Partial<DriverOptions>) => {
      if (driver || sealed || typeof o.path !== "string" || !o.path.startsWith("/devtools/browser/")) {
        sendHolderJson({ driver: driver ? { port: driverPort } : {} });
        return;
      }
      const own = o.own && Array.isArray(o.own.sessions) && Array.isArray(o.own.targets) ? o.own : { sessions: [], targets: [] };
      const d = new BoxDriver({
        path: o.path,
        chrome: (text) => {
          if (!chrome || chrome.destroyed) return false;
          chrome.write(`${text}\0`);
          return true;
        },
        holder: (m) => sendHolderJson(m),
        own: { sessions: own.sessions.filter((x) => typeof x === "string"), targets: own.targets.filter((x) => typeof x === "string") },
        routed: o.routed === true,
        control: typeof o.control === "string" ? o.control : control,
        gen: typeof o.gen === "number" && Number.isFinite(o.gen) ? o.gen : 0,
      });
      try {
        driverPort = d.listen();
        driver = d;
        sendHolderJson({ driver: { port: driverPort } });
      } catch {
        sendHolderJson({ driver: {} });
      }
    };
    let driverPort = 0;

    /** Sends a paused request on from here: Chrome's answer is the bridge's alone. */
    const goOn = (sessionId: string, params: Record<string, unknown>) => {
      const id = bridgeId++;
      pendingBridgeIds.add(id);
      pageRequests += 1;
      sendChrome(JSON.stringify({ id, method: "Fetch.continueRequest", params, sessionId }));
    };

    /** A request one of the holder's hooks paused, gone on from here when it needs nothing of the holder's: true if so. */
    const pausedHere = (text: string): boolean => {
      if (hooks.egress === undefined && hooks.ua === undefined) return false;
      if (!text.includes('"Fetch.requestPaused"')) return false;
      let m: { method?: string; sessionId?: unknown; params?: Record<string, unknown> };
      try {
        m = JSON.parse(text) as typeof m;
      } catch {
        return false;
      }
      const p = m.params;
      if (m.method !== "Fetch.requestPaused" || typeof m.sessionId !== "string" || typeof p?.requestId !== "string") return false;
      const requestId = p.requestId;
      if (m.sessionId === hooks.egress) {
        // A failed load goes to the holder: it may say the gate's reason in place of Chrome's blank page.
        if (typeof p.responseErrorReason === "string") return false;
        // As egress.ts `event`: a page's own load is seen again once it is answered.
        const page = p.responseStatusCode === undefined && p.resourceType === "Document";
        goOn(m.sessionId, { requestId, ...(page ? { interceptResponse: true } : {}) });
        return true;
      }
      if (hooks.ua !== undefined && m.sessionId === hooks.ua.session) {
        const raw = (p.request as { headers?: Record<string, string> } | undefined)?.headers ?? {};
        const headers = rewriteToExpected(raw, hooks.ua.expected);
        goOn(m.sessionId, headers ? { requestId, headers } : { requestId });
        return true;
      }
      return false;
    };

    const handleChromeMessage = (rawMsg: Buffer) => {
      // The driver's own answers go to it alone; the rest goes on as before.
      if (driver?.fromChrome(rawMsg)) return;
      const text = rawMsg.toString("utf8");
      if (pausedHere(text)) return;
      if (text.includes('"Page.screencastFrame"')) {
        try {
          const parsed = JSON.parse(text) as {
            method?: string;
            sessionId?: string;
            params?: { data?: string; sessionId?: number; metadata?: Record<string, unknown> };
          };
          if (parsed.method === "Page.screencastFrame" && typeof parsed.params?.data === "string") {
            // Late frames from a previous page still need the holder's ACK, but never go to peers or local video.
            if (via !== undefined && parsed.sessionId !== via) return sendHolder(1, rawMsg);
            const jpeg = Buffer.from(parsed.params.data, "base64");
            if (localVideo) localVideo.frame(jpeg, Math.max(0, Date.now() - localVideoStart));
            const sz = jpegSize(jpeg);
            let relay = true;
            if (sz) {
              const [width, height] = sz;
              seq += 1;
              const shownUrl = url !== undefined ? (sealed ? url.replace(/[?#].*$/, "") : url) : undefined;
              const bf: BrowserFrame = attachBytes(
                {
                  sessionId: o.sessionId,
                  seq,
                  jpegB64: "",
                  width: Math.max(width, 1),
                  height: Math.max(height, 1),
                  control,
                  ...(shownUrl !== undefined ? { url: shownUrl } : {}),
                },
                jpeg,
              );
              relay = peers?.frame(bf) ?? true;
            }
            if ((!relay || (!watched && localVideo !== undefined)) && !recording) {
              if (!watched && localVideo !== undefined) lastScreencastRaw = rawMsg;
              if (parsed.params.sessionId !== undefined && parsed.sessionId) {
                const id = bridgeId++;
                pendingBridgeIds.add(id);
                sendChrome(
                  JSON.stringify({
                    id,
                    method: "Page.screencastFrameAck",
                    params: { sessionId: parsed.params.sessionId },
                    sessionId: parsed.sessionId,
                  }),
                );
              }
              return;
            }
          }
        } catch {}
      } else if (text.includes('"Target.targetInfoChanged"')) {
        try {
          const parsed = JSON.parse(text) as { method?: string; params?: { targetInfo?: { targetId?: string; type?: string; url?: string } } };
          const info = parsed.params?.targetInfo;
          if (parsed.method === "Target.targetInfoChanged" && info?.type === "page" && typeof info.url === "string" && (!target || target === info.targetId)) {
            // A blank popup can turn into browser UI. Pause direct delivery until the holder picks the page.
            if (target && browserPage(info.url) && !browserPage(url)) via = "";
            url = info.url;
          }
        } catch {}
      } else if (pendingBridgeIds.size > 0 && text.includes('"id":')) {
        try {
          const parsed = JSON.parse(text) as { id?: number };
          if (typeof parsed.id === "number" && pendingBridgeIds.delete(parsed.id)) return;
        } catch {}
      }
      sendHolder(1, rawMsg);
    };

    const connectChrome = () => {
      const c = connect({ host: "127.0.0.1", port: o.chromePort, noDelay: true });
      c.setNoDelay(true);
      chrome = c;
      let cBuf: Buffer = Buffer.alloc(0);
      c.once("connect", () => {
        sendHolderJson({ ready: true, can: BRIDGE_CAN });
      });
      c.on("data", (chunk: Buffer) => {
        cBuf = cBuf.length ? Buffer.concat([cBuf, chunk]) : chunk;
        for (;;) {
          const nul = cBuf.indexOf(0);
          if (nul === -1) break;
          const msg = cBuf.subarray(0, nul);
          cBuf = cBuf.subarray(nul + 1);
          if (msg.length > 0) handleChromeMessage(msg);
        }
      });
      c.on("close", () => {
        stopLocalVideo();
        finish();
      });
      c.on("error", () => {
        stopLocalVideo();
        finish();
      });
    };

    s.on("data", (chunk: Buffer) => {
      if (authed) return;
      head = head.length ? Buffer.concat([head, chunk]) : chunk;
      const nl = head.indexOf(0x0a);
      if (nl === -1) {
        if (head.length > 1024) finish();
        return;
      }
      const line = head.subarray(0, nl);
      const rest = head.subarray(nl + 1);
      if (line.length !== expected.length || !timingSafeEqual(line, expected)) {
        finish();
        return;
      }
      authed = true;
      s.removeAllListeners("data");
      readRecords(s, onHolderRecord);
      connectChrome();
      if (rest.length) s.emit("data", rest);
    });
    s.on("close", finish);
    s.on("error", finish);
  });

  const waitTimer = setTimeout(finish, WAIT_MS);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : o.port;
  return { port, closed: closed.promise, stop: finish };
}

/** `fleetd box-browser-rtc`: CLI entry point inside a hosted box. */
/** The holder's `pages` message, taken as far as it is well formed. */
function pageHooks(m: Record<string, unknown>): { egress?: string; ua?: { session: string; expected: Record<string, string> } } {
  const out: { egress?: string; ua?: { session: string; expected: Record<string, string> } } = {};
  if (typeof m.egress === "string" && m.egress) out.egress = m.egress;
  const ua = m.ua as { session?: unknown; expected?: unknown } | undefined;
  if (ua && typeof ua.session === "string" && ua.session && typeof ua.expected === "object" && ua.expected !== null) {
    const expected: Record<string, string> = {};
    for (const [k, v] of Object.entries(ua.expected)) if (typeof v === "string") expected[k.toLowerCase()] = v;
    out.ua = { session: ua.session, expected };
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const chromePort = Number(flag("--chrome-port"));
  const port = Number(flag("--port"));
  const sessionId = flag("--session") ?? "";
  const cookie = process.env.FLEETD_RTC_COOKIE ?? "";
  if (!Number.isInteger(chromePort) || chromePort <= 0 || !Number.isInteger(port) || port < 0 || !sessionId || !cookie) {
    process.stderr.write(`fleetd box-browser-rtc: ${USAGE}\n`);
    return 2;
  }
  try {
    const srv = await serveBrowserRtc({ chromePort, port, cookie, sessionId });
    await srv.closed;
    return 0;
  } catch (e) {
    process.stderr.write(`fleetd box-browser-rtc: ${(e as Error).message}\n`);
    return 1;
  }
}

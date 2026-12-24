// Holder's side of `fleetd box-browser-rtc` (./box_rtc.ts): starts the bridge in the box and speaks its binary framing,
// exposing a CDP `Transport` (type 1) plus WebRTC signaling, watch state, control and recording toggles (type 2).
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { BrowserControl, BrowserInput } from "../../shared/contracts.ts";
import type { BrowserRtcFrame, BrowserRtcReport, BrowserWatchFrame } from "../../shared/screens_wire.ts";
import type { ScreenBox } from "../place/box_chrome.ts";
import { BOX_DIR } from "../sandbox/remote/bootstrap.ts";
import type { Transport } from "./cdp.ts";
import type { DriverPage } from "./guard.ts";

export type BrowserRtcEvents = {
  rtc(report: BrowserRtcReport): void;
  input(input: BrowserInput): void;
  /** What the agent's driver in the box did (./box_driver.ts), in the background. */
  driver?(report: DriverReport): void;
};

/** The in-box driver's word to the holder: the session was used, the agent took control back, which target each of
 * the driver's sessions is on (null: detached). */
export type DriverReport = { used?: boolean; take?: boolean; driverTargets?: [string, string | null][]; driverPage?: DriverPage; sealed?: boolean };

/** What the holder tells the in-box driver as it starts (./box_driver.ts `DriverOptions`). */
export type DriverStart = {
  path: string;
  own: { sessions: string[]; targets: string[] };
  routed: boolean;
  control: BrowserControl;
  /** The holder's connection generation to this Chrome: the driver's ids (./box_driver.ts `driverFirstId`). */
  gen: number;
};

/**
 * The holder's page-request hooks the bridge answers next to Chrome (./box_rtc.ts `pages`): the gate's interception
 * session (egress.ts), whose plain requests it continues, and the UA hook's (user_agent.ts), whose documents' headers it
 * rewrites to `expected`. Auth challenges and failed loads still come to the holder. A bridge before it ignores this,
 * and every request comes to the holder as before.
 */
export type PageHooks = { egress?: string; ua?: { session: string; expected: Record<string, string> } };

/** How long the holder waits for the in-box driver to answer a question its bridge said it understands. */
const DRIVER_ANSWER_MS = 3_000;

export type BrowserRtcLink = {
  readonly transport: Transport;
  watch(frame: BrowserWatchFrame | null): void;
  controlTo(control: BrowserControl): void;
  rtc(frame: Omit<BrowserRtcFrame, "sessionId">): void;
  closePeers(): void;
  record(on: boolean): void;
  recordPort(port: number | null, continued?: boolean, offsetMs?: number): void;
  sealed(on: boolean): void;
  url(url: string, target: string, via: string): void;
  /** Starts the agent's driver in the box: its port on the box's loopback, or undefined when the bridge can't. */
  driver(start: DriverStart): Promise<number | undefined>;
  /** The guest's port in the box that goes to the holder's proxy, for what the driver doesn't run itself. */
  driverUpstream(port: number): void;
  /** Stops the driver: every command goes to the holder's proxy again. */
  driverOff(): void;
  /** Hands the bridge the page-request hooks it answers itself from here on. */
  pages(hooks: PageHooks): void;
  /** What the driver counted so far (its sockets, commands and refusals), once it answers. */
  driverCounts(): Promise<Record<string, number> | undefined>;
  flush(): void;
  drop(): void;
};

function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

const shq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** What a bridge's start line prints once it started. */
export const BRIDGE_STARTED = "box-browser-rtc:started";

/** A bridge to start in a box: the line that does, what that line needs in its environment (never in its text, which
 * the box's process list shows), and where the bridge then waits for whom. */
export type BridgeStart = { script: string; env: Record<string, string>; at: number; cookie: string };

export function bridgeStart(chromePort: number, sessionId: string): BridgeStart {
  const at = 41_000 + Math.floor(Math.random() * 8_999);
  const cookie = randomBytes(16).toString("hex");
  const bin = shq(`${BOX_DIR}/fleetd`);
  const script = `if [ ! -x ${bin} ]; then exit 127; fi; setsid ${bin} box-browser-rtc --chrome-port ${chromePort} --port ${at} --session ${shq(sessionId)} </dev/null >/dev/null 2>&1 & echo ${BRIDGE_STARTED}`;
  return { script, env: { FLEETD_RTC_COOKIE: cookie }, at, cookie };
}

/** Starts `fleetd box-browser-rtc` in `box` and dials it; throws if the box doesn't support it. */
export async function startAndDialBrowserRtc(
  box: ScreenBox,
  chromePort: number,
  sessionId: string,
  events: BrowserRtcEvents,
  ms = 8_000,
): Promise<BrowserRtcLink> {
  const start = bridgeStart(chromePort, sessionId);
  const r = await box.run({ argv: ["sh", "-c", start.script], cwd: "/", env: start.env, timeoutSec: 15 });
  if (r.notRun || r.exitCode !== 0 || !r.outputTail.includes(BRIDGE_STARTED)) {
    throw new Error(r.notRun ?? `box-browser-rtc launch exited ${r.exitCode}`);
  }
  return dialBrowserRtc(box, start, events, ms);
}

/** Dials the bridge that `start`'s line started; throws when it doesn't answer. */
export async function dialBrowserRtc(box: ScreenBox, { at, cookie }: BridgeStart, events: BrowserRtcEvents, ms = 8_000): Promise<BrowserRtcLink> {
  const deadline = Date.now() + Math.min(ms, 8_000);
  let sock: Duplex | undefined;
  let lastErr: unknown;
  for (let wait = 10; Date.now() < deadline; wait = Math.min(wait * 2, 100)) {
    try {
      sock = await box.dial("127.0.0.1", at);
      (sock as { setNoDelay?: (on?: boolean) => void }).setNoDelay?.(true);
      break;
    } catch (e) {
      lastErr = e;
      await Bun.sleep(wait);
    }
  }
  if (!sock) throw new Error(`box-browser-rtc didn't answer: ${(lastErr as Error | undefined)?.message ?? "timeout"}`);

  let open = true;
  let buf: Buffer = Buffer.alloc(0);
  let onMsg: (text: string) => void = () => {};
  const closes: (() => void)[] = [];
  const ready = Promise.withResolvers<void>();
  /** Whether the bridge said, as it got ready, that it runs the driver: one before it doesn't, and never answers. */
  let canDrive = false;
  let driverAnswer: ((m: { port?: number; counts?: Record<string, number> } | undefined) => void) | undefined;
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
      if (type === 1) {
        onMsg(payload.toString("utf8"));
      } else if (type === 2) {
        try {
          const msg = JSON.parse(payload.toString("utf8")) as {
            ready?: boolean;
            can?: unknown;
            rtc?: BrowserRtcReport;
            input?: BrowserInput;
            driver?: { port?: number; counts?: Record<string, number> };
          } & DriverReport & { driverSealed?: boolean };
          if (msg.ready) {
            if (Array.isArray(msg.can) && msg.can.includes("driver")) canDrive = true;
            ready.resolve();
          }
          if (msg.rtc) events.rtc(msg.rtc);
          if (msg.input) events.input(msg.input);
          if (msg.driver) driverAnswer?.(msg.driver);
          if (msg.used || msg.take || msg.driverTargets || msg.driverPage || msg.driverSealed) {
            events.driver?.({
              ...(msg.driverSealed ? { sealed: true } : {}),
              ...(msg.used ? { used: true } : {}),
              ...(msg.take ? { take: true } : {}),
              ...(msg.driverPage ? { driverPage: msg.driverPage } : {}),
              ...(Array.isArray(msg.driverTargets) ? { driverTargets: msg.driverTargets } : {}),
            });
          }
        } catch {}
      }
    }
  });

  const onEnd = () => {
    ready.reject(new Error("box-browser-rtc closed before ready"));
    driverAnswer?.(undefined);
    if (!open) return;
    open = false;
    sock.destroy();
    for (const fn of closes) fn();
  };
  sock.on("end", onEnd);
  sock.on("close", onEnd);
  sock.on("error", onEnd);

  try {
    await Promise.race([
      ready.promise,
      Bun.sleep(Math.min(ms, 4_000)).then(() => Promise.reject(new Error("box-browser-rtc ready timeout"))),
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
    send(2, Buffer.from(JSON.stringify(obj), "utf8"));
  };

  /** One question to the driver at a time: its answer, or undefined after DRIVER_ANSWER_MS or the bridge's end. */
  let asking: Promise<unknown> = Promise.resolve();
  const ask = (obj: Record<string, unknown>) => {
    const mine = asking.then(
      () =>
        new Promise<{ port?: number; counts?: Record<string, number> } | undefined>((resolve) => {
          if (!open || !canDrive) return resolve(undefined);
          const timer = setTimeout(() => done(undefined), DRIVER_ANSWER_MS);
          const done = (m: { port?: number; counts?: Record<string, number> } | undefined) => {
            clearTimeout(timer);
            driverAnswer = undefined;
            resolve(m);
          };
          driverAnswer = done;
          sendJson(obj);
        }),
    );
    asking = mine;
    return mine;
  };

  const transport: Transport = {
    send: (text: string) => send(1, Buffer.from(text, "utf8")),
    onMessage: (fn: (text: string) => void) => {
      onMsg = fn;
    },
    onClose: (fn: () => void) => {
      if (open) closes.push(fn);
      else fn();
    },
    close: () => {
      open = false;
      sock.destroy();
    },
  };

  return {
    transport,
    watch: (frame) => sendJson({ watch: frame }),
    controlTo: (control) => sendJson({ control }),
    rtc: (frame) => sendJson({ rtc: frame }),
    closePeers: () => sendJson({ rtcCloseAll: true }),
    record: (on) => sendJson({ record: on }),
    recordPort: (port, continued, offsetMs) =>
      sendJson({
        recordPort: port,
        ...(continued ? { recordContinued: true } : {}),
        ...(offsetMs !== undefined ? { recordOffsetMs: offsetMs } : {}),
      }),
    sealed: (on) => sendJson({ sealed: on }),
    url: (url, target, via) => sendJson({ url, target, via }),
    driver: (start) => ask({ driver: start }).then((m) => (typeof m?.port === "number" && m.port > 0 ? m.port : undefined)),
    driverUpstream: (port) => sendJson({ driverUpstream: port }),
    driverOff: () => sendJson({ driverOff: true }),
    pages: (hooks) => {
      if (canDrive) sendJson({ pages: hooks });
    },
    driverCounts: () => ask({ driverCounts: true }).then((m) => m?.counts),
    flush: () => {
      send(1, Buffer.alloc(0));
    },
    drop: () => {
      open = false;
      sock.destroy();
    },
  };
}

// A hosted agent's browser in its box: Chrome runs beside the agent's files and on its network, never on the machine
// that drives it. What drives it stays outside the box (the browser broker: its guard, its fills, its recording), and
// only the stream crosses: a connection the box's guest makes inside the box (../sandbox/box.ts `dial`) to a port on
// the box's loopback, where socat hands it to Chrome's pipe.
//
// Chrome's pipe is two FIFOs in the screen's folder, which the launcher holds open itself, so Chrome never sees its
// pipe close when a connection drops (the box's link redialled, or the instance driving it replaced by another):
// socat takes the next connection on the same port, one at a time, for GRACE_MS after each one ends. With none by then,
// or once Chrome exits, the launcher's whole process session goes, Chrome with it. Messages crossing as a connection
// drops are lost with it: a new connection starts with a lone NUL, which ends a frame the last one left cut short
// (Chrome answers it as no command), so that piece never swallows the new connection's first command. Where the cut
// fell right before the old command's own NUL, that piece is a whole command, which the NUL completes: Chrome runs it
// once, as the old connection asked, and its answer, under an old id, is dropped. A new connection's own ids never meet
// an old one's answers (BrowserBroker `adopt`).
//
// The guard and the no-read-back seal hold for the agent's driver, which reaches Chrome only through the broker's
// proxy, outside the box. They don't hold against the box itself: a process in it can open the FIFOs, or socat's port
// on the box's loopback while it waits for a connection, and speak raw CDP to Chrome, as it could already reach
// Chrome's pipe through /proc as the same user. What the seal keeps from the agent is what the broker fills over its
// own connection and never sends back on the driver's.
//
// Each Chrome keeps its files in a folder of its own under /tmp in the box, and runs in a process session of its own
// (setsid), so ending it kills that session and everything in it, and nothing else of the box's. A bot's kept profile
// (its sign-ins) may live elsewhere in the box: it is readied before the launch and pruned after, never deleted. The
// template has what it needs (sandbox/image/Dockerfile): Playwright's headless shell at $CHROME, and socat.
// Box side (docs/CONTRIBUTING.md "The package"): what it does in the box goes through the box's own calls.
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { Cdp, type Transport } from "../browser/cdp.ts";
import { type BridgeStart, bridgeStart, type BrowserRtcEvents, type BrowserRtcLink, BRIDGE_STARTED, dialBrowserRtc, startAndDialBrowserRtc } from "../browser/box_rtc_link.ts";
import { ADB_SERVER_PORT } from "../device/pins.ts";
import { args as chromeArgs, type ChromeHandle, KEPT_PREFS, type Launched, merge, NOT_KEPT } from "../browser/launch_args.ts";
import { buildUserAgent, hasUserAgentFlag, parseBoxProbe } from "../browser/user_agent.ts";
import type { Box } from "../sandbox/box.ts";

/** What a screen needs of its box. */
/** A box a screen runs in; `redirect` where its guest takes it (the agent's browser driver in the box, ../browser/box_driver.ts). */
export type ScreenBox = Pick<Box, "run" | "write" | "dial"> & Partial<Pick<Box, "redirect">>;
/** And a kept profile's, whose preferences it reads where it can. */
export type KeptBox = ScreenBox & Partial<Pick<Box, "read">>;

/** Where the template keeps Chrome when the box's environment doesn't name it (CHROME), and the pre-upgrade fallback. */
const CHROME = "/usr/local/bin/chrome";
const CHROME_FALLBACK = "/usr/local/bin/chrome-headless-shell";
/** The PATH of what is started in the box. */
export const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** How long a box's Chrome waits for a new connection once one dropped, before it goes. */
export const GRACE_MS = 60_000;
/** How long a screen may take to answer once started: a cold Chrome or Xvfb in a fresh box (a test's own); and the
 * grace a box's Chrome keeps after a dropped connection (a test's own too). */
export const timing = { upMs: 30_000, graceMs: GRACE_MS };
/** How long the close waits for Chrome to close by itself, writing out a kept profile's cookies. */
const CLOSE_MS = 2_000;

export const hex = (n: number) => randomBytes(n).toString("hex");
export const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
export const enc = (s: string) => new TextEncoder().encode(s);
/** A port on the box's loopback for one screen's stream: a random one, which a box's few screens rarely share. Under
 * every kernel's ephemeral range (Linux's from 32768, macOS's from 49152), where a busy machine's own connections each
 * take a port at random: one held a held Chrome's port as its socat first listened, or between two of its listens, and
 * the launcher went, Chrome with it. Never a port fleetd itself listens on there (`FIXED`). */
export const port = (draw = randomBytes(2).readUInt16LE(0)): number => {
  const at = 10_000 + (draw % 10_000);
  return FIXED.has(at) ? port(draw + 1) : at;
};
/** The fixed ports in `port`'s range that fleetd listens on in a box, or on this machine: the node's own adb server's. */
const FIXED = new Set([ADB_SERVER_PORT]);
/** Whether a launcher's socat log (`accepts.log` in its folder) says its port was taken: the launcher went at once. */
export const portTaken = (log: string) => log.includes("Address already in use");
/** Where a box's Chrome listens: `port`'s pick, or a test's own. */
export const ports = { next: port };

/** Runs `script` with `sh` in the box; throws what it printed when it fails. */
export async function sh(box: ScreenBox, script: string, env: Record<string, string> = {}, timeoutSec = 30): Promise<string> {
  const out = await box.run({ argv: ["sh", "-c", script], cwd: "/", env: { PATH, ...env }, timeoutSec });
  if (out.notRun) throw new Error(out.notRun);
  if (out.exitCode !== 0) throw new Error(out.outputTail.trim().slice(-500) || `exit ${out.exitCode}`);
  return out.outputTail;
}

/** Starts `script` (a file in the box) in a process session of its own that outlives the call, its session's pid
 * written to `pidFile`. */
export const detach = (box: ScreenBox, script: string, pidFile: string, env: Record<string, string> = {}) => sh(box, detached(script, pidFile), env);
const detached = (script: string, pidFile: string) => `setsid sh ${shq(script)} </dev/null >/dev/null 2>&1 & echo $! > ${shq(pidFile)}`;

/**
 * Kills every process session whose id a file in `dir` names (by its session id, as dash's `kill` takes no negative
 * id; never an empty or zero one, which would be pkill's own session), removes `dir`, then kills anything still
 * naming it (Xvfb by its cookie, Chrome by its profile). That last pkill is exec'd: the sweep's own shell names `dir`
 * too, and as pkill it is never one it kills.
 */
export const sweep = (box: ScreenBox, dir: string) =>
  sh(
    box,
    `for f in ${shq(dir)}/*.pid; do [ -f "$f" ] || continue; p=$(cat "$f" 2>/dev/null); case "$p" in ''|*[!0-9]*|0) ;; *) pkill -KILL -s "$p" 2>/dev/null ;; esac; done; rm -rf ${shq(dir)}; exec pkill -KILL -f -- ${shq(dir)} 2>/dev/null`,
  ).catch(() => "");

/** A stream to `port` on the box's loopback once something listens there, trying again until `ms` is up. */
export async function dialUntil(box: ScreenBox, at: number, ms = timing.upMs): Promise<Duplex> {
  const deadline = Date.now() + ms;
  const delays = [10, 15, 25, 50, 100];
  let attempt = 0;
  for (;;) {
    try {
      const s = await box.dial("127.0.0.1", at);
      (s as { setNoDelay?: (on?: boolean) => void }).setNoDelay?.(true);
      return s;
    } catch (e) {
      if (Date.now() > deadline) throw new Error(`nothing answered in the box within ${ms / 1000} s: ${(e as Error).message}`);
    }
    await Bun.sleep(delays[Math.min(attempt++, delays.length - 1)]!);
  }
}

/** Chrome's pipe (NUL-framed JSON, as on fds 3 and 4) over a stream. */
export function streamTransport(s: Duplex): Transport {
  (s as { setNoDelay?: (on?: boolean) => void }).setNoDelay?.(true);
  let onMessage: (text: string) => void = () => {};
  const closes: (() => void)[] = [];
  let open = true;
  let buffered = Buffer.alloc(0);
  s.on("data", (chunk: Buffer) => {
    buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk]);
    for (let at = buffered.indexOf(0); at >= 0; at = buffered.indexOf(0)) {
      const frame = buffered.subarray(0, at).toString("utf8");
      buffered = buffered.subarray(at + 1);
      onMessage(frame);
    }
  });
  const closed = () => {
    if (!open) return;
    open = false;
    for (const fn of closes.splice(0)) fn();
  };
  s.on("close", closed);
  s.on("end", closed);
  s.on("error", closed);
  return {
    send(text) {
      if (!open) return false;
      s.write(`${text}\0`);
      return true;
    },
    onMessage: (fn) => (onMessage = fn),
    onClose: (fn) => closes.push(fn),
    close: () => {
      open = false;
      s.destroy();
    },
  };
}

/** How a box's Chrome starts: on a kept profile at `profile` (a folder in the box) rather than a throwaway one, and
 * the browser at `chrome` rather than the box's $CHROME. A machine's own Chrome held this way (../browser/held.ts) gives
 * its folder (`dir`), Chrome's sandbox where the machine allows it, its own grace, and how the launcher is started
 * (`start`: in a scope of its own, so it outlives the node). */
export type BoxChromeOptions = {
  profile?: string;
  chrome?: string;
  dir?: string;
  sandboxed?: boolean;
  graceMs?: number;
  start?: (script: string, pidFile: string) => Promise<void>;
  /** Direct WebRTC bridge in the box (`box-browser-rtc`): when set, tries to bridge Chrome's pipe through it. */
  rtc?: { sessionId: string } & BrowserRtcEvents;
};

/** Chrome on the FIFOs, its stderr to its log. */
const chromeLine = (dir: string, chrome: string, argv: string[]) =>
  `exec ${chrome} ${argv.map(shq).join(" ")} 3<${shq(`${dir}/in`)} 4>${shq(`${dir}/out`)} </dev/null >/dev/null 2>>${shq(`${dir}/chrome.log`)}\n`;

/** The launcher: the FIFOs, which it holds open itself, Chrome on them (chrome.sh), and socat handing each connection
 * to them in turn. */
function launcher(dir: string, at: number, graceSec: number): string {
  const q = (name: string) => shq(`${dir}/${name}`);
  return [
    `mkfifo ${q("in")} ${q("out")}`,
    // Held read-write here: Chrome's reads never end and its writes never fail while no connection is there.
    `exec 5<>${q("in")} 6<>${q("out")}`,
    `sh ${q("chrome.sh")} &`,
    "c=$!",
    // Chrome gone: so is everything of this session, and the connection with it.
    `( while kill -0 "$c" 2>/dev/null; do sleep 1; done; kill -KILL 0 ) &`,
    // One connection at a time, however it ended; none within the grace ends the session (socat logs each accept).
    "while :; do",
    `  : >${q("accepts.log")}`,
    `  socat -d -d -lf ${q("accepts.log")} -t 1 TCP-LISTEN:${at},bind=127.0.0.1,reuseaddr,nodelay,accept-timeout=${graceSec} OPEN:${q("out")},rdonly!!OPEN:${q("in")},wronly`,
    `  grep -q 'accepting connection' ${q("accepts.log")} || break`,
    "done",
    "kill -KILL 0",
    "",
  ].join("\n");
}

/** Waits (3 s at most) until the launcher in `dir` listens: the bridge dials it once, as the holder reaches the bridge. */
const listening = (dir: string) =>
  `n=0; until grep -q listening ${shq(`${dir}/accepts.log`)} 2>/dev/null || [ "$n" -ge 300 ]; do n=$((n+1)); sleep 0.01; done`;

/** Readies a bot's kept profile at `dir` in the box for a launch: made when new, the lock and leftovers of a browser
 * before it cleared, what it doesn't keep deleted, and its preferences set (no saved password or form entry, so a value
 * `fill_credential` typed stays only in the session that typed it). */
export async function readyKeptInBox(box: KeptBox, dir: string): Promise<void> {
  const prefs = `${dir}/Default/Preferences`;
  try {
    await sh(
      box,
      `mkdir -p ${shq(`${dir}/Default`)} && chmod 700 ${shq(dir)} && cd ${shq(dir)} && rm -f SingletonLock SingletonSocket SingletonCookie && (cd Default && rm -rf ${NOT_KEPT.map(shq).join(" ")})`,
    );
    let merged: Record<string, unknown> = {};
    try {
      const read = box.read ? (JSON.parse(new TextDecoder().decode(await box.read(prefs, 8 << 20))) as unknown) : undefined;
      if (read && typeof read === "object" && !Array.isArray(read)) merged = read as Record<string, unknown>;
    } catch {}
    await box.write(prefs, enc(JSON.stringify(merge(merged, structuredClone(KEPT_PREFS)))), 0o600);
  } catch (e) {
    throw new Error(`cannot ready the bot's profile in the box: ${(e as Error).message}`);
  }
}

/** Deletes what a kept profile at `dir` in the box doesn't keep, with no browser on it. */
export const pruneKeptInBox = (box: ScreenBox, dir: string) =>
  sh(box, `cd ${shq(`${dir}/Default`)} 2>/dev/null && rm -rf ${NOT_KEPT.map(shq).join(" ")}; true`);

/** The Chrome at `handle` over a new stream, its pipe answering, and its close. `firstId`: the connection's first id;
 * `again`: an earlier connection to it may have left a frame cut short; `bridge`: the bridge its launch started already. */
async function connected(
  box: ScreenBox,
  handle: ChromeHandle,
  kept: string | undefined,
  firstId: number,
  ms: number,
  again = false,
  rtc?: { sessionId: string } & BrowserRtcEvents,
  bridge?: BridgeStart,
): Promise<Launched> {
  let rtcLink: BrowserRtcLink | undefined;
  let stream: Duplex | undefined;
  if (rtc) {
    try {
      rtcLink = bridge ? await dialBrowserRtc(box, bridge, rtc, ms) : await startAndDialBrowserRtc(box, handle.port, rtc.sessionId, rtc, ms);
      if (again) rtcLink.flush();
    } catch {
      rtcLink = undefined;
    }
  }
  if (!rtcLink) {
    stream = await dialUntil(box, handle.port, ms);
    // A frame the last connection left cut short ends here, rather than in front of this one's first: as an empty one,
    // or as the whole command it was but for its NUL, which Chrome then runs, its answer (an old id) dropped.
    if (again) stream.write("\0");
  }
  const cdp = new Cdp(rtcLink ? rtcLink.transport : streamTransport(stream!), firstId);
  const answers = cdp.version().then(
    () => true,
    () => false,
  );
  // Asked along with it, for the broker's sessions on the whole browser that every start makes.
  cdp.browserTarget().catch(() => {});
  const ready = await Promise.race([
    answers,
    Bun.sleep(timing.upMs).then(() => false),
  ]);
  const close = async () => {
    await Promise.race([cdp.call(undefined, "Browser.close").catch(() => {}), Bun.sleep(CLOSE_MS)]);
    rtcLink?.drop();
    stream?.destroy();
    cdp.shut();
    await sweep(box, handle.dir);
    if (kept) await pruneKeptInBox(box, kept).catch(() => {});
  };
  if (!ready) {
    rtcLink?.drop();
    stream?.destroy();
    cdp.shut();
    throw new Error("it didn't answer on its pipe");
  }
  return { cdp, alive: () => !cdp.isClosed(), close, handle: { ...handle, ...(kept ? { profile: kept } : {}) }, ...(rtcLink ? { rtcLink } : {}) };
}

/**
 * A fresh Chrome in the box, on a throwaway profile (or the bot's kept one), with `extra` flags: what the browser
 * broker drives, records and streams as it does a Chrome of its own (../browser/chrome.ts `launch`). Without Chrome's
 * own sandbox: the box is the sandbox, and its user may be root, whom Chrome's refuses.
 */
export async function boxChrome(box: KeptBox, extra: string[] = [], o: BoxChromeOptions = {}): Promise<Launched> {
  const dir = o.dir ?? `/tmp/fleetd-browser-${hex(6)}`;
  const at = ports.next();
  const profile = o.profile ?? `${dir}/profile`;
  const resolveChrome = o.chrome
    ? `b=${shq(o.chrome)}`
    : `b="\${CHROME:-}"; [ -n "$b" ] || { [ -x ${shq(CHROME)} ] && b=${shq(CHROME)} || b=${shq(CHROME_FALLBACK)}; }`;
  const probed = await sh(
    box,
    `mkdir -p ${shq(o.profile ? dir : profile)} && chmod 700 ${shq(dir)} && ${resolveChrome} && printf 'OS=%s\\nARCH=%s\\nVER=%s\\nMAC=%s\\nBIN=%s\\n' "$(uname -s 2>/dev/null || true)" "$(uname -m 2>/dev/null || true)" "$("$b" --version 2>/dev/null | head -n 1 || true)" "$(sw_vers -productVersion 2>/dev/null || true)" "$b"`,
  );
  const { version, host, bin } = parseBoxProbe(probed);
  const resolved = o.chrome ?? bin ?? CHROME;
  const flags =
    version && host && !hasUserAgentFlag(extra)
      ? [`--user-agent=${buildUserAgent(version, host).userAgent}`, ...extra]
      : extra;
  const argv = chromeArgs(resolved, profile, o.sandboxed ?? false, flags);
  if (o.profile) await readyKeptInBox(box, o.profile);
  const [chromeSh, startSh, pidFile] = [`${dir}/chrome.sh`, `${dir}/start.sh`, `${dir}/session.pid`];
  const put = (path: string, text: string) => `printf %s ${shq(text)} >${shq(path)} && chmod 700 ${shq(path)}`;
  const files = `${put(chromeSh, chromeLine(dir, shq(resolved), argv))} && ${put(startSh, launcher(dir, at, Math.max(1, Math.ceil((o.graceMs ?? timing.graceMs) / 1000))))} || exit 1`;
  try {
    // Each run in a hosted box is a trip to it: its files, its launcher and its bridge go in one.
    let bridge: BridgeStart | undefined;
    if (o.start) {
      await sh(box, files);
      await o.start(startSh, pidFile);
    } else {
      bridge = o.rtc && bridgeStart(at, o.rtc.sessionId);
      const out = await sh(box, [files, `( unset FLEETD_RTC_COOKIE; ${detached(startSh, pidFile)} )`, ...(bridge ? [listening(dir), `( ${bridge.script} )`, "exit 0"] : [])].join("\n"), bridge?.env);
      if (bridge && !out.includes(BRIDGE_STARTED)) bridge = undefined;
    }
    const launched = await connected(box, { dir, port: at }, o.profile, 1, timing.upMs, false, o.start || bridge ? o.rtc : undefined, bridge);
    return host ? { ...launched, platform: host } : launched;
  } catch (e) {
    const said = await sh(box, `tail -c 600 ${shq(`${dir}/chrome.log`)} 2>/dev/null || true`).catch(() => "");
    await sweep(box, dir);
    throw new Error(`Chrome didn't start in the agent's box: ${(e as Error).message}${said.trim() ? `: ${said.trim()}` : ""}`);
  }
}

/** The box's Chrome at `handle` again, over a new connection, while it still waits for one (GRACE_MS since the last
 * dropped). `firstId`: the new connection's first id, past any the last one used. Throws when it is gone. */
export function reattachChrome(
  box: ScreenBox,
  handle: ChromeHandle,
  firstId: number,
  ms = timing.upMs,
  rtc?: { sessionId: string } & BrowserRtcEvents,
): Promise<Launched> {
  return connected(box, { dir: handle.dir, port: handle.port }, handle.profile, firstId, ms, true, rtc);
}

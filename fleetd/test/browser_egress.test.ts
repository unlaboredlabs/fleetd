// A browser session on fleetd's computers out through its workspace's own address (src/node/browser/egress.ts): the
// gate its Chrome goes through (gate.ts), the one socket that carries its streams to the person's machine
// (shared/egress_mux.ts) and that machine's side (node/egress), then a real Chrome through each route: a throwaway
// proxy of the test's own standing in for one an admin pasted, and a stand-in workspace's socket to this machine's
// exit for "Through my computer".
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { type BrokerHost, BrowserBroker } from "../src/node/browser/broker.ts";
import { launch } from "../src/node/browser/chrome.ts";
import { type EgressRoute, flags, GATE_USER } from "../src/node/browser/egress.ts";
import { serveGate } from "../src/node/browser/gate.ts";
import { refusal } from "../src/node/browser/guard.ts";
import type { Recording, RecordingStore } from "../src/node/browser/recording.ts";
import type { ScreenBox } from "../src/node/place/box_chrome.ts";
import { dialExit, exitAccept, exitUrl, isPublic } from "../src/node/egress/index.ts";
import { EgressMux } from "../src/shared/egress_mux.ts";
import { CLOSE, decode, encode, OPEN, parseTarget, target, WINDOW } from "../src/shared/egress_wire.ts";
import { chrome as realChrome } from "./browser_rig.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const TOKEN = "ab".repeat(32);
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as { port: number }).port;
}

/** A TCP server that answers each line with it upper-cased, and says "bye" when the other side ends its writes. */
async function echo(): Promise<number> {
  const sockets = new Set<Socket>();
  const port = await listen(
    createServer({ allowHalfOpen: true }, (s) => {
      sockets.add(s);
      s.on("data", (d: Buffer) => s.write(d.toString().toUpperCase()));
      s.on("end", () => s.end("bye"));
      s.on("error", () => {});
    }),
  );
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  return port;
}

const dial = (port: number) =>
  new Promise<Duplex>((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => resolve(s)).once("error", reject);
  });

/** One raw exchange with the gate: what it answered, until it closed or `ms` passed. */
async function ask(gatePort: number, text: string, after?: (s: Socket) => void, ms = 1_000): Promise<string> {
  const s = connect(gatePort, "127.0.0.1");
  let got = "";
  s.on("data", (d) => {
    got += d.toString();
    after?.(s);
    after = undefined;
  });
  s.write(text);
  await new Promise<void>((resolve) => {
    s.on("close", () => resolve());
    setTimeout(() => {
      s.destroy();
      resolve();
    }, ms);
  });
  return got;
}

/** A gate on a port of its own, its token and route as the test says. */
async function gateAt(gate: { token: string | undefined; route: () => Promise<EgressRoute> }): Promise<number> {
  const sockets = new Set<Socket>();
  const port = await listen(
    createServer((s) => {
      sockets.add(s);
      void serveGate(s, gate);
    }),
  );
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  return port;
}

test("the gate takes only the session's token, and never goes out from the computer's own address", async () => {
  const echoPort = await echo();
  const opened: string[] = [];
  let route: EgressRoute = {
    kind: "via",
    open: async (host, port) => {
      opened.push(`${host}:${port}`);
      return dial(echoPort);
    },
  };
  const port = await gateAt({ token: TOKEN, route: async () => route });
  const connectTo = (auth?: string) => `CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`;

  // Anything in the box without the token (git, curl, a package manager): asked for it, and nothing is opened.
  expect(await ask(port, connectTo())).toStartWith("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic");
  expect(await ask(port, connectTo(basic(GATE_USER, "cd".repeat(32))))).toStartWith("HTTP/1.1 407");
  expect(await ask(port, connectTo(basic("someone", TOKEN)))).toStartWith("HTTP/1.1 407");
  expect(opened).toEqual([]);

  // The session's Chrome: a tunnel to the destination by the route, its bytes both ways.
  const got = await ask(port, connectTo(basic(GATE_USER, TOKEN)), (s) => s.write("hello\n"));
  expect(got).toBe("HTTP/1.1 200 Connection Established\r\n\r\nHELLO\n");
  expect(opened).toEqual(["site.test:443"]);

  // Plain http: the request goes on in origin-form, without the gate's credentials, and its connection closes after it.
  const plain = await ask(port, `GET http://site.test/a?b=1 HTTP/1.1\r\nHost: site.test\r\nProxy-Authorization: ${basic(GATE_USER, TOKEN)}\r\nProxy-Connection: keep-alive\r\n\r\n`);
  expect(plain).toBe("GET /A?B=1 HTTP/1.1\r\nHOST: SITE.TEST\r\nCONNECTION: CLOSE\r\n\r\n");
  expect(opened.at(-1)).toBe("site.test:80");
  // A host name with an underscore, as real subdomains have, goes through too.
  const underscored = `CONNECT my_app.site.test:443 HTTP/1.1\r\nProxy-Authorization: ${basic(GATE_USER, TOKEN)}\r\n\r\n`;
  expect(await ask(port, underscored)).toStartWith("HTTP/1.1 200 Connection Established");
  expect(opened.at(-1)).toBe("my_app.site.test:443");
  opened.pop();

  // The machine went offline: the reason, and nothing out.
  route = { kind: "down", message: "Your computer studio-mac is offline, so this browser can't go out through it." };
  const down = await ask(port, connectTo(basic(GATE_USER, TOKEN)));
  expect(down).toStartWith("HTTP/1.1 502 Bad Gateway");
  expect(down).toContain("studio-mac is offline");
  // Turned off since the session started: refused, never direct.
  route = { kind: "direct" };
  expect(await ask(port, connectTo(basic(GATE_USER, TOKEN)))).toContain("403 Forbidden");
  // The route can't reach the destination: a 502, the route's reason with it.
  route = { kind: "via", open: () => Promise.reject(new Error("example.test is not on the public internet")) };
  expect(await ask(port, connectTo(basic(GATE_USER, TOKEN)))).toContain("example.test is not on the public internet");
  expect(opened).toHaveLength(2);
});

test("a gate with no routed browser behind it refuses every request; a request it can't read is refused too", async () => {
  const port = await gateAt({ token: undefined, route: () => Promise.reject(new Error("not asked")) });
  expect(await ask(port, `CONNECT site.test:443 HTTP/1.1\r\nProxy-Authorization: ${basic(GATE_USER, TOKEN)}\r\n\r\n`)).toStartWith("HTTP/1.1 403");
  const routed = await gateAt({ token: TOKEN, route: () => Promise.reject(new Error("not asked")) });
  expect(await ask(routed, "hello\r\n\r\n")).toStartWith("HTTP/1.1 400");
  expect(await ask(routed, `GET https://site.test/ HTTP/1.1\r\nProxy-Authorization: ${basic(GATE_USER, TOKEN)}\r\n\r\n`)).toStartWith("HTTP/1.1 400");
});

test("Chrome's flags: the gate on the box's loopback, no DNS of its own, no QUIC, WebRTC only through the proxy", () => {
  expect(flags()).toEqual([
    "--proxy-server=http://127.0.0.1:9334",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ]);
});

test("a routed session's driver can't make a browser context on a proxy of its own", () => {
  const routed = { isOwn: () => false, isOwnTarget: () => false, sealed: () => false, routed: true };
  expect(refusal(routed, { method: "Target.createBrowserContext", params: { proxyServer: "http://elsewhere:8080" } })).toContain("workspace's own address");
  expect(refusal(routed, { method: "Target.createBrowserContext", params: { proxyBypassList: "*" } })).toContain("workspace's own address");
  expect(refusal(routed, { method: "Target.createBrowserContext", params: {} })).toBeUndefined();
  expect(refusal({ ...routed, routed: false }, { method: "Target.createBrowserContext", params: { proxyServer: "http://elsewhere:8080" } })).toBeUndefined();
});

test("the socket's frames: a stream's target, its bytes, a reason", () => {
  expect(decode(encode(OPEN, 7, new TextEncoder().encode(target("::1", 443))))).toMatchObject({ type: OPEN, stream: 7 });
  expect(new TextDecoder().decode(decode(encode(OPEN, 7, new TextEncoder().encode(target("::1", 443))))!.payload)).toBe("[::1]:443");
  expect(parseTarget("[::1]:443")).toEqual({ host: "::1", port: 443 });
  expect(parseTarget("example.com:80")).toEqual({ host: "example.com", port: 80 });
  // Real subdomains carry underscores (_dmarc, my_app.example.com): the browser reaches them, so the wire does too.
  expect(parseTarget("my_app.example.com:443")).toEqual({ host: "my_app.example.com", port: 443 });
  for (const bad of ["example.com", "example.com:0", "example.com:70000", "a b:1", "[zz]:1"]) expect(parseTarget(bad)).toBeUndefined();
  expect(decode(new Uint8Array([9, 0, 0, 0, 1]))).toBeUndefined();
  expect(decode(new Uint8Array([CLOSE, 0, 0]))).toBeUndefined();
});

/** The workspace's end and the machine's, joined in memory; `sent` counts each side's DATA bytes not yet credited. */
function joined(accept: (host: string, port: number) => Promise<Duplex>) {
  let hub!: EgressMux;
  let exit!: EgressMux;
  const inFlight = { toExit: 0, toHub: 0, most: 0 };
  const watch = (bytes: Uint8Array, way: "toExit" | "toHub") => {
    const f = decode(bytes)!;
    if (f.type === 3) inFlight[way] += f.payload.length;
    if (f.type === 5) inFlight[way === "toExit" ? "toHub" : "toExit"] -= new DataView(f.payload.buffer, f.payload.byteOffset).getUint32(0);
    inFlight.most = Math.max(inFlight.most, inFlight.toExit, inFlight.toHub);
  };
  hub = new EgressMux({
    send: (b) => {
      watch(b, "toExit");
      queueMicrotask(() => exit.receive(b));
    },
    close: () => exit.closed(),
  });
  exit = new EgressMux(
    {
      send: (b) => {
        watch(b, "toHub");
        queueMicrotask(() => hub.receive(b));
      },
      close: () => hub.closed(),
    },
    accept,
  );
  return { hub, exit, inFlight };
}

test("the socket carries many streams, each held to its window, half-closes and all", async () => {
  const echoPort = await echo();
  const { hub, exit, inFlight } = joined(async (host, port) => {
    if (host === "refused.test") throw new Error("refused.test is not on the public internet");
    expect(port).toBe(443);
    return dial(echoPort);
  });
  const a = await hub.open("a.test", 443);
  const b = await hub.open("b.test", 443);
  expect(exit.size).toBe(2);
  await expect(hub.open("refused.test", 443)).rejects.toThrow("refused.test is not on the public internet");

  // 4 MB each way through one stream, read slowly at first: never more in flight than its window.
  const big = Buffer.alloc(4 << 20, "x");
  let back = 0;
  a.pause();
  a.on("data", (d: Buffer) => (back += d.length));
  a.write(big);
  await Bun.sleep(100);
  expect(inFlight.most).toBeLessThanOrEqual(WINDOW);
  a.resume();
  const start = Date.now();
  while (back < big.length && Date.now() - start < 10_000) await Bun.sleep(10);
  expect(back).toBe(big.length);
  expect(inFlight.most).toBeLessThanOrEqual(WINDOW);

  // A half-close: the destination hears the end, and its answer still comes back.
  let bText = "";
  b.on("data", (d: Buffer) => (bText += d.toString()));
  b.write("one\n");
  b.end();
  await new Promise<void>((resolve) => b.on("end", () => resolve()));
  expect(bText).toBe("ONE\nbye");

  // The socket went: every stream ends, and nothing more opens.
  a.on("error", () => {});
  hub.close();
  await Bun.sleep(10);
  expect(a.destroyed).toBe(true);
  await expect(hub.open("a.test", 443)).rejects.toThrow("connection closed");
});

test("the machine's side reaches only the public internet", async () => {
  for (const ok of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "::ffff:1.1.1.1", "64:ff9b::808:808"]) expect(isPublic(ok), ok).toBe(true);
  for (const no of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "::ffff:192.168.1.1",
    "::ffff:c0a8:101",
    "64:ff9b::a00:1",
    "not an ip",
  ]) {
    expect(isPublic(no), no).toBe(false);
  }
  const connected: string[] = [];
  const accept = exitAccept(
    async (host) => (host === "home.example" ? [{ address: "93.184.216.34", family: 4 }, { address: "192.168.1.10", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]),
    (address, port) => {
      connected.push(`${address}:${port}`);
      const s = connect(1, "127.0.0.1");
      queueMicrotask(() => s.emit("connect"));
      return s;
    },
  );
  await expect(accept("127.0.0.1", 80)).rejects.toThrow("not on the public internet");
  await expect(accept("localhost", 80)).rejects.toThrow("machine's own network");
  await expect(accept("router.lan", 80)).rejects.toThrow("machine's own network");
  // A name with any address on the person's network is refused whole.
  await expect(accept("home.example", 443)).rejects.toThrow("not on the public internet");
  (await accept("example.com", 443)).destroy();
  expect(connected).toEqual(["93.184.216.34:443"]);
  expect(exitUrl("https://team.fleetd.test/base?x=1", TOKEN)).toBe(`wss://team.fleetd.test/egress/${TOKEN}`);
});

/** A stand-in workspace's `/egress/<token>`: its end of each machine's socket. */
async function workspace() {
  const muxes: EgressMux[] = [];
  const server = Bun.serve<{ mux?: EgressMux }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, s) {
      if (new URL(req.url).pathname !== `/egress/${TOKEN}`) return new Response("no", { status: 404 });
      return s.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.data.mux = new EgressMux({ send: (b) => void ws.send(b), close: () => ws.close() });
        muxes.push(ws.data.mux);
      },
      message(ws, m) {
        ws.data.mux?.receive(typeof m === "string" ? new TextEncoder().encode(m) : new Uint8Array(m));
      },
      close(ws) {
        ws.data.mux?.closed();
      },
    },
  });
  cleanups.push(() => void server.stop(true));
  const ready = async () => {
    const start = Date.now();
    while (!muxes.length && Date.now() - start < 5_000) await Bun.sleep(10);
    return muxes[0]!;
  };
  return { url: `http://127.0.0.1:${server.port}`, ready };
}

test("the machine dials the workspace back once, and its streams ride that one socket", async () => {
  const echoPort = await echo();
  const ws = await workspace();
  const asked: string[] = [];
  const exit = dialExit(ws.url, TOKEN, async (host, port) => {
    asked.push(`${host}:${port}`);
    return dial(echoPort);
  });
  cleanups.push(() => exit.close());
  const hub = await ws.ready();
  const streams = await Promise.all([hub.open("a.test", 443), hub.open("b.test", 443)]);
  const answers = await Promise.all(
    streams.map(
      (s, i) =>
        new Promise<string>((resolve) => {
          s.once("data", (d: Buffer) => resolve(d.toString()));
          s.write(`stream ${i}\n`);
        }),
    ),
  );
  expect(answers).toEqual(["STREAM 0\n", "STREAM 1\n"]);
  expect(asked.sort()).toEqual(["a.test:443", "b.test:443"]);
  for (const s of streams) s.destroy();
});

/** A throwaway proxy, as an admin might paste: Basic credentials, CONNECT and plain http, each to the test's site
 * whatever name it asked for. What it was asked is in `asked`. */
async function throwawayProxy(sitePort: number) {
  const asked: string[] = [];
  const sockets = new Set<Socket>();
  const port = await listen(
    createServer((s) => {
      sockets.add(s);
      s.on("error", () => {});
      s.once("data", (d: Buffer) => {
        const text = d.toString("latin1");
        const [line = ""] = text.split("\r\n");
        if (!text.includes(`Proxy-Authorization: ${basic("pasted", "s3cret")}`)) return void s.end("HTTP/1.1 407 No\r\nContent-Length: 0\r\n\r\n");
        asked.push(line);
        const up = connect(sitePort, "127.0.0.1");
        up.on("error", () => s.destroy());
        if (line.startsWith("CONNECT ")) {
          up.once("connect", () => s.write("HTTP/1.1 200 OK\r\n\r\n"));
          s.pipe(up).pipe(s);
        } else {
          up.write(text.replace(/^(\w+) http:\/\/[^/]+/, "$1 "));
          s.pipe(up).pipe(s);
        }
      });
    }),
  );
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  return { port, asked };
}

/** The open() of a cloud's "My own proxy" route: a CONNECT through the pasted proxy with its credentials. */
const throughProxy = (proxyPort: number) => (host: string, port: number) =>
  new Promise<Duplex>((resolve, reject) => {
    const s = connect(proxyPort, "127.0.0.1");
    s.once("connect", () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nProxy-Authorization: ${basic("pasted", "s3cret")}\r\n\r\n`));
    s.once("data", (d: Buffer) => (d.toString().startsWith("HTTP/1.1 200") ? resolve(s) : reject(new Error("the proxy refused it"))));
    s.once("error", reject);
  });

const noVideo: RecordingStore = {
  open: async (meta) =>
    ({ key: meta.sessionId, note: "no video", append: () => {}, filled: () => {}, end: async () => ({ files: [], note: "no video" }) }) as unknown as Recording,
};

/** The page's text once it no longer says "waiting" (a script of its own is still at work), or after 5 s. */
const SETTLED = `new Promise((done) => {
  const until = Date.now() + 5000;
  const look = () => {
    const text = document.body ? document.body.innerText : "";
    if (text !== "waiting" || Date.now() > until) done(text);
    else setTimeout(look, 50);
  };
  look();
})`;

/** A broker as fleetd cloud runs one, its box's Chrome a real one on this machine, its gate on a port of its own. */
async function routedBroker(route: () => EgressRoute) {
  const thread = "t-routed";
  const box: ScreenBox = { run: async () => ({ exitCode: 0, outputTail: "", timedOut: false }), write: async () => {}, dial: () => Promise.reject(new Error("no box")) };
  const host: BrokerHost = {
    call: async () => ({}),
    send: () => {},
    secrets: () => [],
    boxKey: () => ({ open: () => null }),
    recordings: noVideo,
    policy: async () => {},
    boxed: (t) => (t === thread ? { box } : undefined),
    egress: async () => route(),
  };
  const broker = new BrowserBroker(host);
  cleanups.push(() => broker.shutdown());
  const sockets = new Set<Socket>();
  broker.egressPort = await listen(
    createServer((s) => {
      sockets.add(s);
      void broker.serveEgress(thread, s);
    }),
  );
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "egress-chrome-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const launched: string[][] = [];
  broker.inBox = async (_box, _profile, extra = []) => {
    launched.push(extra);
    return (await launch(realChrome!, dir, false, undefined, extra)) as never;
  };
  const call = (op: string, args: Record<string, unknown> = {}) => broker.call(thread, { id: op, cwd: "/", call: { op, ...args } as never });
  /** The text of `url` as the session's Chrome loads it (once it no longer says "waiting"), or the error page's; in a
   * browser context of its own with `newContext`. */
  const load = async (url: string, o: { newContext?: boolean } = {}): Promise<string> => {
    const cdp = broker.live(thread)!.cdp;
    const context = o.newContext ? ((await cdp.call(undefined, "Target.createBrowserContext", {})) as { browserContextId: string }).browserContextId : undefined;
    const { targetId } = (await cdp.call(undefined, "Target.createTarget", { url: "about:blank", ...(context ? { browserContextId: context } : {}) })) as { targetId: string };
    const s = await cdp.attach(targetId);
    await cdp.call(s, "Page.enable");
    const loaded = new Promise<void>((resolve) => {
      const stop = cdp.events((e) => {
        if (e.sessionId === s && e.method === "Page.loadEventFired") {
          stop();
          resolve();
        }
      });
    });
    await cdp.call(s, "Page.navigate", { url });
    await Promise.race([loaded, Bun.sleep(5_000)]);
    const r = (await cdp.call(s, "Runtime.evaluate", { expression: SETTLED, awaitPromise: true, returnByValue: true })) as { result: { value: string } };
    await cdp.call(undefined, "Target.closeTarget", { targetId });
    if (context) await cdp.call(undefined, "Target.disposeBrowserContext", { browserContextId: context });
    return r.result.value;
  };
  return { broker, call, load, launched, gatePort: broker.egressPort };
}

test.skipIf(!realChrome)("a real Chrome through a pasted proxy, then through the person's machine, and refused when it's offline", async () => {
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(`hello ${new URL(req.url).pathname}`) });
  cleanups.push(() => void site.stop(true));
  const sitePort = site.port;
  if (sitePort === undefined) throw new Error("the site has no port");
  const proxy = await throwawayProxy(sitePort);
  // The person's machine: its exit, dialled back to a stand-in workspace, which maps the test's names to the site.
  const ws = await workspace();
  const exit = dialExit(ws.url, TOKEN, async () => dial(sitePort));
  cleanups.push(() => exit.close());
  const machine = await ws.ready();

  let route: EgressRoute = { kind: "via", open: throughProxy(proxy.port) };
  const t = await routedBroker(() => route);
  await t.call("session_start", { purpose: "check the address" });
  expect(t.launched[0]).toEqual(flags(t.gatePort));

  // My own proxy: the page comes through it, by name (Chrome resolved nothing itself).
  expect(await t.load("http://ip.test/one")).toBe("hello /one");
  expect(proxy.asked).toEqual(["CONNECT ip.test:80 HTTP/1.1"]);

  // Through my computer: the same session's next connection goes by the route as it is now.
  route = { kind: "via", open: (host, port) => machine.open(host, port) };
  expect(await t.load("http://ip.test/two")).toBe("hello /two");
  expect(proxy.asked).toHaveLength(1);

  // The machine went offline: the page fails, and the site hears nothing.
  route = { kind: "down", message: "Your computer studio-mac is offline, so this browser can't go out through it." };
  expect(await t.load("http://ip.test/three")).not.toContain("hello");
  // Something else in the box, without the session's token, gets nothing even while the route is up.
  route = { kind: "via", open: throughProxy(proxy.port) };
  expect(await ask(t.gatePort, "CONNECT ip.test:80 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 407");
  expect(proxy.asked).toHaveLength(1);
  await t.call("session_end");

  // A session that starts while the machine is offline doesn't start: the reason, plainly.
  route = { kind: "down", message: "Your computer studio-mac is offline, so this browser can't go out through it." };
  await expect(t.call("session_start", { purpose: "again" })).rejects.toThrow("studio-mac is offline");
  expect(t.launched).toHaveLength(1);
  // With it off, the next session's Chrome goes out on its own, and the gate takes nothing.
  route = { kind: "direct" };
  await t.call("session_start", { purpose: "off" });
  expect(t.launched[1]).toEqual([]);
  expect(await ask(t.gatePort, `CONNECT ip.test:80 HTTP/1.1\r\nProxy-Authorization: ${basic(GATE_USER, TOKEN)}\r\n\r\n`)).toStartWith("HTTP/1.1 403");
}, 30_000);

test.skipIf(!realChrome)("a page on the box's own loopback reaches the internet through the gate, in a new browser context too", async () => {
  // An agent's own dev server, in its box: the page goes direct, and what it fetches from the internet goes through the gate.
  const page = `<body>waiting<script>fetch("http://api.test/sub").then((r) => r.text()).then((t) => { document.body.innerText = "page " + t; }, (e) => { document.body.innerText = "page failed: " + e; });</script></body>`;
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      return path === "/page" ? new Response(page, { headers: { "content-type": "text/html" } }) : new Response(`ok ${path}`, { headers: { "access-control-allow-origin": "*" } });
    },
  });
  cleanups.push(() => void site.stop(true));
  const sitePort = site.port;
  if (sitePort === undefined) throw new Error("the site has no port");
  const opened: string[] = [];
  const t = await routedBroker(() => ({ kind: "via", open: async (host, port) => (opened.push(`${host}:${port}`), dial(sitePort)) }));
  await t.call("session_start", { purpose: "its own dev server" });

  // The browser's first page is on loopback, so its fetch is the first request through the gate: answered all the same.
  expect(await t.load(`http://127.0.0.1:${sitePort}/page`)).toBe("page ok /sub");
  expect(opened).toEqual(["api.test:80"]);
  // A new browser context keeps credentials of its own; its first request through the gate is a fetch too.
  expect(await t.load(`http://localhost:${sitePort}/page`, { newContext: true })).toBe("page ok /sub");
  expect(opened.length).toBeGreaterThan(1);
  expect(new Set(opened)).toEqual(new Set(["api.test:80"]));
  await t.call("session_end");
}, 30_000);

test.skipIf(!realChrome)("a page the route can't reach says why, not a blank page; one with an underscore in its name loads", async () => {
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(`hello ${new URL(req.url).hostname}`) });
  cleanups.push(() => void site.stop(true));
  const sitePort = site.port;
  if (sitePort === undefined) throw new Error("the site has no port");
  let route: EgressRoute = { kind: "via", open: () => Promise.reject(new Error("The workspace's proxy didn't answer in time.")) };
  const t = await routedBroker(() => route);
  await t.call("session_start", { purpose: "a proxy that can't be reached" });

  // https: Chrome shows nothing of a refused CONNECT, and the headless shell draws its own error page blank.
  const failed = await t.load("https://ip.test/");
  expect(failed).toContain("ip.test couldn't be reached through the workspace's own address for browsers.");
  expect(failed).toContain("The workspace's proxy didn't answer in time.");
  // The machine went offline: its reason.
  route = { kind: "down", message: "Your computer studio-mac is offline, so this browser can't go out through it." };
  expect(await t.load("https://ip.test/")).toContain("studio-mac is offline");

  // A page on the box's own loopback never goes through the gate: nothing listening there fails as Chrome would, and
  // never blames the workspace's address.
  const free = createServer();
  const closed = await listen(free);
  await new Promise<void>((resolve) => free.close(() => resolve()));
  expect(await t.load(`http://127.0.0.1:${closed}/`)).not.toContain("workspace's own address");

  // Back up: the page as the site sends it, and a host name with an underscore is no different.
  route = { kind: "via", open: async () => dial(sitePort) };
  expect(await t.load("http://ip.test/")).toBe("hello ip.test");
  expect(await t.load("http://my_app.ip.test/")).toBe("hello my_app.ip.test");
  await t.call("session_end");
}, 30_000);

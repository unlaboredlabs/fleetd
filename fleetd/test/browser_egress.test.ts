// A browser session on fleetd's computers out through its workspace's own address (src/node/browser/egress.ts): the
// gate its Chrome goes through (gate.ts), the one socket that carries its streams to the person's machine
// (shared/egress_mux.ts) and that machine's side (node/egress), then a real Chrome through each route: a throwaway
// proxy of the test's own standing in for one an admin pasted, and a stand-in workspace's socket to this machine's
// exit for "Through one of your computers".
import { afterEach, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { type EgressRoute, flags, GATE_USER } from "../src/node/browser/egress.ts";
import { serveGate } from "../src/node/browser/gate.ts";
import { refusal } from "../src/node/browser/guard.ts";
import { exitAccept, exitUrl, isPublic } from "../src/node/egress/index.ts";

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


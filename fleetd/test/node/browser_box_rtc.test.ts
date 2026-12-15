import { describe, expect, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { RTCPeerConnection } from "werift";
import { serveBrowserRtc } from "../../src/node/browser/box_rtc.ts";

function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

describe("box-browser-rtc", () => {

  test("goes on with the holder's paused page requests next to Chrome, and leaves auth and failed loads to the holder", async () => {
    const chromeReceived: { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown> }[] = [];
    let chrome: Socket | undefined;
    const chromeServer = createServer((s) => {
      chrome = s;
      let buf: Buffer = Buffer.alloc(0);
      s.on("data", (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (let nul = buf.indexOf(0); nul !== -1; nul = buf.indexOf(0)) {
          const msg = buf.subarray(0, nul).toString("utf8");
          buf = buf.subarray(nul + 1);
          if (!msg) continue;
          const parsed = JSON.parse(msg) as (typeof chromeReceived)[number];
          chromeReceived.push(parsed);
          if (parsed.id !== undefined) s.write(`${JSON.stringify({ id: parsed.id, result: {}, ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}) })}\0`);
        }
      });
    });
    await new Promise<void>((r) => chromeServer.listen(0, "127.0.0.1", r));
    const srv = await serveBrowserRtc({
      chromePort: (chromeServer.address() as { port: number }).port,
      port: 0,
      cookie: "c",
      sessionId: "Btest3",
      peer: () => new RTCPeerConnection({ iceServers: [] }),
    });
    const holder = connect({ host: "127.0.0.1", port: srv.port });
    const holderCdp: Record<string, unknown>[] = [];
    const envelopes: Record<string, unknown>[] = [];
    let wake: (() => void) | undefined;
    let hBuf: Buffer = Buffer.alloc(0);
    holder.on("data", (chunk: Buffer) => {
      hBuf = hBuf.length ? Buffer.concat([hBuf, chunk]) : chunk;
      while (hBuf.length >= 4 && hBuf.length >= 4 + hBuf.readUInt32BE(0)) {
        const len = hBuf.readUInt32BE(0);
        const body = hBuf.subarray(4, 4 + len);
        hBuf = hBuf.subarray(4 + len);
        if (body[0] === 1) holderCdp.push(JSON.parse(body.subarray(1).toString("utf8")) as Record<string, unknown>);
        else envelopes.push(JSON.parse(body.subarray(1).toString("utf8")) as Record<string, unknown>);
        wake?.();
      }
    });
    const until = async <T>(look: () => T | undefined): Promise<T> => {
      for (let i = 0; i < 200; i++) {
        const v = look();
        if (v !== undefined) return v;
        await Promise.race([new Promise<void>((r) => (wake = r)), Bun.sleep(20)]);
      }
      throw new Error("not seen");
    };
    const envelope = (pick: (m: Record<string, unknown>) => boolean) => until(() => envelopes.find(pick));
    const control = (m: unknown) => holder.write(pack(2, Buffer.from(JSON.stringify(m), "utf8")));
    const event = (sessionId: string, method: string, params: Record<string, unknown>) => chrome!.write(`${JSON.stringify({ method, params, sessionId })}\0`);
    const counts = async () => {
      envelopes.length = 0;
      control({ driverCounts: true });
      return ((await envelope((m) => "driver" in m)).driver as { counts: Record<string, number> }).counts;
    };
    try {
      holder.write("c\n");
      await envelope((m) => m.ready === true);
      await until(() => chrome);
      // Before the holder's word, every paused request goes to it, as from a bridge before this.
      event("E", "Fetch.requestPaused", { requestId: "r0", resourceType: "Script", request: { url: "https://a.test/x.js", headers: {} } });
      await until(() => holderCdp.find((m) => (m.params as { requestId?: string }).requestId === "r0"));
      control({ pages: { egress: "E", ua: { session: "U", expected: { "User-Agent": "Good/1" } } } });
      expect(await counts()).toEqual({ pageRequests: 0 });

      event("E", "Fetch.requestPaused", { requestId: "r1", resourceType: "Script", request: { url: "https://a.test/y.js", headers: {} } });
      event("E", "Fetch.requestPaused", { requestId: "r2", resourceType: "Document", request: { url: "https://a.test/", headers: {} } });
      event("E", "Fetch.requestPaused", { requestId: "r2", resourceType: "Document", responseStatusCode: 200, request: { url: "https://a.test/", headers: {} } });
      event("E", "Fetch.requestPaused", { requestId: "r3", resourceType: "Document", responseErrorReason: "TunnelConnectionFailed", request: { url: "https://b.test/", headers: {} } });
      event("E", "Fetch.authRequired", { requestId: "r4", authChallenge: { source: "Proxy", origin: "http://127.0.0.1:9334" }, request: { url: "https://a.test/", headers: {} } });
      event("U", "Fetch.requestPaused", { requestId: "u1", resourceType: "Document", request: { url: "https://a.test/", headers: { "User-Agent": "HeadlessChrome/1", Accept: "*/*" } } });
      event("U", "Fetch.requestPaused", { requestId: "u2", resourceType: "Document", request: { url: "https://a.test/", headers: { "User-Agent": "Good/1" } } });
      // Another session's (a fill's own page interception): the holder's.
      event("P", "Fetch.requestPaused", { requestId: "p1", resourceType: "Document", request: { url: "https://a.test/", headers: {} } });

      const continued = await until(() => {
        const c = chromeReceived.filter((m) => m.method === "Fetch.continueRequest");
        return c.length === 5 ? c : undefined;
      });
      expect(continued.map((m) => [m.sessionId, m.params])).toEqual([
        ["E", { requestId: "r1" }],
        ["E", { requestId: "r2", interceptResponse: true }],
        ["E", { requestId: "r2" }],
        ["U", { requestId: "u1", headers: [{ name: "User-Agent", value: "Good/1" }, { name: "Accept", value: "*/*" }] }],
        ["U", { requestId: "u2" }],
      ]);
      await until(() => holderCdp.find((m) => (m.params as { requestId?: string } | undefined)?.requestId === "p1"));
      // What needs the holder went to it; nothing it went on with, nor Chrome's answers to the bridge.
      const seen = holderCdp.map((m) => [m.method, m.sessionId, (m.params as { requestId?: string } | undefined)?.requestId]);
      expect(seen).toEqual([
        ["Fetch.requestPaused", "E", "r0"],
        ["Fetch.requestPaused", "E", "r3"],
        ["Fetch.authRequired", "E", "r4"],
        ["Fetch.requestPaused", "P", "p1"],
      ]);
      expect(await counts()).toEqual({ pageRequests: 5 });
    } finally {
      holder.destroy();
      srv.stop();
      await srv.closed;
      chromeServer.close();
    }
  });
});

import { describe, expect, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { RTCPeerConnection } from "werift";
import { serveBrowserRtc } from "../../src/node/browser/box_rtc.ts";
import { startAndDialBrowserRtc } from "../../src/node/browser/box_rtc_link.ts";
import { Duplex } from "node:stream";

/** Minimal valid 1x1 JPEG (base64). */
const JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

describe("box-browser-rtc", () => {
  test("proxies CDP, streams screencast frames directly over WebRTC, suppresses relay when relay=false, and forwards input", async () => {
    const chromeReceived: string[] = [];
    let chromeSocket: Socket | undefined;
    const chromeServer = createServer((s) => {
      chromeSocket = s;
      let buf: Buffer = Buffer.alloc(0);
      s.on("data", (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          const nul = buf.indexOf(0);
          if (nul === -1) break;
          const msg = buf.subarray(0, nul).toString("utf8");
          buf = buf.subarray(nul + 1);
          if (msg) {
            chromeReceived.push(msg);
            const parsed = JSON.parse(msg) as { id?: number; method?: string };
            if (parsed.method === "Browser.getVersion") {
              s.write(`${JSON.stringify({ id: parsed.id, result: { product: "FakeChrome" } })}\0`);
            }
          }
        }
      });
    });
    await new Promise<void>((r) => chromeServer.listen(0, "127.0.0.1", r));
    const chromePort = (chromeServer.address() as { port: number }).port;

    const cookie = "test-cookie-1234";
    const srv = await serveBrowserRtc({
      chromePort,
      port: 0,
      cookie,
      sessionId: "Btest1",
      peer: () => new RTCPeerConnection({ iceServers: [] }),
    });

    const holder = connect({ host: "127.0.0.1", port: srv.port });
    const holderCdp: string[] = [];
    const holderEnvelopes: Record<string, unknown>[] = [];
    const ready = Promise.withResolvers<void>();
    const answerP = Promise.withResolvers<string>();
    const inputP = Promise.withResolvers<Record<string, unknown>>();

    let hBuf: Buffer = Buffer.alloc(0);
    holder.on("data", (chunk: Buffer) => {
      hBuf = hBuf.length ? Buffer.concat([hBuf, chunk]) : chunk;
      while (hBuf.length >= 4) {
        const len = hBuf.readUInt32BE(0);
        if (hBuf.length < 4 + len) break;
        const body = hBuf.subarray(4, 4 + len);
        hBuf = hBuf.subarray(4 + len);
        const type = body[0]!;
        const payload = body.subarray(1);
        if (type === 1) holderCdp.push(payload.toString("utf8"));
        else if (type === 2) {
          const msg = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
          holderEnvelopes.push(msg);
          if (msg.ready) ready.resolve();
          const rtc = msg.rtc as { answer?: string } | undefined;
          if (rtc?.answer) answerP.resolve(rtc.answer);
          if (msg.input) inputP.resolve(msg.input as Record<string, unknown>);
        }
      }
    });

    holder.write(`${cookie}\n`);
    await ready.promise;

    // 1. CDP proxy works
    holder.write(pack(1, Buffer.from(JSON.stringify({ id: 1, method: "Browser.getVersion" }), "utf8")));
    await Bun.sleep(50);
    expect(holderCdp.some((m) => m.includes("FakeChrome"))).toBe(true);

    // 2. WebRTC handshake
    const clientPc = new RTCPeerConnection({ iceServers: [] });
    const framesCh = clientPc.createDataChannel("frames", { ordered: true });
    const inputCh = clientPc.createDataChannel("input", { ordered: true });
    const channelsOpen = Promise.all([
      new Promise<void>((r) => {
        framesCh.onopen = () => r();
      }),
      new Promise<void>((r) => {
        inputCh.onopen = () => r();
      }),
    ]);

    const rtcFrames: string[] = [];
    const firstFrame = Promise.withResolvers<void>();
    framesCh.onmessage = (e) => {
      if (typeof e.data === "string") {
        rtcFrames.push(e.data);
        if (e.data.includes('"t":"frame"')) firstFrame.resolve();
      }
    };

    const offer = await clientPc.createOffer();
    await clientPc.setLocalDescription(offer);
    await new Promise<void>((r) => {
      if (clientPc.iceGatheringState === "complete") return r();
      clientPc.onicegatheringstatechange = () => {
        if (clientPc.iceGatheringState === "complete") r();
      };
      setTimeout(r, 500);
    });

    holder.write(
      pack(
        2,
        Buffer.from(
          JSON.stringify({
            watch: { sessionId: "Btest1", on: true, relay: false },
            control: "human",
            rtc: { peer: "p1", offer: clientPc.localDescription!.sdp, input: true },
          }),
          "utf8",
        ),
      ),
    );

    const answerSdp = await answerP.promise;
    await clientPc.setRemoteDescription({ type: "answer", sdp: answerSdp });
    await channelsOpen;

    // 3. Chrome emits Target.targetInfoChanged + Page.screencastFrame -> delivered directly over WebRTC with url, acked to Chrome, NOT relayed to holder
    chromeSocket!.write(
      `${JSON.stringify({
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "t1", type: "page", url: "https://example.com/page" } },
      })}\0`,
    );
    await Bun.sleep(20);
    const beforeHolderCdp = holderCdp.length;
    chromeSocket!.write(
      `${JSON.stringify({
        method: "Page.screencastFrame",
        sessionId: "page-1",
        params: { data: JPEG_1X1.toString("base64"), sessionId: 42, metadata: { deviceWidth: 1, deviceHeight: 1 } },
      })}\0`,
    );

    await firstFrame.promise;
    expect(rtcFrames.some((f) => f.includes('"t":"frame"') && f.includes('"url":"https://example.com/page"'))).toBe(true);
    await Bun.sleep(50);
    expect(holderCdp.length).toBe(beforeHolderCdp);
    expect(chromeReceived.some((m) => m.includes("Page.screencastFrameAck") && m.includes("42"))).toBe(true);

    // 3b. When sealed: true (after a credential fill), query & fragment are stripped from WebRTC frame url
    holder.write(pack(2, Buffer.from(JSON.stringify({ sealed: true }), "utf8")));
    chromeSocket!.write(
      `${JSON.stringify({
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "t1", type: "page", url: "https://bank.example/login?secret=123#tok" } },
      })}\0`,
    );
    await Bun.sleep(20);
    const beforeSealedCount = rtcFrames.length;
    chromeSocket!.write(
      `${JSON.stringify({
        method: "Page.screencastFrame",
        sessionId: "page-1",
        params: { data: JPEG_1X1.toString("base64"), sessionId: 420, metadata: { deviceWidth: 1, deviceHeight: 1 } },
      })}\0`,
    );
    await Bun.sleep(50);
    expect(rtcFrames.slice(beforeSealedCount).some((f) => f.includes('"url":"https://bank.example/login"') && !f.includes("secret=123"))).toBe(true);

    // 4. Input on WebRTC data channel -> forwarded to holder
    inputCh.send(JSON.stringify({ t: "input", input: { kind: "key", action: "down", key: "a" } }));
    const gotInput = await inputP.promise;
    expect(gotInput).toEqual({ kind: "key", action: "down", key: "a" });

    // 5. Local in-box recording via recordPort: writes Matroska directly to local port with 0 bytes relayed to holder
    let localVideoBytes = 0;
    const videoGot = Promise.withResolvers<void>();
    const videoServer = createServer((vs) => {
      vs.on("data", (chunk: Buffer) => {
        localVideoBytes += chunk.length;
        if (localVideoBytes > 0) videoGot.resolve();
      });
    });
    await new Promise<void>((r) => videoServer.listen(0, "127.0.0.1", r));
    const videoPort = (videoServer.address() as { port: number }).port;

    holder.write(pack(2, Buffer.from(JSON.stringify({ recordPort: videoPort, recordOffsetMs: 5000 }), "utf8")));
    await Bun.sleep(50);
    const beforeLocalRecHolderCdp = holderCdp.length;
    chromeSocket!.write(
      `${JSON.stringify({
        method: "Page.screencastFrame",
        sessionId: "page-1",
        params: { data: JPEG_1X1.toString("base64"), sessionId: 43, metadata: { deviceWidth: 1, deviceHeight: 1 } },
      })}\0`,
    );
    await videoGot.promise;
    expect(localVideoBytes).toBeGreaterThan(0);
    await Bun.sleep(50);
    expect(holderCdp.length).toBe(beforeLocalRecHolderCdp);

    holder.write(pack(2, Buffer.from(JSON.stringify({ recordPort: null }), "utf8")));
    videoServer.close();

    // 6. When recordPort is active and nobody is watching (watch: null), screencast frames are NOT relayed to holder
    let unwatchedVideoBytes = 0;
    const unwatchedGot = Promise.withResolvers<void>();
    const unwatchedServer = createServer((vs) => {
      vs.on("data", (chunk: Buffer) => {
        unwatchedVideoBytes += chunk.length;
        if (unwatchedVideoBytes > 0) unwatchedGot.resolve();
      });
    });
    await new Promise<void>((r) => unwatchedServer.listen(0, "127.0.0.1", r));
    const unwatchedPort = (unwatchedServer.address() as { port: number }).port;
    holder.write(pack(2, Buffer.from(JSON.stringify({ watch: null, recordPort: unwatchedPort, recordOffsetMs: 0 }), "utf8")));
    await Bun.sleep(50);
    const beforeUnwatchedCdp = holderCdp.length;
    chromeSocket!.write(
      `${JSON.stringify({
        method: "Page.screencastFrame",
        sessionId: "page-1",
        params: { data: JPEG_1X1.toString("base64"), sessionId: 44, metadata: { deviceWidth: 1, deviceHeight: 1 } },
      })}\0`,
    );
    await unwatchedGot.promise;
    await Bun.sleep(50);
    expect(holderCdp.length).toBe(beforeUnwatchedCdp);
    // When a fallback watcher connects (watch on with relay: true), the cached frame is flushed to the holder
    holder.write(pack(2, Buffer.from(JSON.stringify({ watch: { sessionId: "Btest1", on: true, relay: true } }), "utf8")));
    await Bun.sleep(50);
    expect(holderCdp.slice(beforeUnwatchedCdp).some((m) => m.includes("Page.screencastFrame"))).toBe(true);
    holder.write(pack(2, Buffer.from(JSON.stringify({ recordPort: null }), "utf8")));
    unwatchedServer.close();

    // 7. rtcCloseAll closes open in-box peers (e.g. when the hub link drops)
    const peerClosed = Promise.withResolvers<void>();
    framesCh.onclose = () => peerClosed.resolve();
    holder.write(pack(2, Buffer.from(JSON.stringify({ rtcCloseAll: true }), "utf8")));
    await peerClosed.promise;

    await clientPc.close();
    holder.destroy();
    srv.stop();
    await srv.closed;
    chromeServer.close();
  });

  test("serves the agent's CDP next to Chrome on the holder's word, answers it there, and stops at a seal", async () => {
    const chromeReceived: { id?: number; method?: string }[] = [];
    const chromeServer = createServer((s) => {
      let buf: Buffer = Buffer.alloc(0);
      s.on("data", (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (let nul = buf.indexOf(0); nul !== -1; nul = buf.indexOf(0)) {
          const msg = buf.subarray(0, nul).toString("utf8");
          buf = buf.subarray(nul + 1);
          if (!msg) continue;
          const parsed = JSON.parse(msg) as { id?: number; method?: string };
          chromeReceived.push(parsed);
          if (parsed.id !== undefined) s.write(`${JSON.stringify({ id: parsed.id, result: { product: "FakeChrome" } })}\0`);
        }
      });
    });
    await new Promise<void>((r) => chromeServer.listen(0, "127.0.0.1", r));
    const srv = await serveBrowserRtc({
      chromePort: (chromeServer.address() as { port: number }).port,
      port: 0,
      cookie: "c",
      sessionId: "Btest2",
      peer: () => new RTCPeerConnection({ iceServers: [] }),
    });
    const holder = connect({ host: "127.0.0.1", port: srv.port });
    const holderCdp: string[] = [];
    const envelopes: Record<string, unknown>[] = [];
    let wake: (() => void) | undefined;
    let hBuf: Buffer = Buffer.alloc(0);
    holder.on("data", (chunk: Buffer) => {
      hBuf = hBuf.length ? Buffer.concat([hBuf, chunk]) : chunk;
      while (hBuf.length >= 4 && hBuf.length >= 4 + hBuf.readUInt32BE(0)) {
        const len = hBuf.readUInt32BE(0);
        const body = hBuf.subarray(4, 4 + len);
        hBuf = hBuf.subarray(4 + len);
        if (body[0] === 1) holderCdp.push(body.subarray(1).toString("utf8"));
        else envelopes.push(JSON.parse(body.subarray(1).toString("utf8")) as Record<string, unknown>);
        wake?.();
      }
    });
    const envelope = async (pick: (m: Record<string, unknown>) => boolean) => {
      for (let i = 0; i < 200; i++) {
        const m = envelopes.find(pick);
        if (m) return (envelopes.splice(envelopes.indexOf(m), 1), m);
        await Promise.race([new Promise<void>((r) => (wake = r)), Bun.sleep(20)]);
      }
      throw new Error("no such envelope");
    };
    try {
      holder.write("c\n");
      expect((await envelope((m) => m.ready === true)).can).toEqual(["driver", "pages"]);
      const control = (m: unknown) => holder.write(pack(2, Buffer.from(JSON.stringify(m), "utf8")));
      // Only the agent's own browser path.
      control({ driver: { path: "/json/version" } });
      expect((await envelope((m) => "driver" in m)).driver).toEqual({});
      const path = "/devtools/browser/t2.sig";
      control({ driver: { path, own: { sessions: [], targets: [] }, control: "agent" } });
      const port = ((await envelope((m) => "driver" in m)).driver as { port: number }).port;
      expect(port).toBeGreaterThan(0);
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const answer = new Promise<Record<string, unknown>>((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)) as Record<string, unknown>)));
      const closed = new Promise<void>((r) => (ws.onclose = () => r()));
      await new Promise<void>((r) => (ws.onopen = () => r()));
      ws.send(JSON.stringify({ id: 3, method: "Browser.getVersion" }));
      expect(await answer).toEqual({ id: 3, result: { product: "FakeChrome" } });
      // Chrome's answer to the driver went to it alone.
      expect(holderCdp.some((m) => m.includes("FakeChrome"))).toBe(false);
      expect(await envelope((m) => m.used === true)).toEqual({ used: true });
      control({ driverCounts: true });
      expect((await envelope((m) => "driver" in m)).driver).toEqual({ counts: { localCommands: 1, upstreamCommands: 0, localRefusals: 0, pageRequests: 0 } });
      // A fill: nothing more runs here, and no new driver starts; off, its socket closes.
      control({ sealed: true });
      control({ driverOff: true });
      await closed;
      control({ driver: { path } });
      expect((await envelope((m) => "driver" in m)).driver).toEqual({});
    } finally {
      holder.destroy();
      srv.stop();
      await srv.closed;
      chromeServer.close();
    }
  });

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

  test("asks a bridge for the driver only when it said it runs one, so a box with an older bridge falls back at once", async () => {
    /** A bridge that says it's ready (with `can`, or none as one before the driver), then answers only `driver` and
     * `driverCounts`, and records the holder's envelopes. */
    const bridge = (can: string[] | undefined) => {
      const said: Record<string, unknown>[] = [];
      const sock = new Duplex({
        read() {},
        write(data: Buffer, _enc, done) {
          const reply = (m: unknown) => this.push(pack(2, Buffer.from(JSON.stringify(m), "utf8")));
          if (data.at(-1) === 10) reply(can ? { ready: true, can } : { ready: true });
          else if (data[4] === 2) {
            const m = JSON.parse(data.subarray(5).toString("utf8")) as Record<string, unknown>;
            said.push(m);
            if (can && m.driver) reply({ driver: { port: 4321 } });
            if (can && m.driverCounts) reply({ driver: { counts: { localCommands: 2 } } });
          }
          done();
        },
      });
      const box = { run: async () => ({ exitCode: 0, outputTail: "box-browser-rtc:started" }), dial: async () => sock };
      return { box: box as unknown as Parameters<typeof startAndDialBrowserRtc>[0], said };
    };

    const old = bridge(undefined);
    const oldLink = await startAndDialBrowserRtc(old.box, 1234, "s", { rtc() {}, input() {} });
    const t0 = performance.now();
    expect(await oldLink.driver({ path: "/devtools/browser/x", gen: 1 } as never)).toBeUndefined();
    expect(await oldLink.driverCounts()).toBeUndefined();
    oldLink.pages({});
    expect(performance.now() - t0).toBeLessThan(100);
    expect(old.said).toEqual([]);
    oldLink.drop();

    const now = bridge(["driver", "pages"]);
    const link = await startAndDialBrowserRtc(now.box, 1234, "s", { rtc() {}, input() {} });
    expect(await link.driver({ path: "/devtools/browser/x", gen: 1 } as never)).toBe(4321);
    expect(await link.driverCounts()).toEqual({ localCommands: 2 });
    link.pages({});
    expect(now.said.map((m) => Object.keys(m)[0])).toEqual(["driver", "driverCounts", "pages"]);
    link.drop();
  });
});

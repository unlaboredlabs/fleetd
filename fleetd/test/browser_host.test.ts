// The browser broker with no node around it (src/node/browser/broker.ts): what it needs comes in as a BrokerHost (the
// hub's calls, a recording store, the proxy's key, the box), as fleetd cloud gives it. Its Chrome runs in a box: here
// a stand-in Chrome on a port of this machine, which the stand-in box's dial reaches, and which outlives a dropped
// connection as a box's does (src/node/place/box_chrome.ts). The driver reaches it only through the broker's proxy, as
// an agent's agent-browser does.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createHmac } from "node:crypto";
import { policy } from "../src/node/browser/agent_browser_policy.ts";
import { type BrokerHost, BrowserBroker, type BrowserSnapshot } from "../src/node/browser/broker.ts";
import type { BrowserRtcLink } from "../src/node/browser/box_rtc_link.ts";
import { Proxy } from "../src/node/browser/cdp_proxy.ts";
import { by } from "../src/node/browser/cdp.ts";
import { launch } from "../src/node/browser/chrome.ts";
import { GATE_USER } from "../src/node/browser/egress.ts";
import { chrome as realChrome, testTls } from "./browser_rig.ts";
import { tempHome } from "./helpers.ts";
import type { Meta, Recording, RecordingStore } from "../src/node/browser/recording.ts";
import { Session } from "../src/node/browser/session.ts";
import type { Scrub } from "../src/node/mask.ts";
import { reattachChrome, type ScreenBox, timing } from "../src/node/place/box_chrome.ts";

const THREAD = "t-cloud";
const SECRET = "hunter2-correct-horse";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** A Chrome on a port of this machine: one connection at a time, its pages and sessions kept across connections, as a
 * box's Chrome keeps them behind its FIFOs; and like them, what a connection left of a frame waits for the next. A
 * frame that isn't JSON (an empty one, or one cut short with another's start) is answered by no command. */
async function standInChrome() {
  let current: Socket | undefined;
  let nextSession = 1;
  const seen: { conn: number; id: number; method: string }[] = [];
  const unread: string[] = [];
  const typed: string[] = [];
  let conns = 0;
  let shown = true;
  let buffered = Buffer.alloc(0);
  const server: Server = createServer((socket) => {
    current?.destroy();
    current = socket;
    const conn = ++conns;
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (let at = buffered.indexOf(0); at >= 0; at = buffered.indexOf(0)) {
        const text = buffered.subarray(0, at).toString();
        buffered = buffered.subarray(at + 1);
        let m: { id: number; method: string; sessionId?: string; params?: { text?: string; targetId?: string; functionDeclaration?: string } };
        try {
          m = JSON.parse(text) as typeof m;
        } catch {
          unread.push(text);
          continue;
        }
        seen.push({ conn, id: m.id, method: m.method });
        if (m.method === "Input.insertText") typed.push(String(m.params?.text));
        const page = "https://shop.test/login";
        // A login page with one text field, `#pw`, for a secure input to type into.
        const field: Record<string, unknown> = {
          "Target.getTargetInfo": { targetInfo: m.sessionId || m.params?.targetId ? { targetId: "P1", type: "page", url: page } : { targetId: "B1", type: "browser" } },
          "Page.getFrameTree": { frameTree: { frame: { id: "F1", url: page } } },
          "Page.createIsolatedWorld": { executionContextId: 3 },
          "Runtime.evaluate": shown ? { result: { type: "object", objectId: "O1" } } : { result: { type: "object", subtype: "null", value: null } },
          // A sign-in form's fields are found as an array of them: here the one field.
          "Runtime.getProperties": { result: [{ name: "0", value: { objectId: "O1" } }] },
          // The field masked and focused, and its form submitted: true; the address its form sends to: its own page.
          "Runtime.callFunctionOn": ["data-fleetd-filled", "requestSubmit"].some((part) => String(m.params?.functionDeclaration).includes(part))
            ? { result: { type: "boolean", value: true } }
            : String(m.params?.functionDeclaration).includes("return sendsTo")
              ? { result: { type: "string", value: "" } }
              : { result: { type: "object", value: { field: true, url: page } } },
          "DOM.describeNode": { node: { backendNodeId: 42 } },
        };
        const result =
          m.method in field
            ? field[m.method]
            : m.method === "Target.getTargets"
            ? { targetInfos: [{ targetId: "P1", type: "page", url: "https://shop.test/login" }] }
            : m.method === "Target.createTarget"
              ? { targetId: "C1" }
              : m.method === "Target.attachToTarget"
              ? { sessionId: `S${nextSession++}` }
              : m.method === "Page.printToPDF"
                ? { data: Buffer.from(SECRET).toString("base64") }
                : m.method === "Browser.getVersion"
                  ? { product: "StandIn/1" }
                  : {};
        socket.write(`${JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })}\0`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => {
    current?.destroy();
    server.close();
  });
  return {
    port,
    seen,
    unread,
    /** Whether the page shows its field from now on. */
    fields: (on: boolean) => void (shown = on),
    /** What the broker typed into the page (Input.insertText). */
    typed,
    connections: () => conns,
    /** The connection drops, as when the box's link redials or the instance driving it goes. */
    drop: () => current?.destroy(),
    /** Chrome goes for good: no new connection is taken. */
    gone: () => {
      current?.destroy();
      server.close();
    },
  };
}

/** A box whose dial reaches this machine's loopback, and which runs nothing. */
function standInBox(): ScreenBox & { dials: number[] } {
  const dials: number[] = [];
  return {
    dials,
    run: async () => ({ exitCode: 0, outputTail: "", timedOut: false }),
    write: async () => {},
    dial: (_host, port) =>
      new Promise<Duplex>((resolve, reject) => {
        dials.push(port);
        const s = connect(port, "127.0.0.1");
        s.once("connect", () => resolve(s)).once("error", reject);
      }),
  };
}

/** A recording store that keeps everything in memory: each recording's lines, and how it ended. */
function memoryStore() {
  const recordings: { meta: Meta; lines: [string, string][]; ended?: { note?: string; scrubbed: string[] } }[] = [];
  const store: RecordingStore = {
    open: async (meta) => {
      const r: (typeof recordings)[number] = { meta, lines: [] };
      recordings.push(r);
      const rec: Recording = {
        key: meta.sessionId,
        note: "no video here",
        append: (file, line) => void r.lines.push([file, line]),
        filled: () => {},
        end: async (ended, scrub: Scrub) => {
          r.ended = { ...(ended.note ? { note: ended.note } : {}), scrubbed: r.lines.map(([, l]) => scrub.text(l)) };
          return { files: [{ file: "actions", bytes: r.lines.length }], note: ended.note ?? "no video here" };
        },
      };
      return rec;
    },
  };
  return { store, recordings };
}

const KEY = "5e".repeat(32);

/** A broker as a service with no node runs one: every session's Chrome in its box, everything else given. */
function cloudBroker(
  box: ScreenBox | undefined,
  chromePort: number,
  store: RecordingStore,
  proxyKey: string | undefined = KEY,
  answers: Record<string, Record<string, unknown>> = {},
) {
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  const policies: [string, string][] = [];
  const changed: string[] = [];
  const host: BrokerHost = {
    call: async (op, args) => {
      calls.push({ op, args });
      return answers[op] ?? {};
    },
    send: () => {},
    secrets: () => [],
    boxKey: () => ({ open: () => null }),
    recordings: store,
    policy: async (thread, text) => void policies.push([thread, text]),
    ...(proxyKey ? { proxyKey } : {}),
    boxed: (thread) => (thread === THREAD && box ? { box } : undefined),
    changed: (thread) => void changed.push(thread),
  };
  const broker = new BrowserBroker(host);
  broker.inBox = async (b) => {
    const launched = await reattachChrome(b, { dir: "/tmp/fleetd-browser-standin", port: chromePort }, 1);
    return { ...launched, close: async () => launched.cdp.shut() };
  };
  cleanups.push(() => broker.shutdown());
  return { broker, host, calls, policies, changed };
}

async function routedGate(holder: () => BrowserBroker) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void holder().serveEgress(THREAD, socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = () => sockets.forEach((socket) => socket.destroy());
  cleanups.push(() => {
    drop();
    server.close();
  });
  return { port: (server.address() as { port: number }).port, drop };
}

test.skipIf(!realChrome)("a routed tab reconnects its WebSocket and fetches without reloading after its broker changes", async () => {
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: testTls(),
    fetch(request, server) {
      if (server.upgrade(request)) return;
      return new Response("online", { headers: { "content-type": "text/html" } });
    },
    websocket: {
      message() {},
      open(socket) {
        socket.send("ready");
      },
    },
  });
  const home = tempHome();
  cleanups.push(home.done, () => site.stop(true));
  const box = standInBox();
  const { store, recordings } = memoryStore();
  const first = cloudBroker(box, 0, store);
  const next = cloudBroker(box, 0, store);
  let holder = first.broker;
  const gate = await routedGate(() => holder);
  first.broker.egressPort = next.broker.egressPort = gate.port;
  first.host.egress = next.host.egress = async () => ({ kind: "via", open: async () => connect(site.port!, "127.0.0.1") });
  first.broker.inBox = async (_box, _profile, extra) => {
    const browser = await launch(realChrome!, home.dir, false, undefined, [...extra!, "--ignore-certificate-errors"]);
    cleanups.push(() => browser.close());
    return { cdp: browser.cdp, handle: { dir: home.dir, port: 1 } };
  };
  await holder.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never });
  const { session, egress } = holder.sessions.get(THREAD)!;
  const cdp = session.cdp;
  const page = await cdp.attach((await cdp.call(undefined, "Target.createTarget", { url: "about:blank" })).targetId as string);
  await cdp.call(page, "Page.enable");
  const loaded = Promise.withResolvers<void>();
  const off = cdp.events((event) => {
    if (event.sessionId === page && event.method === "Page.loadEventFired") loaded.resolve();
  });
  await cdp.call(page, "Page.navigate", { url: "https://site.test/" });
  await by(loaded.promise, Date.now() + 5000, "page load");
  off();
  const check = async () => {
    const evaluate = async (expression: string) => {
      const reply = await by(cdp.call(page, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), Date.now() + 5000, "reconnect");
      return (reply.result as { value: string }).value;
    };
    expect(await evaluate(`new Promise(resolve => {
      window.socket = new WebSocket('wss://site.test/socket');
      socket.onmessage = event => resolve(event.data);
      socket.onerror = () => resolve('socket failed');
    })`)).toBe("ready");
    expect(await evaluate(`fetch('/version').then(response => response.text())`)).toBe("online");
  };
  await check();
  const snapshot = holder.snapshot(THREAD)!;
  expect(JSON.stringify(snapshot).includes(egress!.token)).toBe(false);
  const keepPipe = spyOn(cdp, "shut").mockImplementation(() => {});
  holder.letGo();
  keepPipe.mockRestore();
  gate.drop();
  holder = next.broker;
  holder.reattach = async () => ({ cdp });
  expect(await holder.adopt(THREAD, snapshot)).toMatchObject({ adopted: true });
  await check();
  await holder.end(THREAD);
  expect(JSON.stringify(recordings).includes(egress!.token)).toBe(false);
}, 20_000);

test.each(["old snapshot", "changed key"])("a routed browser that cannot keep its gate credentials ends visibly: %s", async (reason) => {
  const chrome = await standInChrome();
  const box = standInBox();
  const { store, recordings } = memoryStore();
  const first = cloudBroker(box, chrome.port, store);
  const next = cloudBroker(box, chrome.port, store, reason === "changed key" ? "ce".repeat(32) : KEY);
  first.host.egress = next.host.egress = async () => ({ kind: "via", open: async () => { throw new Error("not reached"); } });
  await first.broker.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never });
  const snapshot = first.broker.snapshot(THREAD)!;
  if (reason === "old snapshot") snapshot.egress = { session: snapshot.egress!.session };
  first.broker.letGo();
  expect(await next.broker.adopt(THREAD, snapshot)).toMatchObject({ adopted: false, note: expect.stringContaining("reopen") });
  expect(recordings.at(-1)?.ended?.note).toContain("reopen");
  expect(next.broker.noSession(THREAD).message).toContain("reopen");
  expect(next.broker.live(THREAD)).toBeUndefined();
});

test("a slow policy clear cannot overwrite a replacement browser's policy", async () => {
  const chrome = await standInChrome();
  const { host, broker, policies } = cloudBroker(standInBox(), chrome.port, memoryStore().store);
  const write = host.policy;
  const clear = Promise.withResolvers<void>();
  host.policy = async (thread, text) => {
    if (!text) await clear.promise;
    await write(thread, text);
  };
  await broker.open(THREAD, "first");
  const ending = broker.end(THREAD);
  const replacement = broker.open(THREAD, "replacement");
  clear.resolve();
  await Promise.all([ending, replacement]);
  expect(policies.map(([, text]) => text)).toEqual([policy(false), "", policy(false)]);
});

test("the gate rejects an ended browser's credentials, including when a new browser uses the same thread", async () => {
  const chrome = await standInChrome();
  const { host, broker } = cloudBroker(standInBox(), chrome.port, memoryStore().store);
  host.egress = async () => ({ kind: "via", open: async () => { throw new Error("not reached"); } });
  const gate = await routedGate(() => broker);
  const start = () => broker.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never });
  await start();
  const token = broker.sessions.get(THREAD)!.egress!.token;
  const ask = async (socket: Socket) => {
    const reply = new Promise<string>((resolve) => socket.once("data", (bytes) => resolve(bytes.toString())));
    socket.write(`CONNECT site.test:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`${GATE_USER}:${token}`).toString("base64")}\r\n\r\n`);
    return await reply;
  };
  const waiting = connect(gate.port, "127.0.0.1");
  await new Promise<void>((resolve) => waiting.once("connect", resolve));
  await broker.end(THREAD);
  expect(await ask(waiting)).toStartWith("HTTP/1.1 403");
  await start();
  expect(await ask(connect(gate.port, "127.0.0.1"))).toStartWith("HTTP/1.1 407");
});

/** The agent's agent-browser: a CDP websocket to the broker's proxy, each command's answer by its id. */
async function driver(url: string) {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("the proxy refused the driver"));
  });
  const answers = new Map<number, (m: Record<string, unknown>) => void>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number };
    if (typeof m.id === "number") answers.get(m.id)?.(m as Record<string, unknown>);
  };
  let next = 1;
  cleanups.push(() => ws.close());
  return {
    send: (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = next++;
        answers.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      }),
  };
}

const errorOf = (m: Record<string, unknown>) => (m.error as { message?: string } | undefined)?.message;

test("the proxy signs with a key nobody can guess: a host's own, else a random one, and never an empty or short one", async () => {
  expect(() => Proxy.serve("", { live: () => undefined })).toThrow("64 hex characters");
  expect(() => Proxy.serve("ab", { live: () => undefined })).toThrow("64 hex characters");
  const chrome = await standInChrome();
  const { store } = memoryStore();
  const { broker } = cloudBroker(standInBox(), chrome.port, store);
  expect(broker.proxy.url(THREAD)).toEndWith(`${THREAD}.${createHmac("sha256", KEY).update(THREAD).digest("hex")}`);
  const keyless = cloudBroker(standInBox(), chrome.port, store, undefined).broker;
  await keyless.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never });
  // The token an agent could compute without the key is refused; the broker's own is let through.
  const forged = `ws://127.0.0.1:${keyless.proxy.port}/devtools/browser/${THREAD}.${createHmac("sha256", "").update(THREAD).digest("hex")}`;
  const refused = await fetch(forged.replace("ws://", "http://"), { headers: { upgrade: "websocket" } });
  expect(refused.status).toBe(403);
  expect(keyless.proxy.url(THREAD)).not.toBe(forged);
  await driver(keyless.proxy.url(THREAD));
});

test("a connection that dropped mid-frame doesn't swallow the next one's first command: the box's Chrome is reached again", async () => {
  const was = timing.upMs;
  timing.upMs = 500;
  cleanups.push(() => void (timing.upMs = was));
  const chrome = await standInChrome();
  const box = standInBox();
  // The last connection's command, cut short by the drop: its start waits in the pipe.
  const cut = await box.dial("127.0.0.1", chrome.port);
  await new Promise<void>((resolve) => cut.end('{"id":7,"method":"Input.dispatchMou', () => resolve()));
  await new Promise((resolve) => cut.once("close", resolve));
  expect(chrome.connections()).toBe(1);
  const again = await reattachChrome(box, { dir: "/tmp/fleetd-browser-standin", port: chrome.port }, 200_000_001);
  cleanups.push(() => again.cdp.shut());
  expect(chrome.unread).toEqual(['{"id":7,"method":"Input.dispatchMou']);
  expect(chrome.seen.map((s) => s.method)).toEqual(["Browser.getVersion"]);
});

test.each(["a clean browser", "a normal browser"])("%s stays one with its next holder: only a clean one never asks for the bot's sign-ins nor saves any", async (which) => {
  const clean = which === "a clean browser";
  const chrome = await standInChrome();
  const box = standInBox();
  const { store } = memoryStore();
  const answers = { browser_signins_get: { sealTo: Buffer.alloc(32, 9).toString("base64"), epoch: 0 } };
  const first = cloudBroker(box, chrome.port, store, KEY, answers);
  const started = await first.broker.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start", purpose: "a second person", clean } as never });
  expect(started.clean).toBe(clean ? true : undefined);
  // The computer driving it goes: the snapshot, sealed as JSON meanwhile, is all the next has of it.
  const snapshot = JSON.parse(JSON.stringify(first.broker.snapshot(THREAD))) as BrowserSnapshot;
  // A holder from before clean browsers takes a 1 alone: it refuses a clean one rather than save it as the bot's.
  expect(snapshot.v).toBe(clean ? 2 : 1);
  first.broker.letGo();
  const second = cloudBroker(box, chrome.port, store, KEY, answers);
  expect(await second.broker.adopt(THREAD, snapshot)).toMatchObject({ adopted: true });
  // It is handed on once more, still what it was.
  expect(second.broker.snapshot(THREAD)!.v).toBe(snapshot.v);
  await second.broker.housekeep(Date.now() + 6 * 60_000);
  const ended = await second.broker.call(THREAD, { id: "2", cwd: "/", call: { op: "session_end" } as never });
  const asked = [first, second].map((h) => h.calls.filter((c) => c.op.startsWith("browser_signins_")).length > 0);
  expect(asked).toEqual([!clean, !clean]);
  if (clean) expect(ended.signins).toBe("Its sign-ins were not saved: it started without them: you asked for a clean browser.");
});

test("a hosted browser starts a new video even after setup takes time, and only the next holder continues it", async () => {
  const clock = spyOn(Session.prototype, "offsetMs").mockReturnValue(103);
  cleanups.push(() => void clock.mockRestore());
  const chrome = await standInChrome();
  const box = standInBox();
  const { store } = memoryStore();
  const recordings: RecordingStore = { open: async (meta) => ({ ...(await store.open(meta)), boxVideoPort: 23000 }) };
  const recordPort = mock(() => {});
  const url = mock(() => {});
  const rtcLink = { recordPort, url, controlTo: () => {} } as unknown as BrowserRtcLink;
  const first = cloudBroker(box, chrome.port, recordings).broker;
  const launch = first.inBox;
  first.inBox = async (...args) => ({ ...(await launch(...args)), rtcLink });
  await first.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never });
  expect(recordPort).toHaveBeenCalledWith(23000, false, 103);
  expect(url).toHaveBeenCalledWith("https://shop.test/login", "P1", expect.stringMatching(/^S[0-9]+$/));
  const snapshot = first.snapshot(THREAD)!;
  first.letGo();

  const second = cloudBroker(box, chrome.port, recordings).broker;
  second.reattach = async (...args) => ({ ...(await reattachChrome(...args)), rtcLink });
  expect(await second.adopt(THREAD, snapshot)).toMatchObject({ adopted: true });
  expect(recordPort).toHaveBeenCalledWith(23000, true, 103);
  expect(url).toHaveBeenCalledTimes(2);
});

test("a sign-in form asked before a takeover still fills as a form: the code alone is typed, never the form's box", async () => {
  const CODE = "730214";
  const chrome = await standInChrome();
  const box = standInBox();
  const asked = { sign_in_open: { requestId: "R1", state: "open" } };
  const first = cloudBroker(box, chrome.port, memoryStore().store, KEY, asked);
  const started = (await first.broker.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never })) as unknown as { sessionId: string };
  await first.broker.call(THREAD, { id: "2", cwd: "/", call: { op: "request_sign_in", site: { domain: "shop.test", name: "Shop" }, otp: "#pw", why: "the release" } as never });
  // The agent ended its turn, and its browser went to the next holder (the node updated) before the person's code came.
  const waiting = JSON.parse(JSON.stringify(first.broker.snapshot(THREAD))) as BrowserSnapshot;
  expect(waiting.waiting).toEqual([{ requestId: "R1", domain: "shop.test", target: "#pw", label: "the sign-in for shop.test", signIn: { otp: "#pw" } }]);
  first.broker.letGo();

  const second = cloudBroker(box, chrome.port, memoryStore().store, KEY, asked);
  expect(await second.broker.adopt(THREAD, waiting)).toMatchObject({ adopted: true });
  const frame = { id: "d1", sink: `fill:devbox:${started.sessionId}`, sealed: Buffer.from("sealed").toString("base64"), requestId: "R1" } as never;
  // The form's box as the workspace seals it: its fields by name.
  const key = { open: () => new TextEncoder().encode(JSON.stringify({ otp: CODE })) };
  const filled = await second.broker.deliver(frame, key, "devbox");
  expect(filled).toMatchObject({ id: "d1", fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
  expect(filled).not.toHaveProperty("held");
  expect(chrome.typed).toEqual([CODE]);
  expect(second.broker.snapshot(THREAD)!.waiting).toEqual([]);
});

test("a code held for its agent goes with the browser to the next holder, which fills it at the agent's next ask", async () => {
  const CODE = "730214";
  const chrome = await standInChrome();
  const box = standInBox();
  const asked = { sign_in_open: { requestId: "R1", state: "open" } };
  const first = cloudBroker(box, chrome.port, memoryStore().store, KEY, asked);
  const started = (await first.broker.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never })) as unknown as { sessionId: string };
  const ask = { op: "request_sign_in", site: { domain: "shop.test", name: "Shop" }, otp: "#pw", why: "the release" } as never;
  await first.broker.call(THREAD, { id: "2", cwd: "/", call: ask });
  // The page shows no field as the code comes: nothing is typed, and the node holds it.
  chrome.fields(false);
  const frame = { id: "d1", sink: `fill:devbox:${started.sessionId}`, sealed: Buffer.from("sealed").toString("base64"), requestId: "R1", hold: true } as never;
  const key = { open: () => new TextEncoder().encode(JSON.stringify({ otp: CODE })) };
  const kept = await first.broker.deliver(frame, key, "devbox");
  expect(kept).toMatchObject({ id: "d1", fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/), held: "the page shows no field for the one-time code" });
  expect(chrome.typed).toEqual([]);
  const snapshot = JSON.parse(JSON.stringify(first.broker.snapshot(THREAD))) as BrowserSnapshot;
  first.broker.letGo();

  const second = cloudBroker(box, chrome.port, memoryStore().store, KEY, asked);
  expect(await second.broker.adopt(THREAD, snapshot)).toMatchObject({ adopted: true });
  chrome.fields(true);
  const again = (await second.broker.call(THREAD, { id: "3", cwd: "/", call: ask })) as unknown as { requestId?: string; message: string };
  expect(again.requestId).toBeUndefined();
  expect(again.message).toStartWith("Filled the one-time code from the person (they gave it for R1");
  expect(again.message).not.toContain(CODE);
  expect(chrome.typed).toEqual([CODE]);
  // Asked the workspace once, for the form: the held code opened no second card.
  expect([...first.calls, ...second.calls].filter((c) => c.op === "sign_in_open").length).toBe(1);
  expect(second.broker.snapshot(THREAD)!.waiting).toEqual([]);
  // The node waits a few seconds for the field to show before it holds the code.
}, 20_000);

test("a secure input a person was asked for survives a takeover: the new holder types it in once, and nobody sees it", async () => {
  const chrome = await standInChrome();
  const box = standInBox();
  const asked = { secure_input_open: { requestId: "R1", state: "open" } };
  const a = memoryStore();
  const first = cloudBroker(box, chrome.port, a.store, KEY, asked);
  // A bot's lead asks for a secure input (only a lead may).
  first.broker.lead(THREAD, "assistant", "bot-1");
  const started = (await first.broker.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never })) as unknown as { sessionId: string };
  await first.broker.call(THREAD, { id: "2", cwd: "/", call: { op: "request_secure_input", site: { domain: "shop.test" }, target: "#pw", label: "the password" } as never });
  const waiting = JSON.parse(JSON.stringify(first.broker.snapshot(THREAD))) as BrowserSnapshot;
  // The request alone, where it types: no value is in a snapshot taken while it waits.
  expect(waiting.waiting).toEqual([{ requestId: "R1", domain: "shop.test", target: "#pw", label: "the password" }]);
  first.broker.letGo();

  const b = memoryStore();
  const second = cloudBroker(box, chrome.port, b.store, KEY, asked);
  second.broker.lead(THREAD, "assistant", "bot-1");
  expect(await second.broker.adopt(THREAD, waiting)).toMatchObject({ adopted: true });
  const frame = { id: "d1", sink: `fill:devbox:${started.sessionId}`, sealed: Buffer.from("sealed").toString("base64"), requestId: "R1" } as never;
  const key = { open: () => new TextEncoder().encode(SECRET) };
  expect(await second.broker.deliver(frame, key, "devbox")).toMatchObject({ id: "d1", fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
  expect(chrome.typed).toEqual([SECRET]);
  // Once: a second delivery finds nothing waiting.
  expect((await second.broker.deliver(frame, key, "devbox")).error).toContain("nothing waits for R1");
  expect(chrome.typed).toEqual([SECRET]);
  // The session is sealed now, and the value is kept only to scrub it with.
  const session = second.broker.live(THREAD)!;
  expect(session.sealed()).toBe(true);
  const after = second.broker.snapshot(THREAD)!;
  expect(after.waiting).toEqual([]);
  const where = (o: unknown, path: string[] = []): string[] =>
    typeof o === "string"
      ? o.includes(SECRET)
        ? [path.join(".")]
        : []
      : o && typeof o === "object"
        ? Object.entries(o).flatMap(([k, v]) => where(v, [...path, k]))
        : [];
  expect(where(after).map((p) => p.replace(/\.\d+(\.\d+)?$/, ""))).toEqual(["session.secrets", "filled"]);
  // The agent never hears it, and the recording keeps none of it.
  const agent = await driver(second.broker.proxy.url(THREAD));
  expect(errorOf(await agent.send("Page.printToPDF"))).toContain("is off in this browser session");
  await second.broker.call(THREAD, { id: "3", cwd: "/", call: { op: "session_end" } as never });
  expect(b.recordings[0]!.ended!.scrubbed.join("\n")).not.toContain(SECRET);
  expect(JSON.stringify(b.recordings[0]!.lines)).not.toContain(SECRET);
});


// The browser broker with no node around it (src/node/browser/broker.ts): what it needs comes in as a BrokerHost (the
// hub's calls, a recording store, the proxy's key, the box), as fleetd cloud gives it. Its Chrome runs in a box: here
// a stand-in Chrome on a port of this machine, which the stand-in box's dial reaches, and which outlives a dropped
// connection as a box's does (src/node/place/box_chrome.ts). The driver reaches it only through the broker's proxy, as
// an agent's agent-browser does.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createHmac } from "node:crypto";
import { type BrokerHost, BrowserBroker, type BrowserSnapshot } from "../src/node/browser/broker.ts";
import type { BrowserRtcLink } from "../src/node/browser/box_rtc_link.ts";
import { Proxy } from "../src/node/browser/cdp_proxy.ts";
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
        let m: { id: number; method: string; sessionId?: string; params?: { text?: string } };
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
          "Target.getTargetInfo": { targetInfo: { targetId: "P1", type: "page", url: page } },
          "Page.getFrameTree": { frameTree: { frame: { id: "F1", url: page } } },
          "Page.createIsolatedWorld": { executionContextId: 3 },
          "Runtime.evaluate": { result: { type: "object", objectId: "O1" } },
          "Runtime.callFunctionOn": { result: { type: "object", value: { field: true, url: page } } },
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
  return { broker, calls, policies, changed };
}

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

test("a hosted browser starts a new video even after setup takes time, and only the next holder continues it", async () => {
  const clock = spyOn(Session.prototype, "offsetMs").mockReturnValue(103);
  cleanups.push(() => void clock.mockRestore());
  const chrome = await standInChrome();
  const box = standInBox();
  const { store } = memoryStore();
  const recordings: RecordingStore = { open: async (meta) => ({ ...(await store.open(meta)), boxVideoPort: 23000 }) };
  const recordPort = mock(() => {});
  const rtcLink = { recordPort, controlTo: () => {} } as unknown as BrowserRtcLink;
  const first = cloudBroker(box, chrome.port, recordings).broker;
  const launch = first.inBox;
  first.inBox = async (...args) => ({ ...(await launch(...args)), rtcLink });
  await first.call(THREAD, { id: "1", cwd: "/", call: { op: "session_start" } as never });
  expect(recordPort).toHaveBeenCalledWith(23000, false, 103);
  const snapshot = first.snapshot(THREAD)!;
  first.letGo();

  const second = cloudBroker(box, chrome.port, recordings).broker;
  second.reattach = async (...args) => ({ ...(await reattachChrome(...args)), rtcLink });
  expect(await second.adopt(THREAD, snapshot)).toMatchObject({ adopted: true });
  expect(recordPort).toHaveBeenCalledWith(23000, true, 103);
});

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


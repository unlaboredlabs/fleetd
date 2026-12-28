// Per-connection permessage-deflate negotiation: only an engine known to read Bun's compressed frames gets them.
// Apple's network stack (Safari, and every browser on an iPhone or iPad) drops the socket at the first uncompressed
// text frame after a compressed one, and OkHttp 4.9.2 (the Android app) loops forever in Inflater.inflate. Playwright's
// Safari engine on Linux uses another network stack and reads them, so what is held here is the wire itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { constants, deflateRawSync, inflateRawSync } from "node:zlib";
import { NATIVE_DEFLATE_BYTES } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { BASE_DOMAIN, database, instance, key, project, type TestDb, team, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
let aKey: string;

beforeAll(async () => {
  db = await database();
  const a = await team(db, "a");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  aKey = await key(db, a, "ada", { role: "admin", human: true, person: "p_aaaaaaaa" });
  await project(db, a, "devbox", "site");
  one = await instance(db, "one");
});
afterAll(() => stopCluster(db, one));

type WireFrame = { opcode: number; rsv1: boolean; payload: Buffer; text?: string };

/** Mask and frame a client WebSocket message (optionally permessage-deflate compressed). */
function clientFrame(text: string, compress = false): Buffer {
  const raw = Buffer.from(text, "utf8");
  const payload = compress ? deflateRawSync(raw, { finishFlush: constants.Z_SYNC_FLUSH }).subarray(0, -4) : raw;
  const mask = randomBytes(4);
  const head = payload.length < 126
    ? Buffer.from([compress ? 0xc1 : 0x81, 0x80 | payload.length])
    : Buffer.from([compress ? 0xc1 : 0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
  return Buffer.concat([head, mask, masked]);
}

function inflateWire(payload: Buffer): string {
  return inflateRawSync(Buffer.concat([payload, Buffer.from([0, 0, 0xff, 0xff])]), { finishFlush: constants.Z_SYNC_FLUSH }).toString("utf8");
}

/** Open a raw TCP WebSocket to `/app` on `a.<BASE_DOMAIN>`, optionally after a keep-alive HTTP request on the same socket. */
async function dialApp(headers: Record<string, string>, opts: { keepAliveFirst?: boolean } = {}) {
  let buffered = Buffer.alloc(0);
  let preambleDone = !opts.keepAliveFirst;
  let head = "";
  const frames: WireFrame[] = [];
  let woke = () => {};
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: one.httpPort,
    socket: {
      data(s, chunk) {
        buffered = Buffer.concat([buffered, chunk]);
        if (!preambleDone) {
          const end = buffered.indexOf("\r\n\r\n");
          if (end < 0) return;
          const first = buffered.subarray(0, end).toString("latin1");
          const len = Number(/content-length:\s*(\d+)/i.exec(first)?.[1] ?? 0);
          if (buffered.length < end + 4 + len) return;
          expect(first).toContain("HTTP/1.1 200");
          buffered = buffered.subarray(end + 4 + len);
          preambleDone = true;
          s.write(upgradeBytes);
          return;
        }
        if (!head) {
          const end = buffered.indexOf("\r\n\r\n");
          if (end < 0) return;
          head = buffered.subarray(0, end).toString("latin1");
          buffered = buffered.subarray(end + 4);
        }
        for (;;) {
          if (buffered.length < 2) break;
          const b0 = buffered[0] as number;
          const b1 = buffered[1] as number;
          const rsv1 = (b0 & 0x40) !== 0;
          const opcode = b0 & 0x0f;
          let length = b1 & 0x7f;
          let at = 2;
          if (length === 126) {
            if (buffered.length < 4) break;
            length = buffered.readUInt16BE(2);
            at = 4;
          } else if (length === 127) {
            if (buffered.length < 10) break;
            length = Number(buffered.readBigUInt64BE(2));
            at = 10;
          }
          if (buffered.length < at + length) break;
          const payload = Buffer.from(buffered.subarray(at, at + length));
          buffered = buffered.subarray(at + length);
          const text = opcode === 1 ? (rsv1 ? inflateWire(payload) : payload.toString("utf8")) : undefined;
          frames.push({ opcode, rsv1, payload, ...(text === undefined ? {} : { text }) });
        }
        woke();
      },
      error: () => {},
    },
  });

  const upgradeBytes = [
    "GET /app HTTP/1.1",
    `Host: a.${BASE_DOMAIN}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    `Authorization: Bearer ${aKey}`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ].join("\r\n");

  if (opts.keepAliveFirst) {
    socket.write(`GET /healthz HTTP/1.1\r\nHost: a.${BASE_DOMAIN}\r\nConnection: keep-alive\r\n\r\n`);
  } else {
    socket.write(upgradeBytes);
  }

  async function waitFor(predicate: () => boolean, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting (head=${JSON.stringify(head)}, frames=${frames.length})`);
      await Promise.race([new Promise<void>((r) => (woke = r)), Bun.sleep(left)]);
    }
  }

  await waitFor(() => head.length > 0);
  const headerLines = head.split("\r\n");
  const statusLine = headerLines[0] ?? "";
  const responseHeaders = new Headers();
  for (const line of headerLines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) responseHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return {
    statusLine,
    headers: responseHeaders,
    frames,
    waitFor,
    sendText: (text: string, compress = false) => void socket.write(clientFrame(text, compress)),
    close: () => socket.end(),
  };
}

test("okhttp client offering permessage-deflate gets an uncompressed connection and receives messages", async () => {
  const ws = await dialApp({
    "User-Agent": "okhttp/4.9.2",
    "Sec-WebSocket-Extensions": "permessage-deflate",
  });
  try {
    expect(ws.statusLine).toContain("101");
    expect(ws.headers.get("sec-websocket-extensions")).toBeNull();
    await ws.waitFor(() => ws.frames.length >= 2);
    const ready = ws.frames[0]!;
    const snapshot = ws.frames[1]!;
    expect(ready.rsv1).toBe(false);
    expect(snapshot.rsv1).toBe(false);
    expect((ready.text ?? "").length).toBeGreaterThanOrEqual(NATIVE_DEFLATE_BYTES);
    expect(JSON.parse(ready.text ?? "")).toMatchObject({ t: "ready" });
    expect(JSON.parse(snapshot.text ?? "")).toMatchObject({ t: "snapshot" });

    ws.sendText(JSON.stringify({ t: "call", id: "c1", tool: "hub_info", input: {} }));
    await ws.waitFor(() => ws.frames.some((f) => f.text !== undefined && JSON.parse(f.text).id === "c1"));
    const answer = ws.frames.find((f) => f.text !== undefined && JSON.parse(f.text).id === "c1")!;
    expect(answer.rsv1).toBe(false);
    expect(JSON.parse(answer.text ?? "")).toMatchObject({ t: "result", id: "c1" });
  } finally {
    ws.close();
  }
});

test("okhttp upgrade on a reused keep-alive connection still gets no permessage-deflate", async () => {
  const ws = await dialApp(
    {
      "User-Agent": "OkHttp/4.9.2",
      "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits",
    },
    { keepAliveFirst: true },
  );
  try {
    expect(ws.statusLine).toContain("101");
    expect(ws.headers.get("sec-websocket-extensions")).toBeNull();
    await ws.waitFor(() => ws.frames.length >= 1);
    expect(ws.frames[0]!.rsv1).toBe(false);
    expect(JSON.parse(ws.frames[0]!.text ?? "")).toMatchObject({ t: "ready" });
  } finally {
    ws.close();
  }
});

test("okhttp client asking for app-level deflate receives ready without RSV1 and stays uncompressed at the socket layer", async () => {
  const ws = await dialApp({
    "User-Agent": "okhttp/4.9.2",
    "Sec-WebSocket-Extensions": "permessage-deflate",
    "x-fleetd-features": "deflate",
  });
  try {
    expect(ws.statusLine).toContain("101");
    expect(ws.headers.get("sec-websocket-extensions")).toBeNull();
    await ws.waitFor(() => ws.frames.length >= 2);
    expect(ws.frames[0]!.opcode).toBe(1);
    expect(ws.frames[0]!.rsv1).toBe(false);
    expect(JSON.parse(ws.frames[0]!.text ?? "")).toMatchObject({ t: "ready" });
    // Snapshot goes via app-level binary deflate (opcode 2), never permessage-deflate (RSV1).
    expect(ws.frames[1]!.rsv1).toBe(false);
  } finally {
    ws.close();
  }
});

const SAFARI = "AppleWebKit/605.1.15 (KHTML, like Gecko)";
for (const [name, ua] of [
  ["Safari on an iPhone", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${SAFARI} Version/27.2 Mobile/15E148 Safari/604.1`],
  ["Safari on an iPad or a Mac", `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${SAFARI} Version/27.2 Safari/605.1.15`],
  ["Chrome on an iPhone", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${SAFARI} CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1`],
  ["Firefox on an iPhone", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${SAFARI} FxiOS/146.0 Mobile/15E148 Safari/605.1.15`],
  ["an Apple app", "Fleetd/1 CFNetwork/1496.0.7 Darwin/23.5.0"],
  ["a client that doesn't say", undefined],
] as const) {
  test(`${name} gets plain frames only, long and short`, async () => {
    const ws = await dialApp({
      ...(ua === undefined ? {} : { "User-Agent": ua }),
      "Sec-WebSocket-Extensions": "permessage-deflate",
    });
    try {
      expect(ws.statusLine).toContain("101");
      expect(ws.headers.get("sec-websocket-extensions")).toBeNull();
      await ws.waitFor(() => ws.frames.length >= 2);
      expect(ws.frames[0]!.payload.length).toBeGreaterThanOrEqual(NATIVE_DEFLATE_BYTES);
      ws.sendText(JSON.stringify({ t: "call", id: "c1", tool: "hub_info", input: {} }));
      await ws.waitFor(() => ws.frames.some((f) => f.text !== undefined && JSON.parse(f.text).id === "c1"));
      expect(ws.frames.filter((f) => f.rsv1)).toEqual([]);
    } finally {
      ws.close();
    }
  });
}

test("Chromium and Firefox keep permessage-deflate compression", async () => {
  for (const ua of [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
  ]) {
    const ws = await dialApp({
      "User-Agent": ua,
      "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits",
    });
    try {
      expect(ws.statusLine).toContain("101");
      expect(ws.headers.get("sec-websocket-extensions")).toContain("permessage-deflate");
      await ws.waitFor(() => ws.frames.length >= 2);
      const ready = ws.frames[0]!;
      expect(ready.rsv1).toBe(true);
      expect(JSON.parse(ready.text ?? "")).toMatchObject({ t: "ready" });

      // Compressed client frame is still decompressed by the server.
      ws.sendText(JSON.stringify({ t: "call", id: "c1", tool: "hub_info", input: {} }), true);
      await ws.waitFor(() => ws.frames.some((f) => f.text !== undefined && JSON.parse(f.text).id === "c1"));
      const answer = ws.frames.find((f) => f.text !== undefined && JSON.parse(f.text).id === "c1")!;
      expect(JSON.parse(answer.text ?? "")).toMatchObject({ t: "result", id: "c1" });
    } finally {
      ws.close();
    }
  }
});

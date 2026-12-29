// The HTTP and WebSocket front in front of Bun.serve (src/instance.ts).
//
// Bun 1.4.3 negotiates permessage-deflate (RFC 7692) per server from the raw incoming upgrade headers before fetch()
// runs, and offers no per-connection switch on server.upgrade(). It marks each small compressed frame as a final deflate
// block, which only some clients read:
// - Apple's network stack (Safari, and so every browser on an iPhone or iPad) takes the next uncompressed text frame for
//   a compressed one and drops the socket ("inflate returned data error", iOS 27.2).
// - OkHttp 4.9.2 (the Android app's WebSocket client) loops forever in Inflater.inflate.
//
// This thin node:http listener holds the instance's public address (HTTP_ADDR), proxies HTTP over a pooled loopback
// connection to the internal Bun.serve, and pipes WebSocket upgrades raw — dropping Sec-WebSocket-Extensions unless
// User-Agent names an engine known to read those frames. Because node:http parses HTTP/1.1 framing natively, upgrades
// that arrive on a reused keep-alive connection (a proxy's pool) are caught the same way as
// fresh ones.
//
// The internal Bun.serve sees only this listener's loopback connection, so the listener names the client's own socket
// address in SOCKET_ADDRESS on every request and upgrade it hands on, dropping any the client sent under that name.
import http from "node:http";
import net from "node:net";
import type { Address } from "./config.ts";

export type HttpFront = {
  readonly port: number;
  /**
   * Gives the kept connections of the proxy in front back while the service leaves, until `left`: every answer closes its
   * connection, and one unused all that time closes at the end. The proxy's next requests go on new connections, which
   * may lead to the instance taking over, so none comes in on an old one once this instance refuses requests.
   */
  leave(left?: Promise<unknown>): Promise<void>;
  /** Takes no new connections and waits up to `answerMs` for answers. After `firstByteMs`, only requests sent on to the service hold it open. */
  stop(answerMs?: number, firstByteMs?: number): Promise<void>;
};

/**
 * How long a client's idle connection is kept: longer than a proxy in front keeps one for its next request, so the
 * proxy is always the one to close. Closed here first, as node's own 5 s would, a request sent on it at that moment is
 * lost, and one that changes something can't be sent again.
 */
export const KEPT_IDLE_MS = 120_000;

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding"]);

/** The header this listener names the client's socket address in, for src/instance.ts: never one a client sent. */
export const SOCKET_ADDRESS = "fleetd-socket-address";

/**
 * Whether a WebSocket upgrade's User-Agent is an engine known to read Bun's compressed frames: Chromium's or Firefox's
 * own. Every other client gets plain frames, one it can't tell included: Chrome and Firefox on an iPhone or iPad are
 * Safari underneath and say `CriOS/` and `FxiOS/`, and an iPad's Safari says it is a Mac.
 */
export function readsDeflate(userAgent: string | undefined): boolean {
  return userAgent !== undefined && /(?:Chrome|Chromium|Firefox)\//.test(userAgent);
}

function copyHeaders(raw: readonly string[], drop: readonly string[] = []): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const casing = new Map<string, string>();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i] as string;
    const value = raw[i + 1] as string;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || drop.includes(lower)) continue;
    const key = casing.get(lower) ?? name;
    casing.set(lower, key);
    const prev = out[key];
    out[key] = prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : [prev, value];
  }
  return out;
}

export async function startHttpFront(listen: Address, targetPort: number): Promise<HttpFront> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
  /** The requests under way: taken in, not answered whole yet. */
  const pending = new Set<http.ClientRequest>();
  let checkPending: (() => void) | undefined;
  let leaving = false;
  const upgraded = new Set<net.Socket>();
  let onDrained: (() => void) | undefined;
  const dropUpgraded = (socket: net.Socket) => {
    upgraded.delete(socket);
    if (upgraded.size === 0) onDrained?.();
  };

  const server = http.createServer((req, res) => {
    res.sendDate = false;
    const proxyReq = http.request(
      {
        hostname: "127.0.0.1",
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: { ...copyHeaders(req.rawHeaders, [SOCKET_ADDRESS]), [SOCKET_ADDRESS]: req.socket.remoteAddress ?? "" },
        agent,
      },
      (proxyRes) => {
        const headers = copyHeaders(proxyRes.rawHeaders);
        if (leaving) headers.connection = "close";
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, headers);
        proxyRes.on("error", () => res.destroy());
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", (error) => {
      // Never silent: the client can't tell whether it ran. Its address is left out, as a path may hold a key.
      if (!res.destroyed) console.error(`http: a ${req.method} got no answer from this instance: ${error.message}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      if (!res.writableEnded) res.end();
    });
    req.on("error", () => proxyReq.destroy());
    res.on("error", () => proxyReq.destroy());
    pending.add(proxyReq);
    res.on("close", () => {
      pending.delete(proxyReq);
      checkPending?.();
      if (!res.writableEnded) proxyReq.destroy();
      // An answer begun before the leaving couldn't say so in its headers.
      else if (leaving) req.socket.end();
    });
    if (req.headers["content-length"] === undefined && req.headers["transfer-encoding"] === undefined) {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  });

  // Let the internal Bun.serve own IDLE_SECONDS and per-route server.timeout() bounds.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = KEPT_IDLE_MS;
  server.on("connection", (socket) => socket.setNoDelay(true));

  server.on("upgrade", (req, client, head) => {
    const sock = client as net.Socket;
    sock.setNoDelay(true);
    upgraded.add(sock);
    const strip = !readsDeflate(req.headers["user-agent"]);
    const upstream = net.connect({ host: "127.0.0.1", port: targetPort, noDelay: true }, () => {
      if (sock.destroyed) return void upstream.destroy();
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i] as string;
        const value = req.rawHeaders[i + 1] as string;
        const lower = name.toLowerCase();
        if (lower === SOCKET_ADDRESS || (strip && lower === "sec-websocket-extensions")) continue;
        lines.push(`${name}: ${value}`);
      }
      lines.push(`${SOCKET_ADDRESS}: ${sock.remoteAddress ?? ""}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      sock.pipe(upstream);
      upstream.pipe(sock);
    });
    upgraded.add(upstream);
    upstream.on("error", () => sock.destroy());
    upstream.on("close", () => dropUpgraded(upstream));
    sock.on("error", () => upstream.destroy());
    sock.on("close", () => {
      dropUpgraded(sock);
      upstream.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(listen.port, listen.hostname, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    async leave(left) {
      leaving = true;
      await left;
      server.closeIdleConnections();
    },
    async stop(answerMs = 0, firstByteMs = answerMs) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      if (pending.size > 0 && answerMs > 0) {
        const answered = Promise.withResolvers<void>();
        // http.request holds its headers until the first write or end (earlier for Expect). Once sent, the
        // service may act on the request. Recheck on each close, as an upload can start while another finishes.
        let waitForBody = true;
        checkPending = () => {
          if (pending.size === 0) return answered.resolve();
          if (waitForBody || pending.values().some((req) => req.headersSent)) return;
          // None may reach the service after we stop waiting, even while WebSocket close frames flush below.
          for (const req of pending) req.destroy();
          answered.resolve();
        };
        let firstByte: ReturnType<typeof setTimeout> | undefined;
        if (firstByteMs < answerMs) {
          firstByte = setTimeout(() => {
            waitForBody = false;
            checkPending?.();
          }, firstByteMs);
        }
        const deadline = setTimeout(answered.resolve, answerMs);
        await answered.promise;
        clearTimeout(deadline);
        clearTimeout(firstByte);
        checkPending = undefined;
      }
      // Let already-queued close frames (e.g. 1001/1012 from drain) flush to clients before forcing sockets down.
      if (upgraded.size > 0) {
        await Promise.race([
          new Promise<void>((resolve) => {
            onDrained = resolve;
            if (upgraded.size === 0) resolve();
          }),
          Bun.sleep(250),
        ]);
        onDrained = undefined;
      }
      agent.destroy();
      for (const socket of upgraded) socket.destroy();
      upgraded.clear();
      server.closeAllConnections();
      await closed;
    },
  };
}

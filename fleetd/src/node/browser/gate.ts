// The gate a routed browser session's Chrome goes out through (egress.ts): an HTTP proxy on one connection from the
// session's box, relayed by the cloud (BrowserBroker `serveEgress`). It takes `CONNECT host:port` (https, WebSockets
// over TLS) and an absolute-URI request (plain http), each only with the session's token, and opens the destination by
// the workspace's route as it is now. It never goes out from the computer's own address: a route that is down or turned
// off answers an error with a plain reason. It logs nothing of what goes through, nor the token.
import { timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import { GATE_USER, type EgressRoute } from "./egress.ts";

/** The longest request head it reads. */
const HEAD_MAX = 16 * 1024;
/** How long a connection may take to send its head. */
const HEAD_WAIT = 30_000;

export type Gate = {
  /** The session's token; none: the session has no browser routed now, and every request is refused. */
  token: string | undefined;
  /** The workspace's route now. */
  route: () => Promise<EgressRoute>;
  /** Told why a request for `host` didn't go out, so the page that asked can say it (egress.ts `EgressAuth`): Chrome
   * shows nothing of a refused CONNECT. */
  refused?: (host: string, message: string) => void;
};

/** Serves one connection from the session's Chrome. Resolves once it is answered or piped (not when it ends). */
export async function serveGate(socket: Duplex, gate: Gate): Promise<void> {
  socket.on("error", () => socket.destroy());
  let head: { head: Head; rest: Buffer } | undefined;
  try {
    head = await readHead(socket);
  } catch {
    return void socket.destroy();
  }
  if (!head) return reply(socket, 400, "Bad Request", "This proxy takes CONNECT or an absolute http URL.");
  const { head: h, rest } = head;
  if (!gate.token) return reply(socket, 403, "Forbidden", "No browser session goes out through here now.");
  if (!authorized(h.headers.get("proxy-authorization"), gate.token)) {
    return reply(socket, 407, "Proxy Authentication Required", "Only this session's browser goes out through here.", ['Proxy-Authenticate: Basic realm="fleetd"']);
  }
  const target: { host: string; port: number; path?: string } | undefined = h.method === "CONNECT" ? hostPort(h.target, undefined) : absolute(h.target);
  if (!target) return reply(socket, 400, "Bad Request", "This proxy takes CONNECT host:port or an absolute http URL.");
  /** Answers `message`; the page that asked says `why` (the page names the host itself). */
  const refuse = (status: number, reason: string, message: string, why = message) => {
    gate.refused?.(target.host, why);
    reply(socket, status, reason, message);
  };
  let route: EgressRoute;
  try {
    route = await gate.route();
  } catch {
    return refuse(502, "Bad Gateway", "The workspace's own address for browsers couldn't be read.");
  }
  if (!gate.token) return void socket.destroy();
  if (route.kind === "direct") {
    return refuse(403, "Forbidden", "The workspace's own address for browsers was turned off since this browser started: start a new browser session.");
  }
  if (route.kind === "down") return refuse(502, "Bad Gateway", route.message);
  let up: Duplex;
  try {
    up = await route.open(target.host, target.port);
  } catch (e) {
    const why = (e as Error).message;
    return refuse(502, "Bad Gateway", `It couldn't reach ${target.host}:${target.port} through the workspace's own address: ${why}`, why);
  }
  if (socket.destroyed || !gate.token) {
    up.destroy();
    return void socket.destroy();
  }
  up.on("error", () => {
    up.destroy();
    socket.destroy();
  });
  socket.on("close", () => up.destroy());
  up.on("close", () => socket.destroy());
  if (h.method === "CONNECT") {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (rest.length) up.write(rest);
  } else {
    up.write(Buffer.concat([Buffer.from(originForm(h, target.path ?? "/"), "latin1"), rest]));
  }
  socket.pipe(up);
  up.pipe(socket);
}

type Head = { method: string; target: string; version: string; lines: string[]; headers: Map<string, string> };

/** The request's head and whatever came after it; undefined when it isn't one. */
function readHead(socket: Duplex): Promise<{ head: Head; rest: Buffer } | undefined> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const timer = setTimeout(() => done(new Error("no request")), HEAD_WAIT);
    const done = (e: Error | undefined, v?: { head: Head; rest: Buffer }) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (e) reject(e);
      else resolve(v);
    };
    const onEnd = () => done(new Error("closed"));
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      const at = got.indexOf("\r\n\r\n");
      if (at < 0) {
        if (got.length > HEAD_MAX) done(undefined, undefined);
        return;
      }
      socket.pause();
      const head = parse(got.subarray(0, at).toString("latin1"));
      done(undefined, head ? { head, rest: got.subarray(at + 4) } : undefined);
    };
    socket.on("data", onData);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
  });
}

function parse(text: string): Head | undefined {
  const [first, ...lines] = text.split("\r\n");
  const m = /^([A-Z]{1,16}) (\S{1,8192}) (HTTP\/1\.[01])$/.exec(first ?? "");
  if (!m) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines) {
    const at = line.indexOf(":");
    if (at <= 0) return undefined;
    headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { method: m[1]!, target: m[2]!, version: m[3]!, lines, headers };
}

function authorized(said: string | undefined, token: string): boolean {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(said ?? "");
  if (!m) return false;
  const got = Buffer.from(m[1]!, "base64");
  const want = Buffer.from(`${GATE_USER}:${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** `host:port` or `[v6]:port`; the port `fallback` when it names none. A name may hold underscores, as real subdomains
 * do (`my_app.example.com`). */
function hostPort(text: string, fallback: number | undefined): { host: string; port: number } | undefined {
  const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9._-]{1,253}))(?::(\d{1,5}))?$/.exec(text);
  if (!m) return undefined;
  const port = m[3] !== undefined ? Number(m[3]) : fallback;
  if (port === undefined || port < 1 || port > 65535) return undefined;
  return { host: m[1] ?? m[2]!, port };
}

function absolute(target: string): { host: string; port: number; path: string } | undefined {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || url.username || url.password) return undefined;
  const at = hostPort(url.host, 80);
  return at && { ...at, path: `${url.pathname}${url.search}` };
}

/** The proxied request as its server takes it: origin-form, without the proxy's headers, and the connection closed
 * after it, so the next request (perhaps to another site) comes on a connection of its own. */
function originForm(h: Head, path: string): string {
  const drop = new Set(["proxy-authorization", "proxy-connection", "connection", "keep-alive"]);
  const kept = h.lines.filter((line) => !drop.has(line.slice(0, line.indexOf(":")).trim().toLowerCase()));
  return [`${h.method} ${path} ${h.version}`, ...kept, "Connection: close", "", ""].join("\r\n");
}

function reply(socket: Duplex, status: number, reason: string, body: string, extra: string[] = []): void {
  const bytes = Buffer.from(`${body}\n`);
  socket.end([`HTTP/1.1 ${status} ${reason}`, ...extra, "Content-Type: text/plain; charset=utf-8", `Content-Length: ${bytes.length}`, "Connection: close", "", ""].join("\r\n") + bytes.toString());
}

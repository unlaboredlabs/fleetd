// A team's address in front of the instances, as the service's own proxy is: a node dials one URL and sends no Host
// header of its own choosing, so this loopback port says which team it is and hands each request and each socket to the
// first instance (in the order given) whose /healthz answers. An instance that drains answers 503 there, so the node's
// redial lands on the next one.
import type { ServerWebSocket } from "bun";
import { BASE_DOMAIN } from "../harness.ts";

export type Front = {
  /** `http://127.0.0.1:<port>`: what a join line carries and a node's settings hold. */
  url: string;
  /** The same address as a node dials it. */
  link: string;
  /** How many sockets went to each instance, by its port. */
  taken: Map<number, number>;
  stop(): Promise<void>;
};

type Piped = { path: string; port: number; upstream?: WebSocket; waiting: (string | Uint8Array)[] };

/** A close code a peer may send: the ones a closed socket only reports (1005, 1006) are not. */
const sendable = (code: number) => code === 1000 || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);

export function front(teamName: string, ports: number[]): Front {
  const host = `${teamName}.${BASE_DOMAIN}`;
  const taken = new Map<number, number>();
  const healthy = async (): Promise<number | undefined> => {
    for (const port of ports) {
      const up = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) }).then(
        (answer) => answer.ok,
        () => false,
      );
      if (up) return port;
    }
    return undefined;
  };
  const server = Bun.serve<Piped>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, self) {
      const url = new URL(request.url);
      const port = await healthy();
      if (port === undefined) return new Response("no instance", { status: 502 });
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return self.upgrade(request, { data: { path: url.pathname + url.search, port, waiting: [] } }) ? undefined : new Response("no upgrade", { status: 400 });
      }
      const headers = new Headers(request.headers);
      headers.set("host", host);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      return await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: "manual" });
    },
    websocket: {
      maxPayloadLength: 128 << 20,
      open(ws: ServerWebSocket<Piped>) {
        const { path, port, waiting } = ws.data;
        taken.set(port, (taken.get(port) ?? 0) + 1);
        const upstream = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { Host: host } } as never);
        upstream.binaryType = "arraybuffer";
        ws.data.upstream = upstream;
        upstream.addEventListener("open", () => {
          for (const message of waiting.splice(0)) upstream.send(message);
        });
        upstream.addEventListener("message", (event) => {
          ws.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
        });
        upstream.addEventListener("close", (event) => {
          if (sendable(event.code)) ws.close(event.code, event.reason);
          else ws.close();
        });
      },
      message(ws, message) {
        const { upstream, waiting } = ws.data;
        const data = typeof message === "string" ? message : new Uint8Array(message);
        if (upstream?.readyState === WebSocket.OPEN) upstream.send(data);
        else waiting.push(data);
      },
      close(ws, code, reason) {
        const upstream = ws.data.upstream;
        if (!upstream || upstream.readyState >= WebSocket.CLOSING) return;
        // A client may only close with 1000 or one of its own codes; anything else is a plain close.
        if (code === 1000 || (code >= 3000 && code <= 4999)) upstream.close(code, reason);
        else upstream.close();
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    link: `ws://127.0.0.1:${server.port}/node/link`,
    taken,
    stop: async () => void (await server.stop(true)),
  };
}

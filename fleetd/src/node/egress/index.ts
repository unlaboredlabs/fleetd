// This machine as its workspace's way out for browsers (browser/egress.ts): when a workspace admin chose "Through my
// computer" for this machine, the browsers of its sessions on fleetd's computers go out from here, so sites see this
// machine's address. The workspace asks with `egress_dial`; the node dials one WebSocket back (`/egress/<token>`, as a
// share link's `preview_dial` does, so no port opens here) and connects each stream it carries (../../shared/
// egress_mux.ts). Only public addresses are reached: a name is resolved here and refused when any of its addresses is
// this machine's own, its network's (private, link-local, CGNAT) or otherwise not on the internet, so a browser out
// there never reaches the person's own network. Nothing it carries is logged.
import dns from "node:dns/promises";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { Node } from "../api.ts";
import { onHub } from "../browser/node.ts";
import { isAgentsMac } from "../agents_mac/index.ts";
import { type Accept, EgressMux } from "../../shared/egress_mux.ts";
import { IDLE_MS } from "../../shared/egress_wire.ts";

/** Advertised by a machine that can be its workspace's way out for browsers: the person's own, never a runner or the
 * agents' Mac. */
export const CAP_BROWSER_EXIT = "browser_exit";

/** How long a connection to a destination may take. */
const CONNECT_WAIT = 15_000;

const blocked = new net.BlockList();
for (const [net4, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net4, bits, "ipv4");
}
for (const [net6, bits] of [
  ["::", 96],
  ["::1", 128],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(net6, bits, "ipv6");
}

/** Whether `address` (an IP) is one a browser out here may reach: on the public internet. */
export function isPublic(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const lower = address.toLowerCase();
  // An IPv4 address written as IPv6 (mapped, or NAT64's well-known prefix) is the IPv4 address's.
  const v4 = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  if (v4) return isPublic(v4);
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const n = (parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16);
    return isPublic([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
  }
  return !blocked.check(address, "ipv6");
}

type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
const realLookup: Lookup = (host) => dns.lookup(host, { all: true, verbatim: true });

/** A connection to `host:port`, only when every address the name has is public; refused in plain words otherwise. */
export function exitAccept(lookup: Lookup = realLookup, connect = (address: string, port: number) => net.connect({ host: address, port })): Accept {
  return async (host, port) => {
    let addresses: { address: string; family: number }[];
    if (net.isIP(host)) addresses = [{ address: host, family: net.isIP(host) }];
    else {
      if (/^(?:localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa|.*\.lan)$/i.test(host)) throw new Error(`${host} is on the machine's own network`);
      try {
        addresses = await lookup(host);
      } catch {
        throw new Error(`${host} wasn't found`);
      }
    }
    if (!addresses.length) throw new Error(`${host} wasn't found`);
    if (addresses.some((a) => !isPublic(a.address))) throw new Error(`${host} is not on the public internet`);
    return await new Promise<Duplex>((resolve, reject) => {
      const socket = connect(addresses[0]!.address, port);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`${host}:${port} didn't answer`));
      }, CONNECT_WAIT);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", failed);
        resolve(socket);
      });
      const failed = (e: Error) => {
        clearTimeout(timer);
        reject(new Error(`${host}:${port} refused the connection (${(e as NodeJS.ErrnoException).code ?? e.message})`));
      };
      socket.once("error", failed);
    });
  };
}

/** The workspace's `/egress/<token>`, from its URL. */
export function exitUrl(hub: string, token: string): string {
  const url = new URL(hub);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/egress/${token}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

/** The one socket the workspace asked for, carrying streams until it closes, or nothing used it for `IDLE_MS`. */
export function dialExit(hub: string, token: string, accept: Accept = exitAccept()): EgressMux {
  const ws = new WebSocket(exitUrl(hub, token));
  ws.binaryType = "arraybuffer";
  let idle: Timer | undefined;
  const mux = new EgressMux(
    {
      send: (bytes) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
      },
      close: () => ws.close(),
    },
    accept,
  );
  const quiet = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (mux.size === 0) mux.close();
    }, IDLE_MS);
  };
  mux.onEmpty = quiet;
  ws.onopen = quiet;
  ws.onmessage = (e) => {
    clearTimeout(idle);
    mux.receive(new Uint8Array(e.data as ArrayBuffer));
    if (mux.size === 0) quiet();
  };
  const end = () => {
    clearTimeout(idle);
    mux.closed();
  };
  ws.onclose = end;
  ws.onerror = end;
  return mux;
}

export function start(node: Node): void {
  if (node.config.runner || isAgentsMac(node.config)) return;
  node.area("caps").contribute(() => [CAP_BROWSER_EXIT]);
  onHub(node, "egress_dial", (f) => {
    if (typeof f.token !== "string" || !/^[0-9a-f]{64}$/.test(f.token)) return;
    dialExit(String(node.config.hub ?? ""), f.token);
  });
}

// Whose request it is, for the limits that count by address (/pair, /pair/mac, /login/start).
import { isIP } from "node:net";
import type { Hub } from "../api/hub.ts";
import { isLoopback } from "../pair/urls.ts";

/** `addr` on this machine's loopback, however it reached the listener (`::ffff:127.0.0.1` on a dual-stack one). */
const loopback = (addr: string): boolean => {
  const bare = addr.replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  return bare === "localhost" || (isIP(bare) !== 0 && isLoopback(bare));
};

/**
 * Whether the workspace sits behind a proxy on its own machine, as the install page sets one up (Caddy, nginx,
 * Tailscale Serve): it listens on loopback only, so nothing else reaches it from another computer, and
 * `fleetd init --url` told it the address people use instead.
 */
export function behindProxy(hub: Hub): boolean {
  if (hub.config.url === undefined || !loopback(hub.config.listen.host)) return false;
  try {
    return !loopback(new URL(hub.config.url).hostname);
  } catch {
    return false;
  }
}

/**
 * The address a request counts against: its peer, or, when the workspace is behind a proxy on its own machine and the
 * peer is that machine, the client the proxy took it from: the last X-Forwarded-For entry, the one the nearest proxy
 * wrote (what a client sent comes before it). Counting the peer there would count every client as one, so one
 * client's wrong codes would lock pairing for all. A workspace not set up that way never reads the header: anyone
 * could name any address in it.
 */
export function clientOf(hub: Hub, req: Request, peer: string | undefined): string | undefined {
  if (peer === undefined || !loopback(peer) || !behindProxy(hub)) return peer;
  const last = (req.headers.get("x-forwarded-for") ?? "").split(",").pop()?.trim() ?? "";
  return isIP(last) !== 0 ? last : peer;
}

// What the gateway reads of tailscaled and may dial. This service's own: a self-hosted hub runs no gateway, so
// none of the hub's code speaks of it. What the service and the nodes agree on for the team's
// tailnet (the routes, how a node signs a call, which names are the tailnet's) is fleetd's shared/tailnet.ts.
import { isIP } from "node:net";
import { tailnetName } from "fleetd/shared/tailnet";

/** Whether `ip` is a tailnet address: Tailscale's CGNAT range or its IPv6 ULA. Its own, not fleetd's: that one reads
 * addresses without node:net, more loosely, and this one decides what is dialled. */
function tailnetIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 100 && b >= 64 && b < 128;
  }
  return isIP(ip) === 6 && /^fd7a:115c:a1e0:/iu.test(ip);
}

/**
 * A MagicDNS short name (`devbox`) as its full name under the tailnet's suffix (`devbox.tail1234.ts.net`), as the
 * tailnet's own resolver reads it; anything else (an address, a dotted name, localhost) as it is, or with no suffix
 * known. The gateway knows its peers by their full names only.
 */
export const fullName = (host: string, suffix: string | undefined) =>
  suffix && !/[.:]/u.test(host) && host.toLowerCase() !== "localhost" ? `${host}.${suffix}` : host;

/** Whether a dial's `host` is the tailnet's: one of its addresses, or a MagicDNS name. */
export const onTailnet = (host: string, suffix: string | undefined) => tailnetIp(host.replace(/^\[(.*)\]$/u, "$1")) || tailnetName(host, suffix);

/** The build the gateways run, and each architecture's tarball's SHA-256 (pkgs.tailscale.com/stable). */
export const TAILSCALE = {
  version: "1.104.7",
  sha256: {
    amd64: "e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c",
    arm64: "d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484",
  },
} as const;

/** What the gateway reads of tailscaled's status. */
export type Status = {
  BackendState?: string;
  HaveNodeKey?: boolean;
  AuthURL?: string;
  CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string } | null;
  Self?: (Device & { Relay?: string }) | null;
  Peer?: Record<string, Device> | null;
};
export type Device = { DNSName?: string; HostName?: string; TailscaleIPs?: string[] | null; InNetworkMap?: boolean; Expired?: boolean };

/** DNS type numbers the gateway's lookup takes, by the names tailscaled takes them as. */
export const DNS_TYPES: Readonly<Record<number, string>> = { 1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 65: "HTTPS" };

/** An address as one spelling: IPv6 compressed and lowercase. */
export function canonicalIp(ip: string): string {
  const bare = ip.replace(/^\[(.*)\]$/u, "$1");
  if (isIP(bare) !== 6) return bare;
  try {
    return new URL(`http://[${bare}]`).hostname.slice(1, -1);
  } catch {
    return bare.toLowerCase();
  }
}

/** Who a dial may reach: the netmap's peers, by address and by full MagicDNS name, never the gateway itself. */
export type Peers = { ips: Set<string>; names: Set<string> };

/** The peers of `st` (a status read with peers), the gateway's own addresses and names left out. */
export function peersOf(st: Status): Peers {
  const name = (d: Device) => (d.DNSName ?? "").toLowerCase().replace(/\.$/u, "");
  const self = new Set([...(st.Self?.TailscaleIPs ?? []).map(canonicalIp), ...(st.Self ? [name(st.Self)] : [])]);
  const ips = new Set<string>();
  const names = new Set<string>();
  for (const d of Object.values(st.Peer ?? {})) {
    if (st.BackendState === "Starting" && (!d.InNetworkMap || d.Expired)) continue;
    for (const ip of d.TailscaleIPs ?? []) if (!self.has(canonicalIp(ip))) ips.add(canonicalIp(ip));
    const full = name(d);
    if (full && !self.has(full)) names.add(full);
  }
  return { ips, names };
}

/** Whether a dial to `host` reaches one of `p`'s peers. */
export const isPeer = (p: Peers, host: string): boolean => {
  const h = host.toLowerCase().replace(/\.$/u, "");
  return isIP(canonicalIp(h)) !== 0 ? p.ips.has(canonicalIp(h)) : p.names.has(h);
};

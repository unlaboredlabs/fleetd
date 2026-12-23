// Which workspace addresses fleetd's sign-in return page (./oauth_return.ts) forwards a browser to. Apart from the page
// so the apps read it too: it uses nothing a browser lacks.

function ipv4(host: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : undefined;
}

/**
 * Whether `hostname` (as URL gives it: lower case, IPv6 in brackets) is one only a private network reaches: loopback,
 * a LAN or link-local range, the tailnet's CGNAT and ULA ranges, a `.ts.net`, `.local`, `.lan`, `.internal`,
 * `.home.arpa` or `.localhost` name, or a one-label name a LAN or MagicDNS resolves.
 */
export function privateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "") return false;
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = [v4[0] ?? 0, v4[1] ?? 0];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && (b & 0xc0) === 64) || (a === 169 && b === 254);
  }
  if (host.includes(":")) return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  if (/^\d+$/.test(host) || !/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.endsWith(".")) return false;
  if (!host.includes(".")) return true;
  return [".ts.net", ".local", ".lan", ".internal", ".home.arpa", ".localhost"].some((s) => host.endsWith(s)) || host === "localhost";
}

/** `origin` as the page forwards to it: a plain-http private origin with no user, path, query or fragment; else undefined. */
export function returnable(origin: string): string | undefined {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" || u.username !== "" || u.password !== "" || (u.pathname !== "/" && u.pathname !== "") || u.search !== "" || u.hash !== "") {
    return undefined;
  }
  return privateHost(u.hostname) ? u.origin : undefined;
}

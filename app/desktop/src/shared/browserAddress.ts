// Settings › Workspace › Machines › Route browser traffic (renderer/screens/admin/BrowserAddress.tsx): where the workspace's browsers on
// fleetd's computers go out, and the proxy URL an admin pastes for "Your own proxy", checked here before main seals it
// (main/secret.ts submitBrowserProxy). Nothing here keeps or prints the URL's password.
import type { BrowserEgressProxy, BrowserEgressState } from "./contracts";

/** The page's choices, in order. */
export const EGRESS_CHOICES = [
  { value: "off", label: "Off" },
  { value: "machine", label: "Through one of your computers" },
  { value: "proxy", label: "Your own proxy" },
] as const;

export type EgressChoice = (typeof EGRESS_CHOICES)[number]["value"];

/** The schemes a pasted proxy may have: what the workspace speaks to one with. */
export const PROXY_SCHEMES = ["http", "https", "socks5"] as const;

/** fleetd's computers reach a pasted proxy only on 443 or an unprivileged port (the cloud's hosts let no other TCP
 * out); the cloud refuses the rest when the setting is saved, in these words. */
export const proxyPortReached = (port: number): boolean => port === 443 || (port >= 1024 && port <= 65535);
export const PROXY_PORT_WORDS = "fleetd's computers reach a proxy only on port 443 or 1024 to 65535, as in http://user:password@host:port.";

/** Why `text` isn't a proxy URL the workspace can use, in plain words; undefined when it is. Never echoes it. */
export function proxyUrlProblem(text: string): string | undefined {
  const t = text.trim();
  if (t === "") return "Paste the proxy's URL.";
  if (t.length > 2048) return "That URL is too long.";
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    return "That isn't a URL: it looks like http://user:password@proxy.example.com:8080.";
  }
  const scheme = url.protocol.replace(/:$/, "");
  if (!(PROXY_SCHEMES as readonly string[]).includes(scheme)) return "The proxy's URL starts with http://, https:// or socks5://.";
  if (url.hostname === "") return "The proxy's URL has no host name.";
  // An http or https URL's default port (80, 443) reads as none: only socks5 has no default.
  if (url.port === "" && scheme === "socks5") return "The proxy's URL names no port: add it after the host, like :1080.";
  if (!proxyPortReached(Number(url.port || (scheme === "https" ? 443 : 80)))) return PROXY_PORT_WORDS;
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") return "The proxy's URL is only its address: no path after the port.";
  if (url.username === "" && url.password !== "") return "The proxy's URL has a password but no user name.";
  return undefined;
}

/** A kept proxy's address as a URL names it: an IPv6 host, which the workspace sends bare, in brackets, so its port
 * doesn't read as part of it (`[2001:db8::1]:8080`). */
export const proxyAddress = (p: Pick<BrowserEgressProxy, "host" | "port">): string =>
  `${p.host.includes(":") && !p.host.startsWith("[") ? `[${p.host}]` : p.host}:${p.port}`;

/** A kept proxy as the page shows it: its scheme and address, never its user name or password. */
export const proxyShown = (p: BrowserEgressProxy): string => `${p.scheme}://${proxyAddress(p)}`;

/** The choice the state is, as the page knows them; one from a newer workspace reads as Off. */
export const choiceOf = (state: Pick<BrowserEgressState, "mode">): EgressChoice => {
  const mode = state.mode;
  return mode === "machine" ? "machine" : mode === "proxy" ? "proxy" : "off";
};

/** Where browser traffic goes now, in one plain line. */
export function nowLine(state: BrowserEgressState): string {
  const choice = choiceOf(state);
  if (choice === "off") return "Browser traffic goes through fleetd's computers, whose address changes.";
  if (choice === "machine") {
    const name = state.machineName ?? state.machineId ?? "the chosen computer";
    return state.machineOnline === false ? `${name} is offline, so agents can't open a browser until it's back.` : `Browser traffic goes through ${name}.`;
  }
  const p = state.proxy;
  return p === undefined ? "Browser traffic goes through your proxy." : `Browser traffic goes through your proxy at ${proxyAddress(p)}.`;
}

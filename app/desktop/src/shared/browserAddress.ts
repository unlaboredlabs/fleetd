// Settings › Workspace › Browser address (renderer/screens/admin/BrowserAddress.tsx): where the workspace's browsers on
// fleetd's computers go out, and the proxy URL an admin pastes for "My own proxy", checked here before main seals it
// (main/secret.ts submitBrowserProxy). Nothing here keeps or prints the URL's password.
import type { BrowserEgressState } from "./contracts";

/** The page's choices, in order. */
export const EGRESS_CHOICES = [
  { value: "off", label: "Off" },
  { value: "machine", label: "Through my computer" },
  { value: "proxy", label: "My own proxy" },
] as const;

export type EgressChoice = (typeof EGRESS_CHOICES)[number]["value"];

/** The schemes a pasted proxy may have: what the workspace speaks to one with. */
export const PROXY_SCHEMES = ["http", "https", "socks5"] as const;

/** fleetd's computers reach a pasted proxy only on 443 or an unprivileged port (the cloud's hosts let no other TCP
 * out); the cloud refuses the rest when the setting is saved, in these words. */
export const proxyPortReached = (port: number): boolean => port === 443 || (port >= 1024 && port <= 65535);
export const PROXY_PORT_WORDS = "fleetd reaches a proxy on port 443 or 1024 to 65535: paste its URL with one, as http://user:password@host:port.";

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
  if (url.hostname === "") return "The proxy's URL names no host.";
  // An http or https URL's default port (80, 443) reads as none: only socks5 has no default.
  if (url.port === "" && scheme === "socks5") return "The proxy's URL names no port: add it after the host, like :1080.";
  if (!proxyPortReached(Number(url.port || (scheme === "https" ? 443 : 80)))) return PROXY_PORT_WORDS;
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") return "The proxy's URL is only its address: no path after the port.";
  if (url.username === "" && url.password !== "") return "The proxy's URL has a password but no user name.";
  return undefined;
}

/** The choice the state is, as the page knows them; one from a newer workspace reads as Off. */
export const choiceOf = (state: Pick<BrowserEgressState, "mode">): EgressChoice => {
  const mode = state.mode;
  return mode === "machine" ? "machine" : mode === "proxy" ? "proxy" : "off";
};

/** How the browsers go out now, in one plain line. */
export function nowLine(state: BrowserEgressState): string {
  const choice = choiceOf(state);
  if (choice === "off") return "Browsers go out from fleetd's computers' own addresses.";
  if (choice === "machine") {
    const name = state.machineName ?? state.machineId ?? "the chosen computer";
    return state.machineOnline === false ? `${name} is offline: browser sessions can't start until it's back.` : `Browsers go out through ${name}.`;
  }
  const p = state.proxy;
  return p === undefined ? "Browsers go out through your proxy." : `Browsers go out through your proxy at ${p.host}:${p.port}.`;
}

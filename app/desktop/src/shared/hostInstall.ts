// The trip to GitCafe or Origin that installs the workspace's app there, and back with the installation's id. The host
// takes only an https address to come back to, registered with the app, so a sign-in's way back is used
// (fleetd/src/shared/oauth_return.ts): the workspace's own https address, else fleetd's return page, which forwards the
// browser to the workspace's /oauth/callback. That page shows the id, which the admin pastes. Tokens never travel here.
import { returnable } from "../../../../fleetd/src/shared/return_origin.ts";
import { fromBase64, toBase64 } from "./base64";
import type { SignIns } from "./contracts";

const base64url = (bytes: Uint8Array): string => toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
const encoded = (text: string): string => base64url(new TextEncoder().encode(text));

/** The workspace's origin as this app reaches it: its address may come without a scheme (`devbox:4790`) or as a socket's. */
const originOf = (address: string): string | undefined => {
  const at = address.trim().replace(/^ws(?=s?:\/\/)/iu, "http");
  const url = URL.parse(/^https?:\/\//iu.test(at) ? at : `http://${at}`);
  return url === null || url.host === "" ? undefined : url.origin;
};

/** Where the host sends the browser back after the install; none when the workspace has no https way back yet. */
export const installReturn = (signIns: SignIns, address: string): string | undefined => {
  const own = originOf(address);
  const https = signIns.https ?? (own?.startsWith("https://") === true ? own : undefined);
  if (https !== undefined) return `${https.replace(/\/+$/u, "")}/oauth/callback`;
  const to = own === undefined || !signIns.returnPage ? undefined : returnable(own);
  return to === undefined ? undefined : `${signIns.returnPageUrl.replace(/\/+$/u, "")}/${encoded(`${to}/`)}`;
};

/** What gives a workspace with no way back one: the return page's switch, or an https address where that page can't forward. */
export const wayBack = (signIns: SignIns, address: string): "switch" | "https" =>
  !signIns.returnPage && returnable(originOf(address) ?? "") !== undefined ? "switch" : "https";

/** The workspace's origin that a way back (installReturn) names: the return page's address holds it in its last part. */
const originNamed = (back: string): string | undefined => {
  const bytes = fromBase64(back.slice(back.lastIndexOf("/") + 1).replaceAll("-", "+").replaceAll("_", "/"));
  return (bytes === null ? undefined : returnable(new TextDecoder().decode(bytes))) ?? URL.parse(back)?.origin;
};

/**
 * The host's install page with the state it sends back, by which the return page knows the workspace. `back` is the way
 * back registered with the app: the page forwards only when both name one address, and this app may reach the workspace
 * by another now.
 */
export const installPage = (installUrl: string, back: string | undefined): string => {
  const url = new URL(installUrl);
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(24)));
  const origin = back === undefined ? undefined : originNamed(back);
  url.searchParams.set("state", origin === undefined ? nonce : `${nonce}.${encoded(origin)}`);
  return url.href;
};

/** The installation's id in what was pasted: the id alone, or the whole address the browser came back to. */
export const installationIn = (text: string): string | undefined => {
  const t = text.trim();
  const id = /^https?:\/\//u.test(t) ? (URL.parse(t)?.searchParams.get("installation_id") ?? "") : t;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(id) ? id : undefined;
};

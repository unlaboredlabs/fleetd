// The trip to GitCafe or Origin that installs the workspace's app there, and back with the installation's id. The host
// takes only an https address to come back to, registered with the app, so a sign-in's way back is used
// (fleetd/src/shared/oauth_return.ts): the workspace's own https address, else fleetd's return page, which forwards the
// browser to the workspace's /oauth/callback. That page shows the id, which the admin pastes. Tokens never travel here.
import { returnable } from "../../../../fleetd/src/shared/return_origin.ts";
import { toBase64 } from "./base64";
import type { SignIns } from "./contracts";

const base64url = (bytes: Uint8Array): string => toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
const encoded = (text: string): string => base64url(new TextEncoder().encode(text));

/** The workspace's origin as this app reaches it, whose address may come without its scheme (`devbox:4790`). */
const originOf = (address: string): string | undefined => {
  const url = URL.parse(/^https?:\/\//u.test(address) ? address : `http://${address}`);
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

/** The host's install page with the state it sends back, by which the return page knows the workspace. */
export const installPage = (installUrl: string, address: string): string => {
  const url = new URL(installUrl);
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(24)));
  const origin = originOf(address);
  url.searchParams.set("state", origin === undefined ? nonce : `${nonce}.${encoded(origin)}`);
  return url.href;
};

/** The installation's id in what was pasted: the id alone, or the whole address the browser came back to. */
export const installationIn = (text: string): string | undefined => {
  const t = text.trim();
  const id = /^https?:\/\//u.test(t) ? (URL.parse(t)?.searchParams.get("installation_id") ?? "") : t;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(id) ? id : undefined;
};

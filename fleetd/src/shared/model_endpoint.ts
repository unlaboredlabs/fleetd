// A model endpoint the workspace's key is sent to (OpenAI's, Claude's): https anywhere, plain http only on the
// person's own network (this machine, a LAN, a tailnet: `privateHost`), so a key never crosses the internet in the
// clear. A proxy on a tailnet often speaks plain http, and one typed as https fails its TLS handshake: `tlsMismatch`
// says so plainly. The hub checks an endpoint before saving it, the node again before each start; fleetd-cloud
// imports the same rule.
import { privateHost } from "./oauth_return.ts";

/** The longest endpoint kept. */
export const ENDPOINT_MAX = 500;

/** What's wrong with `endpoint` as a model endpoint, said to follow "The endpoint …"; undefined when it is fine. */
export function endpointProblem(endpoint: string): string | undefined {
  if (endpoint.length > ENDPOINT_MAX || /\s/u.test(endpoint)) return `must be at most ${ENDPOINT_MAX} characters, no spaces`;
  if (!/^https?:\/\//iu.test(endpoint)) return "must start with https:// or http://";
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "isn't a web address";
  }
  if (url.protocol === "https:") return undefined;
  if (privateHost(url.hostname)) return undefined;
  return "must start with https://: http:// is only for your own network (this machine, a LAN or a tailnet), so the key never crosses the internet in the clear";
}

/** An error of a call to an https address whose server speaks no TLS: Bun's fetch (EPROTO), node:tls under Bun
 * (BoringSSL's `WRONG_VERSION_NUMBER`, code `ERR_SSL_WRONG_VERSION_NUMBER`), OpenSSL's "wrong version number". */
const NO_TLS = /\bEPROTO\b|TLS handshake failed|wrong[ _]version[ _]number|packet[ _]length[ _]too[ _]long/iu;

/** How `tlsMismatch`'s words start, for a caller that adds its own hint to an endpoint's silence otherwise. */
export const NO_HTTPS = "This server doesn't speak https";

/** The text of `error` to look for a TLS failure in: its message and its code. */
const errorText = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? `${error.message} ${code}` : error.message;
};

/** When `base` is https and `error` (an Error or its words) says its server doesn't speak TLS, the plain words for
 * it; else undefined. */
export function tlsMismatch(base: string, error: unknown): string | undefined {
  if (!NO_TLS.test(errorText(error))) return undefined;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const plain = `${NO_HTTPS} on port ${url.port || "443"}`;
  if (!privateHost(url.hostname)) return `${plain}. Check the endpoint's port: one on the internet must speak https.`;
  return `${plain}. Try ${base.replace(/^https:/iu, "http:")} instead.`;
}

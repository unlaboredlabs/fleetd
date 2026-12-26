// Where share links answer: `<name>.<preview domain>` (PREVIEW_DOMAIN), a domain of its own. The frame hands every
// request there to the routes of PREVIEW_HOST, a host name no team can have (a `*` is no DNS label's).
import type { Config } from "../config.ts";

/** The routes' host for every link's own host. */
export const PREVIEW_HOST = "*preview";

/**
 * How long a request on a link's host may go quiet before the server cuts it, in place of Bun's 10 s: a dev server's
 * first compile, or a machine's dial-back (DIAL_MS, 15 s), takes longer. A little longer
 * than an edge proxy usually waits, so the proxy's own answer comes first.
 */
export const PREVIEW_WAIT_SECONDS = 110;

/** The link's name when `host` (the request's Host, any port dropped) is one label under the preview domain. */
export function previewName(config: Pick<Config, "previewDomain">, host: string): string | undefined {
  const domain = config.previewDomain;
  if (domain === undefined) return undefined;
  const bare = host.toLowerCase().replace(/:\d+$/, "");
  const suffix = `.${domain}`;
  if (!bare.endsWith(suffix)) return undefined;
  const name = bare.slice(0, -suffix.length);
  return /^[a-z0-9]{1,63}$/.test(name) ? name : undefined;
}

/**
 * Where links live, as an origin: `https://<preview domain>`, or a local build's loopback http on the web app's port
 * (WEB_APP_ORIGIN; a `*.localhost` preview domain is this computer too), whose cookies can't be Secure.
 */
export function previewOrigin(config: Pick<Config, "previewDomain" | "webOrigin">): string | undefined {
  if (config.previewDomain === undefined) return undefined;
  const local = config.webOrigin === undefined ? undefined : new URL(config.webOrigin);
  return local?.protocol === "http:" ? `http://${config.previewDomain}:${local.port}` : `https://${config.previewDomain}`;
}

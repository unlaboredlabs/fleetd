// Where the web app answers: `app.<base domain>`, a name no team can take, or a local build's
// loopback address (WEB_APP_ORIGIN). The frame reads WEB_HOST to hand the web app's requests to its routes.
import type { Config } from "../config.ts";

/** The web app's host, before the base domain. */
export const WEB_HOST = "app";

/**
 * What every answer of the service carries, on the web app's host, a team's and accounts': a browser comes back to it
 * over https only, for a year, and to every name under it. Every name of the base domain is the service's,
 * or answers https too; never preload, which outlives a change of mind.
 */
export const HSTS = "max-age=31536000; includeSubDomains";

/** The web app's origin, as a browser sends it in `Origin`: `https://app.<base domain>`, or a local build's. */
export const webOrigin = (config: Pick<Config, "baseDomain" | "webOrigin">): string => config.webOrigin ?? `https://${WEB_HOST}.${config.baseDomain}`;

/** A path of the web app, as a whole address, with `query` added before its hash (`/?github=installed#/start`). */
export function webAddress(config: Pick<Config, "baseDomain" | "webOrigin">, path: string, query: Record<string, string> = {}): string {
  const url = new URL(path, webOrigin(config));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * Where a team's own host answers a browser: `https://<team>.<base domain>`. A local build's web app is on loopback
 * http, so its teams' hosts are too, on the same port (BASE_DOMAIN=localhost: every name under it is this computer).
 */
export function teamOrigin(config: Pick<Config, "baseDomain" | "webOrigin">, name: string): string {
  const local = config.webOrigin === undefined ? undefined : new URL(config.webOrigin);
  return local ? `http://${name}.${config.baseDomain}:${local.port}` : `https://${name}.${config.baseDomain}`;
}

/** Every team host, as a CSP source: where the web app may frame a report's page from. */
export const teamHosts = (config: Pick<Config, "baseDomain" | "webOrigin">): string => teamOrigin(config, "*");

/** Where fleetd's own sign-in page answers: `https://accounts.<base domain>`, or a local build's. */
export const accountsOrigin = (config: Pick<Config, "baseDomain" | "webOrigin">): string => teamOrigin(config, "accounts");

/** The sign-in page's path on the accounts host. */
export const SIGN_IN_PATH = "/sign-in";

/** Where the sign-in page sends the browser back: the same path as the apps' loopback one, on the web app's origin. */
export const CALLBACK_PATH = "/signin/callback";

/** A path of the web app to go back to: the page's own, never another origin's or the sign-in's. */
export function returnPath(raw: string | null): string {
  if (raw === null || raw.length > 512 || !/^\/(?![/\\])[\x21-\x7e]*$/.test(raw) || raw.startsWith("/web/") || raw.startsWith(CALLBACK_PATH)) return "/";
  return raw;
}

/**
 * The apps' sign-in on the web app's host, where the browser's session is: the sign-in page
 * sends an app's sign-in here first, which offers "Continue as" to a browser signed in, and sends any other back.
 */
export const CONTINUE_PATH = "/web/continue";

/**
 * Whether a form's post came from a page of `origin`, this service's own: its `Origin` is that one, or none (`null`)
 * with the browser saying it is the same origin's (`sec-fetch-site`, which no page can set).
 */
export function fromHere(request: Request, origin: string): boolean {
  const sent = request.headers.get("origin");
  if (sent === origin) return true;
  return (sent === null || sent === "null") && request.headers.get("sec-fetch-site") === "same-origin";
}

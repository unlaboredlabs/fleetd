// The OAuth side of MCP's authorization spec, as a client: the package's (fleetd/hub/mcp_oauth/flow, which
// the hub's hub/mcp_oauth/oauth.ts runs over its own fetch). Where a server signs in, dynamic client
// registration, PKCE (S256), and the token endpoint's two grants, with the hub's rules and words.
//
// What changes in the service: the flow's way out (`Net`) is the artifacts area's guarded fetch
// (src/artifacts/fetch.ts), since a team types the addresses and the service is shared by many. Private,
// loopback, link-local and metadata addresses are refused after DNS and on every redirect, redirects stay within the
// first origin, a call has 20 s and an answer 1 MiB. The hub's "http to this machine or a tailnet" stays as a rule of
// the scheme (`secure`), and the guard refuses those addresses anyway.
import * as flow from "fleetd/hub/mcp_oauth/flow";
import type { Client, Discovered, Net, Registered, Tokens } from "fleetd/hub/mcp_oauth/flow";
import type { Service } from "../area.ts";
import { FetchRefused, guardedFetch } from "../artifacts/fetch.ts";
import { builtFrom } from "../plugs/frame.ts";

export { authorizeUrl, type Client, type Discovered, hostOf, pkce, PROTOCOL_VERSION, type Registered, secure, state, TIMEOUT_MS, TokenError, tokenAuthFor, type Tokens } from "fleetd/hub/mcp_oauth/flow";

const BODY_MAX = 1024 * 1024;
/** Statuses whose answer has no body (a Response refuses one). */
const NO_BODY = new Set([101, 204, 205, 304]);

/** Why a call never got an answer, in the service's words: the flow puts them after "can't be reached: ". */
const describe = (e: unknown) => {
  if (e instanceof FetchRefused && e.reason === "address") return "its address is a private one, which fleetd doesn't call";
  if (e instanceof FetchRefused && e.reason === "redirect") return "it redirected elsewhere";
  if (e instanceof FetchRefused && e.reason === "too_large") return `it answered with more than ${BODY_MAX} bytes`;
  if (e instanceof FetchRefused && e.reason === "timeout") return "it didn't answer in time";
  return e instanceof Error ? e.message : String(e);
};

/** The flow's way out for one team: each call guarded, following redirects only within its first origin. */
export function net(service: Service, team: string): Net {
  const { version } = builtFrom();
  return {
    version,
    async http(url, init = {}) {
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      let out: Awaited<ReturnType<typeof guardedFetch>>;
      try {
        out = await guardedFetch(service, url, {
          team,
          ...(init.method === undefined ? {} : { method: init.method }),
          headers: { ...headers, "user-agent": `fleetd/${version}` },
          ...(typeof init.body === "string" ? { body: init.body } : {}),
          redirect: "same-origin",
          timeoutMs: flow.TIMEOUT_MS,
          maxBytes: BODY_MAX,
        });
      } catch (e) {
        throw new Error(describe(e));
      }
      if (out.status < 200 || out.status > 599) throw new Error(`it answered HTTP ${out.status}`);
      return new Response(NO_BODY.has(out.status) ? null : out.body, { status: out.status, headers: out.headers });
    },
  };
}

/** Whether the server at `url` asks for OAuth sign-in: a 401 with a Bearer challenge, or protected resource metadata. */
export const offersSignIn = (service: Service, team: string, url: string, sse: boolean): Promise<boolean> => flow.offersSignIn(url, sse, net(service, team));

/** Where the MCP server at `url` signs in. An `sse` server is knocked on with a GET, as its stream opens. */
export const discover = (service: Service, team: string, url: string, sse: boolean): Promise<Discovered> => flow.discover(url, sse, net(service, team));

/** Registers fleetd as a client of the service for `redirect` (RFC 7591), a public one unless the service insists. */
export const register = (service: Service, team: string, d: Discovered, redirect: string): Promise<Registered> => flow.register(d, redirect, net(service, team));

/** One call to the token endpoint: `form` is the grant's fields; the client and the resource are added. */
export const token = (service: Service, team: string, endpoint: string, client: Client, resource: string, form: [string, string][]): Promise<Tokens> =>
  flow.token(endpoint, client, resource, form, net(service, team));

/** Revokes `tok` where the service offers it (RFC 7009); whether it said yes. */
export const revoke = (service: Service, team: string, endpoint: string, client: Client, tok: string, hint: string): Promise<boolean> =>
  flow.revoke(endpoint, client, tok, hint, net(service, team));

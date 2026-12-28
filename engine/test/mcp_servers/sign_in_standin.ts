// A sign-in service on loopback for the MCP servers' tests, as an OAuth MCP server's: discovery, dynamic registration,
// PKCE and rotating refresh tokens. Its tokens are made up (`acc-<n>`, `ref-<n>`).
export type SignInService = {
  url: string;
  stop(): void;
  refreshes: number;
  failNextRefresh?: boolean;
  /** The refresh tokens good now, one per sign-in; the newest issued. */
  good: Set<string>;
  current: string;
  revoked: string[];
  registered: number;
  delayMs: number;
  /** How long an access token it issues lasts, in seconds. */
  lifetime: number;
  /** Set, the next refresh calls it and answers once it settles: a service that answers slowly, held by the test. */
  hold?: () => Promise<void>;
  /** The codes anyone tried to trade for tokens, so far. */
  traded: number;
  /** Whether a browser is at its sign-in page, and where it sends one whose person allowed the access there, or cancelled. */
  is(url: URL): boolean;
  allow(address: string, cancels: boolean): string;
};
export function signInService(): SignInService {
  const s: SignInService = {
    url: "",
    stop: () => {},
    refreshes: 0,
    good: new Set(),
    current: "",
    revoked: [],
    registered: 0,
    delayMs: 0,
    lifetime: 3600,
    traded: 0,
    is: (url) => url.origin === s.url && url.pathname === "/authorize",
    allow(address, cancels) {
      const q = new URL(address).searchParams;
      const back = new URL(q.get("redirect_uri") ?? "");
      back.searchParams.set("state", q.get("state") ?? "");
      if (cancels) back.searchParams.set("error", "access_denied");
      else back.searchParams.set("code", "good");
      return back.href;
    },
  };
  let n = 0;
  const issue = (used?: string) => {
    n++;
    if (used !== undefined) s.good.delete(used);
    s.current = `ref-${n}`;
    s.good.add(s.current);
    return Response.json({ access_token: `acc-${n}`, refresh_token: s.current, token_type: "Bearer", expires_in: s.lifetime });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = s.url;
      if (url.pathname.endsWith("/mcp")) return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` } });
      if (url.pathname === "/.well-known/oauth-protected-resource") return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          revocation_endpoint: `${base}/revoke`,
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register") {
        s.registered++;
        return Response.json({ client_id: "fleetd-client" });
      }
      if (url.pathname === "/revoke") {
        s.revoked.push(new URLSearchParams(await req.text()).get("token") ?? "");
        return new Response("");
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "authorization_code") {
          s.traded++;
          return form.get("code") === "good" && form.get("code_verifier") ? issue() : Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        s.refreshes++;
        if (s.failNextRefresh) {
          s.failNextRefresh = false;
          return new Response("", { status: 503 });
        }
        const hold = s.hold;
        s.hold = undefined;
        await hold?.();
        await Bun.sleep(s.delayMs);
        // A refresh token is good once: a second use is what a lost race looks like, and ends the sign-in.
        const used = form.get("refresh_token") ?? "";
        if (!s.good.has(used)) return Response.json({ error: "invalid_grant", error_description: "refresh token reused" }, { status: 400 });
        return issue(used);
      }
      return new Response("", { status: 404 });
    },
  });
  s.url = `http://127.0.0.1:${server.port}`;
  s.stop = () => server.stop(true);
  return s;
}


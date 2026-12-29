// A stand-in for GitHub on a loopback port: the API and web calls the GitHub area makes, enough to be fleetd's one App
// (`app`, what the service would be given), read an installation of it, mint its tokens, connect a person, say which
// installations their token reaches and whether they own an organization, and revoke them. It checks what GitHub
// checks (the App's JWT against its key, a code used once, PKCE's verifier, the client's secret), and records every
// request so a test can see what was asked, and that no token went anywhere else.
import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import type { SQL } from "bun";
import type { AppConfig } from "../../src/github/app.ts";
import { BASE_DOMAIN, mcpClient, personKey, type TestDb } from "../harness.ts";

export type Asked = { method: string; path: string; authorization: string | null; body: string };

/** An installation of the App: on a user's account (`accountId` its user id) or an organization's. */
/** `permissions`: what its account granted the App (default `GRANTED`); `takesNew` false: a repository made there isn't
 * added to its chosen ones; `policy`: the account's own refusal of a new repository (an organization's setting). */
type Install = { id: number; account: string; type?: "User" | "Organization"; accountId?: number; all: boolean; repos: string[]; refused?: boolean; suspended?: boolean; permissions?: Record<string, string>; takesNew?: boolean; policy?: string };

/** What an installation grants unless it says otherwise. */
export const GRANTED: Record<string, string> = { contents: "write", metadata: "read" };

/** A repository made through the stand-in: how it was asked for, and with whose token. */
export type Made = { full: string; private: boolean; autoInit: boolean; description?: string; token: string };

export type StandIn = {
  readonly url: string;
  readonly asked: Asked[];
  /** fleetd's App, as the service's environment would give it. */
  readonly app: AppConfig;
  /** The App's installations, every team's. */
  installs: Install[];
  /** The installations each login's token reaches (`/user/installations`). */
  readonly reachable: Map<string, number[]>;
  /** Each organization's owners, and its other members, by login; `open`: those whose membership is public (the rest
   * are concealed, as GitHub makes a new member). */
  readonly orgs: Map<string, { admins: string[]; members: string[]; open?: string[] }>;
  /** GitHub shows every token an organization's public members only, whatever the installation was granted. */
  publicOnly?: boolean;
  /** GitHub's user id of a login: 7 unless set here. */
  readonly userIds: Map<string, number>;
  /** What `GET /orgs/{org}/members` answers instead of the list, while set: a refusal, a rate limit, another shape. */
  membersAnswer?: { status: number; headers?: Record<string, string>; body?: unknown };
  /** The same for one user's membership alone (`GET /orgs/{org}/members/{username}`). */
  membersOneAnswer?: { status: number; headers?: Record<string, string>; body?: unknown };
  /** A webhook delivery's signature header for `body`, under the App's webhook secret. */
  sign(body: string): string;
  /** Makes a code GitHub's sign-in would hand back for `login`, bound to the PKCE verifier; without one, the code of
   * the sign-in GitHub opens itself right after an install, which has no challenge. */
  signInCode(login: string, verifier?: string): string;
  /** The same, for a sign-in GitHub's authorise page began with `challenge` (S256) and `redirect`, which the trade must name. */
  signInChallenge(login: string, challenge: string, redirect: string): string;
  /** When each repository (`owner/name`) was last pushed to, for `/installation/repositories`. */
  readonly pushed: Map<string, string>;
  /** The tokens minted so far, by installation. */
  readonly minted: Map<number, string[]>;
  /** The repositories (names, no owner) each minted token was limited to; a token missing here reaches all its installation does. */
  readonly scoped: Map<string, string[]>;
  /** People's access tokens still granted: a refresh ends the one before, as GitHub does, and those narrowed from it. */
  readonly granted: Set<string>;
  /** Tokens made from a person's with `/applications/{client_id}/token/scoped`: from which, for what. */
  readonly scopedUser: Map<string, { parent: string; target: string; repositories: string[]; permissions: Record<string, string> }>;
  /** Set, the next scoped token GitHub makes is wider than asked (all repositories, and Administration). */
  scopeWider?: boolean;
  /** The next answers, whatever is asked: a status and headers each (a 503, a rate limit). */
  failNext: { status: number; headers?: Record<string, string>; body?: unknown }[];
  /** Refreshes asked for, used or not. */
  refreshed: number;
  /** Refresh tokens GitHub refused as dead: each one spent twice. */
  readonly respent: number;
  /** Grants deleted (`DELETE /applications/{client_id}/grant`): each ended every token of its account. */
  grantsDeleted: number;
  /** Set, the next refresh calls it once the refresh token is rotated and answers when it settles: GitHub slow. */
  holdRefresh?: () => Promise<void>;
  /** Set, the next list of an installation's repositories is answered, as it was when asked, once this ends. */
  holdRepos?: () => Promise<void>;
  /** What the App asks for (`GET /app`): `GRANTED` unless set. */
  appPermissions: Record<string, string>;
  /** The permissions each minted installation token holds. */
  readonly tokenPermissions: Map<string, Record<string, string>>;
  /** Installation tokens revoked (`DELETE /installation/token`). */
  readonly revoked: Set<string>;
  /** Repositories made (`POST /orgs/{org}/repos`, `POST /user/repos`). */
  readonly made: Made[];
  /** When minted installation tokens end (GitHub's `expires_at`). */
  tokenEndsMs: () => number;
  /** Answers a GraphQL query on a repository other than acme/web: a test's own PRs (`data` as GitHub sends it). */
  graphql?: (query: string, variables: Record<string, unknown>) => unknown;
  /** Answers a call the stand-in doesn't know, before its 404: a test's own repositories and PRs. */
  extra?: (request: Request, url: URL) => Response | undefined | Promise<Response | undefined>;
  stop(): void;
};

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
export const challengeOf = (verifier: string) => b64url(createHash("sha256").update(verifier).digest());

/**
 * `lenient`: any sign-in code signs in (as "suite"), for a suite that can't have GitHub's codes; the tests
 * here use the strict one.
 */
export function standIn(options: { lenient?: boolean } = {}): StandIn {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const publicKey = createPublicKey(privateKey);
  const app = { id: 4242, slug: "fleetd-dev", client_id: "Iv1.standin", client_secret: `secret_${randomBytes(8).toString("hex")}`, webhook_secret: `hook_${randomBytes(12).toString("hex")}` };
  const signIns = new Map<string, { login: string; challenge?: string; redirect?: string }>();
  const installTokens = new Map<string, number>();
  const userTokens = new Map<string, string>();
  /** Live refresh tokens, by the login they renew. */
  const refreshes = new Map<string, string>();
  /** The access token each live refresh token came with: a refresh ends it. */
  const accessOf = new Map<string, string>();

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  /** The App's JWT, checked as GitHub does: signed with the App's key, for its id, not ended. */
  const appJwt = (authorization: string | null) => {
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    const [head, claims, signature] = token.split(".");
    if (!head || !claims || !signature) return false;
    if (!verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature, "base64url"))) return false;
    const c = JSON.parse(Buffer.from(claims, "base64url").toString()) as { iss: string };
    return c.iss === String(app.id);
  };
  const installOf = (authorization: string | null) => installTokens.get(authorization?.replace(/^Bearer /, "") ?? "");
  const userOf = (authorization: string | null) => userTokens.get(authorization?.replace(/^Bearer /, "") ?? "");
  const idOf = (login: string) => s.userIds.get(login) ?? 7;

  const s: StandIn = {
    url: "",
    asked: [],
    app: { appId: app.id, slug: app.slug, clientId: app.client_id, clientSecret: app.client_secret, pem, webhookSecret: app.webhook_secret },
    installs: [],
    reachable: new Map(),
    orgs: new Map(),
    userIds: new Map(),
    pushed: new Map(),
    sign: (body) => `sha256=${createHmac("sha256", app.webhook_secret).update(body).digest("hex")}`,
    minted: new Map(),
    scoped: new Map(),
    appPermissions: { ...GRANTED },
    tokenPermissions: new Map(),
    revoked: new Set(),
    made: [],
    granted: new Set(),
    scopedUser: new Map(),
    failNext: [],
    refreshed: 0,
    respent: 0,
    grantsDeleted: 0,
    tokenEndsMs: () => Date.UTC(2031, 4, 6, 9, 0, 0),
    signInCode(login, verifier) {
      const code = `s${randomBytes(6).toString("hex")}`;
      signIns.set(code, verifier === undefined ? { login } : { login, challenge: challengeOf(verifier) });
      return code;
    },
    signInChallenge(login, challenge, redirect) {
      const code = `s${randomBytes(6).toString("hex")}`;
      signIns.set(code, { login, challenge, redirect });
      return code;
    },
    stop: () => server.stop(true),
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      const body = await request.text();
      const authorization = request.headers.get("authorization");
      s.asked.push({ method: request.method, path: `${path}${url.search}`, authorization, body });
      const fail = s.failNext.shift();
      if (fail) return json(fail.body ?? { message: "stand-in failure" }, fail.status, fail.headers);

      if (path === "/app" && request.method === "GET") return appJwt(authorization) ? json({ id: app.id, slug: app.slug, permissions: s.appPermissions }) : json({ message: "A JSON web token could not be decoded" }, 401);
      let m = /^\/app\/installations\/(\d+)$/.exec(path);
      if (m && request.method === "GET") {
        if (!appJwt(authorization)) return json({ message: "A JSON web token could not be decoded" }, 401);
        const i = s.installs.find((x) => x.id === Number(m?.[1]));
        if (!i) return json({ message: "Not Found" }, 404);
        const type = i.type ?? "Organization";
        return json({ id: i.id, account: { login: i.account, type, id: i.accountId ?? 1000 + i.id }, repository_selection: i.all ? "all" : "selected", permissions: i.permissions ?? GRANTED, suspended_at: i.suspended ? "2031-05-01T00:00:00Z" : null });
      }
      m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
      if (m && request.method === "GET") {
        // As GitHub: the App's installation that reaches the repository, by the App's JWT.
        if (!appJwt(authorization)) return json({ message: "A JSON web token could not be decoded" }, 401);
        const [owner, name] = [m[1] as string, m[2] as string];
        const i = s.installs.find((x) => x.account.toLowerCase() === owner.toLowerCase() && (x.all || x.repos.some((r) => r.toLowerCase() === `${owner}/${name}`.toLowerCase())));
        if (!i) return json({ message: "Not Found" }, 404);
        return json({ id: i.id, account: { login: i.account, type: i.type ?? "Organization", id: i.accountId ?? 1000 + i.id }, repository_selection: i.all ? "all" : "selected" });
      }
      if (path === "/user/installations" && request.method === "GET") {
        const login = userOf(authorization);
        if (!login) return json({ message: "Bad credentials" }, 401);
        const ids = s.reachable.get(login) ?? [];
        const listed = s.installs.filter((i) => ids.includes(i.id)).map((i) => ({ id: i.id, account: { login: i.account, id: i.accountId ?? 1000 + i.id, type: i.type ?? "Organization" } }));
        return json({ total_count: listed.length, installations: listed });
      }
      m = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(path);
      if (m && request.method === "GET") {
        const login = userOf(authorization);
        if (!login) return json({ message: "Bad credentials" }, 401);
        const org = s.orgs.get(decodeURIComponent(m[1] ?? ""));
        if (org?.admins.includes(login)) return json({ state: "active", role: "admin" });
        if (org?.members.includes(login)) return json({ state: "active", role: "member" });
        return json({ message: "Not Found" }, 404);
      }
      m = /^\/orgs\/([^/]+)\/(members|public_members)$/.exec(path);
      if (m && request.method === "GET") {
        // As GitHub: an installation's token lists its organization's members, the owners with `role=admin`; one
        // without the organization permission members is shown the public ones only, as `public_members` shows anyone.
        const token = authorization?.replace(/^Bearer /, "") ?? "";
        const org = decodeURIComponent(m[1] ?? "");
        const install = s.installs.find((i) => i.id === installTokens.get(token) && i.account.toLowerCase() === org.toLowerCase());
        if (!install) return json({ message: "Not Found" }, 404);
        if (s.membersAnswer) return json(s.membersAnswer.body ?? { message: "stand-in failure" }, s.membersAnswer.status, s.membersAnswer.headers);
        const people: { admins: string[]; members: string[]; open?: string[] } = s.orgs.get(install.account) ?? { admins: [], members: [] };
        const role = m[2] === "public_members" ? "all" : (url.searchParams.get("role") ?? "all");
        const all = role === "admin" ? people.admins : role === "member" ? people.members : [...people.admins, ...people.members];
        const logins = m[2] === "public_members" || s.publicOnly || s.tokenPermissions.get(token)?.members === undefined ? all.filter((login) => people.open?.includes(login)) : all;
        const [page, per] = [Number(url.searchParams.get("page") ?? "1"), Number(url.searchParams.get("per_page") ?? "30")];
        return json(logins.slice((page - 1) * per, page * per).map((login) => ({ login, id: idOf(login), type: "User" })));
      }
      m = /^\/orgs\/([^/]+)\/members\/([^/]+)$/.exec(path);
      if (m && request.method === "GET") {
        // As GitHub: one user's membership, 204 or 404 to a requester it shows concealed members to, and to any other
        // a redirect to the public members' answer.
        const token = authorization?.replace(/^Bearer /, "") ?? "";
        const org = decodeURIComponent(m[1] ?? "");
        const install = s.installs.find((i) => i.id === installTokens.get(token) && i.account.toLowerCase() === org.toLowerCase());
        if (!install) return json({ message: "Not Found" }, 404);
        const fails = s.membersAnswer ?? s.membersOneAnswer;
        if (fails) return json(fails.body ?? { message: "stand-in failure" }, fails.status, fails.headers);
        if (s.publicOnly || s.tokenPermissions.get(token)?.members === undefined) return new Response(null, { status: 302, headers: { location: `${url.origin}/orgs/${m[1]}/public_members/${m[2]}` } });
        const people = s.orgs.get(install.account) ?? { admins: [], members: [] };
        return new Response(null, { status: [...people.admins, ...people.members].includes(decodeURIComponent(m[2] ?? "")) ? 204 : 404 });
      }
      m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
      if (m && request.method === "POST") {
        if (!appJwt(authorization)) return json({ message: "A JSON web token could not be decoded" }, 401);
        const install = s.installs.find((i) => i.id === Number(m?.[1]));
        if (!install) return json({ message: "Not Found" }, 404);
        if (install.refused || install.suspended) return json({ message: "This installation has been suspended" }, 403);
        // As GitHub: `repositories` limits the token to those, each one the installation must reach.
        const parsed = body ? (JSON.parse(body) as { repositories?: string[]; permissions?: Record<string, string> }) : {};
        const asked = parsed.repositories;
        const owned = (name: string) => install.all || install.repos.some((r) => r.toLowerCase() === `${install.account}/${name}`.toLowerCase());
        if (asked && !asked.every(owned)) return json({ message: "There is at least one repository that does not exist or is not accessible to the parent installation." }, 422);
        // As GitHub: `permissions` asks for fewer than the installation grants, never more.
        const granted = install.permissions ?? GRANTED;
        if (parsed.permissions && Object.entries(parsed.permissions).some(([k, v]) => granted[k] === undefined || (v === "write" && granted[k] !== "write"))) {
          return json({ message: "The permissions requested are not granted to this installation." }, 422);
        }
        const token = `ghs_${app.id}_header.${randomBytes(12).toString("base64url")}.sig-nature`;
        installTokens.set(token, install.id);
        if (asked) s.scoped.set(token, asked);
        s.tokenPermissions.set(token, parsed.permissions ?? granted);
        s.minted.set(install.id, [...(s.minted.get(install.id) ?? []), token]);
        return json({ token, expires_at: new Date(s.tokenEndsMs()).toISOString(), permissions: parsed.permissions ?? granted }, 201);
      }
      if (path === "/installation/token" && request.method === "DELETE") {
        const token = authorization?.replace(/^Bearer /, "") ?? "";
        if (!installTokens.delete(token)) return json({ message: "Bad credentials" }, 401);
        s.revoked.add(token);
        return new Response(null, { status: 204 });
      }
      m = /^\/orgs\/([^/]+)\/repos$/.exec(path);
      if ((m && request.method === "POST") || (path === "/user/repos" && request.method === "POST")) {
        const token = authorization?.replace(/^Bearer /, "") ?? "";
        // An organization's: an installation token of the App there. A person's own: their own token, through the App installed on their account.
        const install = m ? s.installs.find((i) => i.id === installTokens.get(token) && i.account.toLowerCase() === decodeURIComponent(m?.[1] ?? "").toLowerCase()) : s.installs.find((i) => i.account === userOf(authorization));
        if (!install) return json({ message: m ? "Bad credentials" : "Requires authentication" }, 401);
        const can = (m ? s.tokenPermissions.get(token) : install.permissions ?? GRANTED)?.administration === "write";
        if (!can) return json({ message: "Resource not accessible by integration" }, 403);
        // As GitHub: an organization's policy refuses with its 422, the reason in `errors`.
        if (install.policy) return json({ message: "Repository creation failed.", errors: [{ resource: "Repository", code: "custom", field: "visibility", message: install.policy }] }, 422);
        const ask = JSON.parse(body) as { name: string; private?: boolean; auto_init?: boolean; description?: string };
        const full = `${install.account}/${ask.name}`;
        if (install.repos.some((r) => r.toLowerCase() === full.toLowerCase()) || s.made.some((r) => r.full.toLowerCase() === full.toLowerCase())) {
          return json({ message: "Repository creation failed.", errors: [{ resource: "Repository", code: "custom", field: "name", message: "name already exists on this account" }] }, 422);
        }
        s.made.push({ full, private: ask.private === true, autoInit: ask.auto_init === true, ...(ask.description !== undefined ? { description: ask.description } : {}), token });
        if (install.takesNew !== false) install.repos.push(full);
        return json({ full_name: full, html_url: `https://github.com/${full}`, private: ask.private === true, default_branch: "main" }, 201);
      }
      if (path === "/installation/repositories" && request.method === "GET") {
        const install = s.installs.find((i) => i.id === installOf(authorization));
        if (!install) return json({ message: "Bad credentials" }, 401);
        const page = Number(url.searchParams.get("page") ?? "1");
        const only = s.scoped.get(authorization?.replace(/^Bearer /, "") ?? "")?.map((n) => `${install.account}/${n}`.toLowerCase());
        const repos = install.repos.filter((r) => !only || only.includes(r.toLowerCase())).slice((page - 1) * 100, page * 100);
        const shown = repos.map((full_name) => ({ full_name, private: full_name.endsWith("-private"), default_branch: "main", clone_url: `https://github.com/${full_name}.git`, pushed_at: s.pushed.get(full_name) ?? null }));
        const total_count = only ? install.repos.filter((r) => only.includes(r.toLowerCase())).length : install.repos.length;
        const hold = s.holdRepos;
        s.holdRepos = undefined;
        await hold?.();
        return json({ total_count, repositories: shown });
      }
      if (path === "/login/oauth/access_token" && request.method === "POST") {
        const form = new URLSearchParams(body);
        if (form.get("client_id") !== app.client_id || form.get("client_secret") !== app.client_secret) return json({ error: "incorrect_client_credentials", error_description: "The client_id and/or client_secret passed are incorrect." });
        if (form.get("grant_type") === "refresh_token") {
          // GitHub rotates the refresh token: the one used is dead from then on.
          const login = refreshes.get(form.get("refresh_token") ?? "");
          s.refreshed++;
          if (login === undefined) {
            (s as { respent: number }).respent++;
            return json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
          }
          refreshes.delete(form.get("refresh_token") ?? "");
          // As GitHub: "that refresh token and the old user access token will no longer work".
          const ended = accessOf.get(form.get("refresh_token") ?? "");
          accessOf.delete(form.get("refresh_token") ?? "");
          // A token narrowed from it ends with it: the safe reading of GitHub's docs, which don't say.
          for (const t of [ended, ...[...s.scopedUser].filter(([, v]) => v.parent === ended).map(([t]) => t)]) {
            if (t === undefined || ended === undefined) continue;
            userTokens.delete(t);
            s.granted.delete(t);
          }
          const access = `ghu_${randomBytes(12).toString("hex")}`;
          const refresh = `ghr_${randomBytes(12).toString("hex")}`;
          userTokens.set(access, login);
          refreshes.set(refresh, login);
          accessOf.set(refresh, access);
          s.granted.add(access);
          const hold = s.holdRefresh;
          s.holdRefresh = undefined;
          await hold?.();
          return json({ access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600, token_type: "bearer" });
        }
        const sentVerifier = form.get("code_verifier");
        const signIn = signIns.get(form.get("code") ?? "") ?? (options.lenient ? { login: "suite", ...(sentVerifier === null ? {} : { challenge: challengeOf(sentVerifier) }) } : undefined);
        // A sign-in begun with a challenge trades only with its verifier; one begun without, only without.
        const matches = signIn?.challenge === undefined ? sentVerifier === null : sentVerifier !== null && challengeOf(sentVerifier) === signIn.challenge;
        if (!signIn || !matches) return json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
        if (signIn.redirect !== undefined && form.get("redirect_uri") !== signIn.redirect) return json({ error: "redirect_uri_mismatch", error_description: "The redirect_uri MUST match the registered callback URL for this application." });
        signIns.delete(form.get("code") ?? "");
        const access = `ghu_${randomBytes(12).toString("hex")}`;
        userTokens.set(access, signIn.login);
        s.granted.add(access);
        const refresh = `ghr_${randomBytes(12).toString("hex")}`;
        refreshes.set(refresh, signIn.login);
        accessOf.set(refresh, access);
        return json({ access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600, token_type: "bearer" });
      }
      if (path === "/user" && request.method === "GET") {
        const login = userOf(authorization);
        return login ? json({ login, id: idOf(login) }) : json({ message: "Bad credentials" }, 401);
      }
      const basic = `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`;
      if (path === `/applications/${app.client_id}/token/scoped` && request.method === "POST") {
        if (authorization !== basic) return json({ message: "Requires authentication" }, 401);
        const ask = JSON.parse(body) as { access_token: string; target: string; repositories: string[]; permissions: Record<string, string> };
        // As GitHub: only a live token of the App's people; the new one is the person's, narrowed.
        const login = userTokens.get(ask.access_token);
        if (!login || !s.granted.has(ask.access_token)) return json({ message: "Not Found" }, 404);
        const token = `ghu_${randomBytes(12).toString("hex")}`;
        userTokens.set(token, login);
        s.granted.add(token);
        s.scopedUser.set(token, { parent: ask.access_token, target: ask.target, repositories: ask.repositories, permissions: ask.permissions });
        const wider = s.scopeWider === true;
        s.scopeWider = undefined;
        return json({ token, expires_at: null, installation: { permissions: wider ? { ...ask.permissions, administration: "write" } : ask.permissions, repository_selection: wider ? "all" : "selected" } });
      }
      if (path === `/applications/${app.client_id}/token` && request.method === "DELETE") {
        if (authorization !== basic) return json({ message: "Requires authentication" }, 401);
        if (!s.granted.delete((JSON.parse(body) as { access_token: string }).access_token)) return json({ message: "Not Found" }, 404);
        return new Response(null, { status: 204 });
      }
      if (path === `/applications/${app.client_id}/token` && request.method === "POST") {
        // GitHub's check of a token: 404 for one it no longer takes.
        if (authorization !== basic) return json({ message: "Requires authentication" }, 401);
        const token = (JSON.parse(body) as { access_token: string }).access_token;
        const login = userTokens.get(token);
        if (!login || !s.granted.has(token)) return json({ message: "Not Found" }, 404);
        return json({ token, user: { login, id: idOf(login) } });
      }
      m = /^\/applications\/([^/]+)\/grant$/.exec(path);
      if (m && request.method === "DELETE") {
        if (authorization !== `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`) return json({ message: "Requires authentication" }, 401);
        const token = (JSON.parse(body) as { access_token: string }).access_token;
        const login = userTokens.get(token);
        if (!login || !s.granted.has(token)) return json({ message: "Not Found" }, 404);
        // As GitHub: deleting the grant ends every token of that account for the App, refresh tokens too, whoever holds them.
        for (const [t, l] of userTokens) if (l === login) s.granted.delete(t);
        for (const [r, l] of refreshes) if (l === login) refreshes.delete(r);
        s.grantsDeleted++;
        return new Response(null, { status: 204 });
      }
      // An answer of 4 KiB, with its length said, and one streamed without.
      if (path === "/big") return json("x".repeat(4096));
      if (path === "/big-stream") {
        const chunk = new TextEncoder().encode("y".repeat(1024));
        let sent = 0;
        const stream = new ReadableStream({ pull: (c) => void (sent++ < 4 ? c.enqueue(chunk) : c.close()) });
        return new Response(stream, { headers: { "content-type": "application/json" } });
      }
      if (path === "/graphql" && request.method === "POST") {
        const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
        const own = variables.name !== "web" ? await s.graphql?.(query, variables) : undefined;
        if (own !== undefined) return json(own);
        if (variables.name !== "web") return json({ data: { repository: null }, errors: [{ message: "Could not resolve to a Repository with the name 'acme/nope'." }] });
        const pull = { number: 5, title: "Ship it", state: "OPEN", isDraft: false, author: { login: "ada" }, headRefName: "fleetd/T1-ship", headRefOid: "abc123", createdAt: "2031-05-01T00:00:00Z", updatedAt: "2031-05-02T00:00:00Z", mergedAt: null, closedAt: null, reviewDecision: "REVIEW_REQUIRED", url: "https://github.com/acme/web/pull/5" };
        const commits = { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/1", startedAt: null, completedAt: null }] } } } }] };
        if (query.includes("pullRequest(number")) {
          return json({ data: { repository: { pullRequest: { ...pull, body: "Why", baseRefName: "main", additions: 3, deletions: 1, changedFiles: 1, mergeCommit: null, commits, reviews: { nodes: [{ author: { login: "bo" }, state: "APPROVED", body: "ok", submittedAt: "2031-05-02T00:00:00Z", commit: { oid: "abc123" } }] } } } } });
        }
        return json({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...pull, ...(query.includes("[OPEN]") ? { commits } : {}) }] } } } });
      }
      if (path === "/repos/acme/web/pulls/5/files" && request.method === "GET") return json([{ filename: "a.ts", status: "modified", additions: 3, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }]);
      if (path === "/repos/acme/web/pulls/5" && request.headers.get("accept") === "application/vnd.github.diff") return new Response("diff --git a/a.ts b/a.ts\n", { headers: { "content-type": "text/plain" } });
      if (path === "/repos/acme/web/commits/abc123/check-runs") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const runs = Array.from({ length: page === 1 ? 100 : 30 }, (_, i) => ({ id: (page - 1) * 100 + i }));
        const next: Record<string, string> = page === 1 ? { link: `<${s.url}/repos/acme/web/commits/abc123/check-runs?per_page=100&page=2>; rel="next", <x>; rel="last"` } : {};
        return json({ total_count: 130, check_runs: runs }, 200, next);
      }
      if (path === "/repos/acme/web/statuses/abc123" && request.method === "POST") {
        // As GitHub: a token made with fewer permissions sets a commit status only with `statuses: write`.
        const bearer = authorization?.replace(/^Bearer /, "") ?? "";
        const may = s.tokenPermissions.get(bearer) ?? s.scopedUser.get(bearer)?.permissions;
        return may && may.statuses !== "write" ? json({ message: "Resource not accessible by integration" }, 403) : json({ id: 1 }, 201);
      }
      if (path === "/repos/acme/web/pulls/5/merge" && request.method === "PUT") return json({ sha: "def456", merged: true });
      const extra = await s.extra?.(request, url);
      if (extra) return extra;
      return json({ message: "Not Found" }, 404);
    },
  });
  (s as { url: string }).url = `http://127.0.0.1:${server.port}`;
  return s;
}

/**
 * Binds an installation to a team as the install flow does once GitHub has confirmed it (test/github/install.test.ts
 * proves that flow), for tests of what stands on a bound one. Read at its first use.
 */
export async function bound(admin: SQL, team: string, i: { id: number; account: string; type?: "User" | "Organization" }, person = "P1"): Promise<void> {
  await admin`insert into github_installations (team_id, installation_id, account, account_type, all_repos, repos, repository_count, suspended, bound_by, bound_ms)
    values (${team}, ${i.id}, ${i.account}, ${i.type ?? "Organization"}, false, '[]'::jsonb, 0, false, ${person}, 0)`;
  await admin`insert into github_install_teams (installation_id, team_id) values (${i.id}, ${team})`;
}

export function deliverWebhook(port: number, event: string, payload: unknown, sign: string | ((body: string) => string)): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`http://127.0.0.1:${port}/github/webhook`, {
    method: "POST",
    headers: { host: `accounts.${BASE_DOMAIN}`, "x-github-event": event, "x-hub-signature-256": typeof sign === "function" ? sign(body) : sign, "content-type": "application/json" },
    body,
  });
}

export async function githubPerson(
  db: TestDb,
  ports: number[],
  teamId: string,
  teamName: string,
  personId: string,
  opts: { name?: string; role?: "owner" | "admin" | "member"; createdMs?: number } = {},
) {
  const secret = await personKey(db, teamId, opts.name ?? personId, personId, { role: opts.role ?? "owner", grant: "admin", createdMs: opts.createdMs ?? 0 });
  return { client: await mcpClient(ports, teamName, secret), secret };
}

// Stand-ins for GitCafe and Origin as fleetd's own app meets them, each an HTTP server of its own: the calls fleetd's
// app makes with its key (an installation's read, a token for it, their end), the list of an installation's repos,
// and what each host signs for fleetd (Origin's install receipts and webhooks, GitCafe's sign-in and webhooks). Every
// key here is made when the stand-in is: none is a real one, and none is written anywhere.
//
// They answer as the real hosts do, refusals included: GitCafe says one and the same 403 for an
// installation that is gone, one it never had and a key it doesn't take, and Origin refuses a token for an installation
// that is gone as it does a wrong key. What a host changes, changes in src/hosts/{gitcafe,origin}_facts.ts and fleetd's
// kits, and then here.
import { createHash, createHmac, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { b64url, jwt } from "fleetd/hub/host_apps/sign";
import { HOSTS } from "fleetd/shared/git_host";
import type { AppConfig } from "../../src/hosts/deps.ts";

export type Install = {
  id: string;
  /** The organization (GitCafe) or namespace (Origin) it is on. */
  account: string;
  appId: string;
  /** `mirror`: the repo only mirrors one on GitHub. */
  repos: { id: string; name: string; mirror?: true }[];
  scopes: string[];
  gone?: boolean;
  paused?: boolean;
};

/** A token a stand-in made: what it was asked for, and whether it still works there. */
export type Made = { token: string; installation: string; scopes: string[]; repoIds?: string[]; expiresMs: number; ended: boolean };

type Claims = Record<string, unknown>;

/** The claims of a compact JWT `key` signed with `alg`; undefined for any other. */
function claimsOf(token: string, key: KeyObject, alg: "ES256" | "EdDSA"): { header: Claims; claims: Claims } | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Claims;
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Claims;
    if (header.alg !== alg) return undefined;
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2]!, "base64url");
    const ok = alg === "ES256" ? verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature) : verify(null, data, key, signature);
    return ok ? { header, claims } : undefined;
  } catch {
    return undefined;
  }
}

const jwkOf = (key: KeyObject, kid: string) => ({ ...((key.type === "private" ? createPublicKey(key) : key).export({ format: "jwk" }) as Record<string, unknown>), kid });
const json = (status: number, body: unknown) => Response.json(body, { status });
/** A refusal as GitCafe words one (RFC 9457). */
const problem = (status: number, detail: string, kind = "refused", title = "Refused") =>
  new Response(JSON.stringify({ type: `https://cafe.sh/errors/${kind}`, title, status, detail }), { status, headers: { "content-type": "application/problem+json" } });
/** GitCafe's one answer to a call signed with the app's key that it doesn't take, whatever the reason. */
const shut = () => problem(403, "The authenticated principal cannot perform this operation.", "forbidden", "Forbidden");
/** A refusal as Origin words one: a status of gRPC's, and its own request id. */
const refusal = (status: number, code: number, message: string) => json(status, { code, message, details: [{ "@type": "type.googleapis.com/google.rpc.RequestInfo", requestId: randomUUID() }] });
const bearerOf = (request: Request) => /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];

/** What both stand-ins keep: installations, the tokens made, and what was asked of them. */
abstract class Host {
  readonly installs = new Map<string, Install>();
  readonly made: Made[] = [];
  /** Every request, as `METHOD /path`. */
  readonly asked: string[] = [];
  /** The next requests answer 503, this many of them. */
  failNext = 0;
  /** Requests whose path holds this answer 503. */
  failOn: string | undefined;
  /** The host no longer takes the key of fleetd's app: revoked there, or not the one the service was given. */
  keyRevoked = false;
  /** What the read of a branch's rules answers, in the host's own shape; absent, the host has no such read. */
  rules: unknown;
  /** What the next token is, instead of one of the host's own. */
  nextToken: string | undefined;
  /** The next mints answer this status. */
  mintStatus: number | undefined;
  /** What happens at the host once it made its next token, before its answer with that token arrives: run once. */
  afterNextMint: (() => Promise<void>) | undefined;
  readonly server: ReturnType<typeof Bun.serve>;
  readonly url: string;
  /** fleetd's app here: its id, and the private key the service is given. */
  abstract readonly app: AppConfig;
  #n = 0;

  constructor(
    readonly now: () => number,
    private readonly prefix: string,
    private readonly lifeMs: number,
  ) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        this.asked.push(`${request.method} ${url.pathname}`);
        if (this.failNext > 0) {
          this.failNext--;
          return json(503, { title: "Unavailable", detail: "The stand-in is down." });
        }
        if (this.failOn !== undefined && url.pathname.includes(this.failOn)) return json(503, { title: "Unavailable", detail: "The stand-in is down." });
        const made = this.made.length;
        const answer = (await this.answer(request, url)) ?? json(404, { title: "Not found", detail: "Not found." });
        const then = this.afterNextMint;
        if (then && this.made.length > made) {
          this.afterNextMint = undefined;
          await then();
        }
        return answer;
      },
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  protected abstract answer(request: Request, url: URL): Promise<Response | undefined>;
  /** What the host says to a token asked of an installation that is gone, or that it never had. */
  protected abstract noInstallation(): Response;

  stop(): void {
    void this.server.stop(true);
  }

  /** fleetd's app is installed on `account`, reaching `repos` (names without the account). */
  install(account: string, repos: string[], scopes: readonly string[], id = `inst_${account}_${++this.#n}`): Install {
    const made: Install = { id, account, appId: this.app.appId, repos: repos.map((name) => ({ id: `repo_${account}_${name}`, name })), scopes: [...scopes] };
    this.installs.set(id, made);
    return made;
  }

  /** The account's admin uninstalls it: every token of it ends. */
  uninstall(id: string): void {
    const i = this.installs.get(id);
    if (i) i.gone = true;
    for (const t of this.made) if (t.installation === id) t.ended = true;
  }

  /** The tokens made for `installation` that still work. */
  live(installation: string): Made[] {
    return this.made.filter((t) => t.installation === installation && !t.ended && t.expiresMs > this.now());
  }

  /** The token a bearer is, when it still works. */
  protected tokenOf(request: Request): Made | undefined {
    const bearer = bearerOf(request);
    return this.made.find((t) => t.token === bearer && !t.ended && t.expiresMs > this.now());
  }

  /** A token of `installation` for what was asked; 422 for a repo it doesn't reach. */
  protected mint(installation: string, scopes: string[], repoIds: string[] | undefined): Made | Response {
    if (this.mintStatus !== undefined) return json(this.mintStatus, { title: "Refused", detail: "No token now." });
    const i = this.installs.get(installation);
    if (!i || i.gone) return this.noInstallation();
    if (repoIds?.some((id) => !i.repos.some((r) => r.id === id))) return json(422, { title: "Refused", detail: "The installation doesn't reach that repository." });
    const token = this.nextToken ?? `${this.prefix}${randomBytes(18).toString("hex")}`;
    this.nextToken = undefined;
    const made: Made = { token, installation, scopes, expiresMs: this.now() + this.lifeMs, ended: false, ...(repoIds === undefined ? {} : { repoIds }) };
    this.made.push(made);
    return made;
  }
}

const SECOND = 1000;

/** GitCafe: organizations' installations of fleetd's app, its sign-in, and its webhooks. */
export class CafeStandIn extends Host {
  readonly app: AppConfig;
  readonly secret = randomBytes(24).toString("hex");
  /** GitCafe answers no token's own end just now: each stays good until it ends by itself. */
  refusesRevokes = false;
  readonly #appPublic: KeyObject;
  readonly #signIn = generateKeyPairSync("rsa", { modulusLength: 2048 });
  /** A key GitCafe doesn't have: what a forger signs with. */
  readonly #forger = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly #codes = new Map<string, { sub: string; challenge: string; nonce: string; clientId: string; redirect: string }>();
  readonly #jtis = new Set<string>();
  /** What the next ID token says instead: a forger's key, another client, another nonce. */
  idToken: { forged?: true; aud?: string; nonce?: string; iss?: string } = {};

  constructor(now: () => number) {
    super(now, "gct_", HOSTS.gitcafe.tokenMs);
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    this.#appPublic = pair.publicKey;
    this.app = { appId: "app_fleetd", key: pair.privateKey, keyId: "fleetd-1", slug: "fleetd", clientId: "client_fleetd", webhookSecret: this.secret };
    this.own();
  }

  /** An installation of the app's own, never a team's. */
  own(): void {
    this.app.ownInstallation = this.install("fleetd", [], ["repo:metadata:read"], "inst_fleetd_own").id;
  }

  /**
   * The person signs in at the page fleetd sent them to (`authorize`, as its address asks) as the account `sub`: the
   * code GitCafe sends them back with.
   */
  signIn(authorize: string, sub: string): { code: string; state: string; redirect: string } {
    const q = new URL(authorize).searchParams;
    const code = `code_${randomBytes(8).toString("hex")}`;
    this.#codes.set(code, { sub, challenge: q.get("code_challenge") ?? "", nonce: q.get("nonce") ?? "", clientId: q.get("client_id") ?? "", redirect: q.get("redirect_uri") ?? "" });
    return { code, state: q.get("state") ?? "", redirect: q.get("redirect_uri") ?? "" };
  }

  protected noInstallation(): Response {
    return shut();
  }

  /** A webhook delivery as GitCafe signs it: `at` the delivery's own time, `secret` another's for one that isn't GitCafe's. */
  hook(event: { id: string; type: string; installation?: string; actor?: string; createdAt?: number }, opts: { at?: number; secret?: string } = {}): { headers: Record<string, string>; body: string } {
    const body = JSON.stringify({
      id: event.id,
      type: event.type,
      createdAt: new Date(event.createdAt ?? this.now()).toISOString(),
      ...(event.installation === undefined ? {} : { installation: { id: event.installation } }),
      ...(event.actor === undefined ? {} : { actor: { id: event.actor } }),
    });
    const timestamp = String(Math.floor((opts.at ?? this.now()) / SECOND));
    const signature = `sha256=${createHmac("sha256", opts.secret ?? this.secret).update(`${timestamp}.${body}`).digest("hex")}`;
    return {
      headers: { "x-gitcafe-event": event.type, "x-gitcafe-delivery": `d_${randomBytes(6).toString("hex")}`, "x-gitcafe-timestamp": timestamp, "x-gitcafe-key-version": "1", "x-gitcafe-signature": signature, "content-type": "application/json" },
      body,
    };
  }

  /** Whether `assertion` is fleetd's app's own for exactly `url`: signed with its key, in time, never seen before. */
  #app(assertion: string | undefined, url: string): boolean {
    if (this.keyRevoked) return false;
    const got = assertion === undefined ? undefined : claimsOf(assertion, this.#appPublic, "ES256");
    const c = got?.claims;
    if (!got || !c || got.header.kid !== this.app.keyId || c.iss !== this.app.appId || c.sub !== this.app.appId || c.aud !== url) return false;
    const nowS = this.now() / SECOND;
    if (typeof c.exp !== "number" || typeof c.iat !== "number" || c.exp <= nowS || c.exp - c.iat > 300 || typeof c.jti !== "string" || this.#jtis.has(c.jti)) return false;
    this.#jtis.add(c.jti);
    return true;
  }

  protected async answer(request: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    const here = `${this.url}${path}`;
    if (request.method === "GET" && path === "/api/oauth/jwks") return json(200, { keys: [jwkOf(this.#signIn.publicKey, "signin-1")] });
    if (request.method === "POST" && path === "/api/oauth/token") {
      const form = new URLSearchParams(await request.text());
      const code = this.#codes.get(form.get("code") ?? "");
      this.#codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!code || form.get("grant_type") !== "authorization_code" || code.challenge !== challenge || code.clientId !== form.get("client_id") || code.redirect !== form.get("redirect_uri")) {
        return json(400, { error: "invalid_grant" });
      }
      const nowS = Math.floor(this.now() / SECOND);
      const said = this.idToken;
      this.idToken = {};
      const claims = { iss: said.iss ?? this.url, aud: said.aud ?? code.clientId, sub: code.sub, nonce: said.nonce ?? code.nonce, iat: nowS, exp: nowS + 600 };
      return json(200, { token_type: "Bearer", id_token: rs256(said.forged ? this.#forger.privateKey : this.#signIn.privateKey, { kid: "signin-1" }, claims) });
    }
    // One answer for all of them: a key GitCafe doesn't take, an installation gone, and one it never had.
    const one = /^\/api\/apps\/installations\/([^/]+)$/.exec(path);
    if (request.method === "GET" && one) {
      if (!this.#app(bearerOf(request), here)) return shut();
      const i = this.installs.get(decodeURIComponent(one[1]!));
      if (!i || i.gone) return shut();
      return json(200, {
        id: i.id,
        appId: i.appId,
        org: i.account,
        bot: { actorId: `bot_${i.id}` },
        permissions: i.scopes.map(permission),
        uninstalledAt: null,
        suspendedAt: null,
        pausedAt: i.paused ? new Date(this.now()).toISOString() : null,
      });
    }
    const mint = /^\/api\/apps\/installations\/([^/]+)\/access_tokens$/.exec(path);
    if (request.method === "POST" && mint) {
      const body = (await request.json().catch(() => null)) as { client_assertion?: string; permissions?: { kind: string; family: string; level: string }[]; repositoryIds?: string[] } | null;
      if (!this.#app(body?.client_assertion, here)) return shut();
      const scopes = (body?.permissions ?? []).map((p) => `${p.kind}:${p.family}:${p.level}`);
      const i = this.installs.get(decodeURIComponent(mint[1]!));
      // Nor does it say what is wrong with an app paused, or a permission the installation wasn't given.
      if (i && !i.gone && (i.paused || scopes.some((s) => !i.scopes.some((has) => holds(has, s))))) return shut();
      const made = this.mint(decodeURIComponent(mint[1]!), scopes, body?.repositoryIds);
      if (made instanceof Response) return made;
      return json(201, {
        token: made.token,
        expiresAt: new Date(made.expiresMs).toISOString(),
        installationId: made.installation,
        permissions: scopes.map(permission),
        repositorySelection: made.repoIds === undefined ? "all" : "selected",
        // Bare names, of the installation's one organization.
        repositories: (made.repoIds ?? []).map((id) => i?.repos.find((r) => r.id === id)?.name),
        actor: { id: `bot_${made.installation}` },
      });
    }
    if (request.method === "DELETE" && path === "/api/apps/installation/token") {
      if (this.refusesRevokes) return json(503, { title: "Unavailable", detail: "Not now." });
      const token = this.tokenOf(request);
      if (!token) return problem(401, "The access token is invalid.", "unauthorized", "Unauthorized");
      token.ended = true;
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET" && path === "/api/repos") {
      const token = this.tokenOf(request);
      if (!token) return problem(401, "The access token is invalid.", "unauthorized", "Unauthorized");
      const i = this.installs.get(token.installation);
      const owner = url.searchParams.get("owner");
      return json(200, { items: (i?.repos ?? []).filter(() => i?.account === owner).map((r) => ({ id: r.id, owner: i?.account, name: r.name, visibility: "private" })) });
    }
    const repo = /^\/api\/repos\/([^/]+)\/([^/]+)\/(github\/mode|rulesets\/evaluate)?$/.exec(path);
    if (request.method === "GET" && repo) {
      const token = this.tokenOf(request);
      if (!token) return problem(401, "The access token is invalid.", "unauthorized", "Unauthorized");
      const i = this.installs.get(token.installation);
      const found = i?.account === repo[1] ? i?.repos.find((r) => r.name === repo[2] && token.repoIds?.includes(r.id) !== false) : undefined;
      if (found && repo[3] === "github/mode") return json(200, { mirror: found.mirror ? { upstream: `github.com/${repo[1]}/${repo[2]}` } : null });
      if (repo[3] === "rulesets/evaluate" && this.rules === undefined) return undefined;
      if (found && repo[3] === "rulesets/evaluate") return json(200, this.rules);
      return found && json(200, { id: found.id, owner: i?.account, name: found.name, visibility: "private", defaultBranch: "main" });
    }
    return undefined;
  }
}

/** A compact JWT signed RS256, as GitCafe signs its ID tokens. */
function rs256(key: KeyObject, header: Claims, claims: Claims): string {
  const data = [{ alg: "RS256", ...header }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${data}.${sign("sha256", Buffer.from(data), key).toString("base64url")}`;
}

/** Whether a permission given covers one asked for: the same, or the family's write for its read. */
const holds = (given: string, asked: string) => given === asked || given === asked.replace(/:read$/, ":write");

const permission = (scope: string) => {
  const [kind, family, level] = scope.split(":");
  return { kind, family, level };
};

/** Origin: namespaces' installations of fleetd's app, its signed install receipts, and its webhooks. */
export class OriginStandIn extends Host {
  readonly app: AppConfig;
  readonly #appPublic: KeyObject;
  #keys = generateKeyPairSync("ed25519");
  #kid = "origin-1";
  /** A key Origin doesn't have: what a forger signs with. */
  readonly #forger = generateKeyPairSync("ed25519");
  /** Whether fleetd's app may delete its installations here, as Origin's does. */
  deletes = true;

  constructor(now: () => number) {
    super(now, "oit_", HOSTS.origin.tokenMs);
    const pair = generateKeyPairSync("ed25519");
    this.#appPublic = pair.publicKey;
    this.app = { appId: "app_fleetd_origin", key: pair.privateKey };
  }

  /** A check of another app's that ended red on `sha` of `repo` ("acme/web") and may be asked for again; `reruns`, each time it was. */
  check: { repo: string; sha: string } | undefined;
  readonly reruns: string[] = [];

  /** Origin changes the key it signs with: the one before is published no longer. */
  rotate(): void {
    this.#keys = generateKeyPairSync("ed25519");
    this.#kid = "origin-2";
  }

  /**
   * The receipt Origin sends the browser back with after `installation` was made from the page fleetd opened with
   * `state`. `say` changes what it says, for one nobody should take: a forger's key, another app's, an old one.
   */
  receipt(installation: string, state: string, say: { forged?: true; aud?: string; iss?: string; exp?: number; jti?: string; typ?: string } = {}): string {
    const nowS = Math.floor(this.now() / SECOND);
    const claims = { iss: say.iss ?? `${this.url}/v1/origin`, aud: say.aud ?? this.app.appId, sub: installation, jti: say.jti ?? `rcpt_${randomBytes(8).toString("hex")}`, state, iat: nowS, exp: say.exp ?? nowS + 300 };
    return jwt("EdDSA", say.forged ? this.#forger.privateKey : this.#keys.privateKey, { kid: this.#kid, typ: say.typ ?? "origin-installation-receipt+jwt" }, claims);
  }

  /** A webhook delivery as Origin signs it; `forged`, with a key that isn't Origin's. */
  hook(event: { type: string; installation?: string; appId?: string }, opts: { id?: string; at?: number; forged?: true } = {}): { headers: Record<string, string>; body: string } {
    const id = opts.id ?? `whd_${randomBytes(8).toString("hex")}`;
    const appId = event.appId ?? this.app.appId;
    const eventId = `evt_${randomBytes(8).toString("hex")}`;
    const i = this.installs.get(event.installation ?? "");
    const at = new Date(this.now()).toISOString();
    const body = JSON.stringify({
      deliveryId: id,
      appId,
      ...(event.installation === undefined ? {} : { installationId: event.installation }),
      event: {
        id: eventId,
        type: event.type,
        eventTime: at,
        payload: { ...(i ? { installation: { id: i.id, appId, target: { slug: i.account, id: `ns_${i.account}` }, scopes: i.scopes, ...(i.gone ? { deletedAt: at } : {}) } } : {}), app: { id: appId, displayName: "fleetd" } },
      },
    });
    const timestamp = String(Math.floor((opts.at ?? this.now()) / SECOND));
    const digest = Buffer.from(createHash("sha256").update(`${id}.${timestamp}.${body}`).digest("hex"), "utf8");
    const signature = sign(null, digest, opts.forged ? this.#forger.privateKey : this.#keys.privateKey).toString("base64");
    const about: Record<string, string> = event.installation === undefined ? {} : { "webhook-installation-id": event.installation };
    return {
      headers: { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1ed,${signature}`, "webhook-app-id": appId, "webhook-event-id": eventId, "webhook-event-type": event.type, ...about, "content-type": "application/json" },
      body,
    };
  }

  protected noInstallation(): Response {
    return refusal(401, 16, "Installation is not authorized");
  }

  #app(request: Request): boolean {
    if (this.keyRevoked) return false;
    const bearer = bearerOf(request);
    const got = bearer === undefined ? undefined : claimsOf(bearer, this.#appPublic, "EdDSA");
    const c = got?.claims;
    return !!got && !!c && got.header.kid === this.app.appId && c.iss === this.app.appId && c.aud === "origin-apps" && typeof c.exp === "number" && c.exp > this.now() / SECOND;
  }

  protected async answer(request: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    if (request.method === "GET" && path === "/v1/origin/keys") return json(200, { keys: [jwkOf(this.#keys.publicKey, this.#kid)] });
    if (request.method === "GET" && path === "/v1/origin/app") return this.#app(request) ? json(200, { id: this.app.appId }) : refusal(401, 16, "App is not authorized");
    const one = /^\/v1\/origin\/app\/installations\/([^/]+)$/.exec(path);
    if (one && (request.method === "GET" || request.method === "DELETE")) {
      if (!this.#app(request)) return refusal(401, 16, "App is not authorized");
      const i = this.installs.get(decodeURIComponent(one[1]!));
      if (!i || i.gone) return refusal(404, 5, `Origin app installation ${decodeURIComponent(one[1]!)} not found`);
      if (request.method === "DELETE") {
        if (!this.deletes) return refusal(403, 7, "The app may not delete this installation.");
        this.uninstall(i.id);
        return new Response(null, { status: 204 });
      }
      return json(200, { id: i.id, appId: i.appId, target: { slug: i.account }, scopes: i.scopes });
    }
    const mint = /^\/v1\/origin\/app\/installations\/([^/]+)\/access_tokens$/.exec(path);
    if (request.method === "POST" && mint) {
      if (!this.#app(request)) return refusal(401, 16, "App is not authorized");
      const body = (await request.json().catch(() => null)) as { scopes?: string[]; repositoryIds?: string[] } | null;
      // As Origin reads it: an empty or absent list is everything the installation has.
      const made = this.mint(decodeURIComponent(mint[1]!), body?.scopes ?? [], body?.repositoryIds?.length ? body.repositoryIds : undefined);
      if (made instanceof Response) return made;
      return json(200, { token: made.token, expiresAt: new Date(made.expiresMs).toISOString() });
    }
    if (request.method === "GET" && path === "/v1/origin/installation/repos") {
      const token = this.tokenOf(request);
      if (!token) return refusal(401, 16, "Unknown or expired token");
      const i = this.installs.get(token.installation);
      // As Origin does: which repos mirror GitHub is said only to a token with the mirror scope.
      const mirrors = token.scopes.includes("repository:mirror:read");
      return json(200, { repositories: (i?.repos ?? []).map((r) => ({ id: r.id, fullName: `${i?.account}/${r.name}`, ...(mirrors && r.mirror ? { mirror: { sourceId: "R_1" } } : {}) })) });
    }
    const repo = /^\/v1\/origin\/repos\/([^/]+\/[^/]+)$/.exec(path)?.[1];
    if (request.method === "GET" && repo !== undefined) {
      const token = this.tokenOf(request);
      if (!token) return refusal(401, 16, "Unknown or expired token");
      const i = this.installs.get(token.installation);
      const found = i?.repos.find((r) => `${i.account}/${r.name}` === repo);
      if (!found || token.repoIds?.includes(found.id) === false) return refusal(404, 5, "No such repository.");
      // A token holds only what it was asked for by name, whatever the installation has.
      if (!token.scopes.includes("repository:metadata:read")) return refusal(403, 7, `Your Origin token is not scoped for this operation on ${repo}. This is a limit on the token, not on your account's access to the repository.`);
      return json(200, { id: found.id, fullName: repo, defaultBranch: "main", allowMergeCommit: true, allowSquashMerge: true });
    }
    const at = /^\/v1\/origin\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path);
    if (request.method === "GET" && at?.[2] === "rulesets" && this.rules !== undefined) return this.tokenOf(request) ? json(200, this.rules) : refusal(401, 16, "Unknown or expired token");
    const check = this.check;
    if (at && check && at[1] === check.repo) {
      const token = this.tokenOf(request);
      const i = token && this.installs.get(token.installation);
      const id = i?.repos.find((r) => `${i.account}/${r.name}` === check.repo)?.id;
      if (!token || id === undefined || token.repoIds?.includes(id) !== true) return refusal(404, 5, "No such repository.");
      const actor = { app: { id: "ci" } };
      const suite = { sha: check.sha, id: "suite", key: "ci", actor };
      const run = { sha: check.sha, id: "check", key: "tests", checkSuite: suite, actor, status: "completed", conclusion: "cancelled", externalUpdatedAt: "2026-12-01T00:00:00.000Z", isRerequestable: true };
      if (request.method === "GET" && at[2] === `commits/${check.sha}/check-runs`) return json(200, { checkRuns: [run] });
      if (request.method === "GET" && at[2] === `commits/${check.sha}/check-suites`) return json(200, { checkSuites: [suite] });
      if (request.method === "GET" && at[2] === "check-runs/check") return json(200, run);
      if (request.method === "POST" && at[2] === "check-runs/check/rerequest") {
        this.reruns.push(run.id);
        return json(200, { id: run.id, status: "rerequested", sha: check.sha, rerequestedAt: new Date(this.now()).toISOString() });
      }
    }
    return undefined;
  }
}

export { b64url };

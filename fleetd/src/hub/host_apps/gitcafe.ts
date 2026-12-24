// GitCafe as a workspace's own app sees it: every address, field name and pasted value in one place. It follows
// https://git.cafe/docs/integrations/apps.md and the API's OpenAPI file, and was tried on a real account.
//
// The admin makes the app in their own organization or account (Settings › Apps › Your apps › New app) with that form
// with the values below (the JSON manifest is only the body of the API's own create call, which an access token can't
// make), makes a P-256 key pair on their own machine and registers its public half under a Key ID. The app proves itself with
// a single-use ES256 JWT (`kid` the Key ID, `iss` and `sub` the App ID, `aud` the exact address called, a `jti` of its
// own, at most five minutes). GitCafe has no call that lists an app's installations, so the installation id comes from
// the setup page's return, and it has none that uninstalls: the admin does that on the organization's Apps page.
import { randomUUID } from "node:crypto";
import { cloneUrl, HOSTS, repoOfKey } from "../../shared/git_host.ts";
import { parseMs } from "../store/time.ts";
import { type DirRepo, type Grant, type Installation, type Kit } from "./rules.ts";
import { jwt, p256 } from "./sign.ts";

const NAME = "GitCafe";
const KEY = HOSTS.gitcafe.key;

/** A JWT's life: GitCafe takes at most five minutes between `iat` and `exp`. */
const JWT_S = 300;
/** `iat` this far back, for a clock a little ahead of GitCafe's. */
const SKEW_S = 30;

/** What fleetd's app asks an organization for: all the train, the reviews and the agents do there, and no more. */
const APP_SCOPES = [
  "repo:metadata:write",
  "repo:contents:write",
  "repo:checks:write",
  "repo:rulesets:read",
  "pr:contents:write",
  "pr:review:write",
  "pr:merge:write",
  "comment:contents:write",
] as const;

class Unexpected extends Error {
  constructor(what: string) {
    super(`${NAME} answered without ${what}`);
  }
}
const row = (v: unknown, what: string): Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Unexpected(what);
  return v as Record<string, unknown>;
};
const text = (v: unknown, what: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new Unexpected(what);
  return v;
};
const list = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw new Unexpected(what);
  return v;
};
const set = (v: unknown): boolean => v !== null && v !== undefined;

/** `repo:contents:write` as GitCafe's body takes it. */
function permission(scope: string): { kind: string; family: string; level: string } {
  const [kind, family, level] = scope.split(":");
  if (!kind || !family || !level || scope.split(":").length !== 3) throw new Error(`${scope} isn't a ${NAME} permission: kind:family:level`);
  return { kind, family, level };
}
const scopeOf = (p: unknown): string => {
  const r = row(p, "a permission");
  return `${text(r.kind, "a permission's kind")}:${text(r.family, "a permission's family")}:${text(r.level, "a permission's level")}`;
};

export const GITCAFE: Kit = {
  host: "gitcafe",
  endpoints: { web: `https://${KEY}`, api: `https://${KEY}` },
  scopes: {
    app: APP_SCOPES,
    hub: APP_SCOPES,
    // Reading a private repo's facts needs its contents read; nothing here writes.
    directory: ["repo:metadata:read", "repo:contents:read"],
  },
  maxRepos: 100,
  // GitCafe makes 120 tokens an hour for one installation. The hub counts only its own since it started, so it stops
  // short of that: what a restart forgot, and what an admin's own script makes with the same app, still fits.
  mintsAnHour: 100,
  ids: {
    app: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/,
    installation: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/,
    keyId: /^[A-Za-z0-9._-]{1,64}$/,
    slug: /^[a-z0-9](?:-?[a-z0-9]){0,29}$/,
    organization: /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
  },
  key: p256,
  jwt(key, ids, url, nowS, _mint) {
    if (ids.keyId === undefined) throw new Error(`the ${NAME} app has no Key ID`);
    const iat = nowS - SKEW_S;
    return jwt("ES256", key, { kid: ids.keyId }, { iss: ids.appId, sub: ids.appId, aud: url, jti: randomUUID(), iat, exp: iat + JWT_S });
  },
  // The "New app" form, section by section as GitCafe's page names them, then "Register key" on the app it makes. The
  // slug is the admin's own to choose (a handle no one else holds), and comes back through `needs`.
  guide(ep, ask) {
    const https = (url: string | undefined) => (url !== undefined && url.startsWith("https://") ? url : undefined);
    const setup = https(ask.redirect);
    return {
      page: ask.organization === undefined ? `${ep.web}/settings/apps` : `${ep.web}/orgs/${encodeURIComponent(ask.organization)}/settings/apps`,
      values: [
        { label: "App: Name", value: ask.name },
        { label: "App: Summary", value: "Lets this fleetd workspace's agents push branches, open pull requests, review them and merge them." },
        // GitCafe asks for all three, each HTTPS: the workspace's own address where it has one.
        { label: "Links: Homepage", value: https(ask.hubUrl) ?? "https://fleetd.sh" },
        { label: "Links: Support", value: "https://fleetd.sh" },
        { label: "Links: Privacy policy", value: "https://fleetd.sh" },
        { label: "Acts on its own: Bot name", value: ask.name },
        { label: "Acts on its own: Assignable", value: "Off" },
        { label: "Acts on its own: Mentionable", value: "Off" },
        { label: "Acts on its own: Details (exact permissions)", value: APP_SCOPES.join(", ") },
        { label: "Acts for people", value: "Off" },
        ...(setup === undefined ? [] : [{ label: "Setup and webhooks: Setup URL", value: setup }]),
        { label: "Register key: Key ID", value: "fleetd-1" },
      ],
      keyCommands: ["openssl ecparam -name prime256v1 -genkey -noout -out fleetd-gitcafe.pem", "openssl ec -in fleetd-gitcafe.pem -pubout"],
      scopes: [...APP_SCOPES],
      needs: ["appId", "keyId", "slug", "key"],
    };
  },
  installUrl: (ep, app) => (app.slug === undefined ? undefined : `${ep.web}/apps/${encodeURIComponent(app.slug)}/install`),
  uninstallUrl: (ep, account) => `${ep.web}/orgs/${encodeURIComponent(account)}/settings/apps`,
  installationPath: (id) => `/api/apps/installations/${encodeURIComponent(id)}`,
  installation(body): Installation {
    const r = row(body, "the installation");
    const bot = row(r.bot, "the installation's bot");
    const out: Installation = {
      id: text(r.id, "the installation's id"),
      appId: text(r.appId, "the installation's app"),
      account: text(r.org, "the installation's organization"),
      actorId: text(bot.actorId, "the bot's id"),
      scopes: list(r.permissions, "the installation's permissions").map(scopeOf),
      gone: set(r.uninstalledAt),
    };
    if (set(r.suspendedAt)) out.held = `${NAME} suspended the app on ${out.account}`;
    else if (set(r.pausedAt)) out.held = `the app is paused on ${out.account}: resume it on ${NAME}`;
    return out;
  },
  // GitCafe answers alike for an installation uninstalled, one of another app, a Key ID it doesn't know and a signature
  // that isn't the key's. Its own refusal has this type; another 403 (a proxy's page) says nothing of the app.
  shut: (status, body) => status === 403 && (body as { type?: unknown } | null)?.type === "https://cafe.sh/errors/forbidden",
  mintPath: (id) => `/api/apps/installations/${encodeURIComponent(id)}/access_tokens`,
  mintRequest(assertion, grant) {
    return {
      body: {
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
        permissions: grant.scopes.map(permission),
        ...(grant.repoIds === undefined ? {} : { repositoryIds: grant.repoIds }),
      },
    };
  },
  mintStatus: 201,
  minted(body, asked) {
    const r = row(body, "a token");
    const token = text(r.token, "a token");
    const expiresMs = parseMs(text(r.expiresAt, "the token's end"));
    if (expiresMs === undefined) throw new Unexpected("the token's end");
    if (text(r.installationId, "the token's installation") !== asked.installationId) throw new Error(`${NAME} gave a token of another installation`);
    // A token that reaches more than was asked is never used: GitCafe says what it reaches, and it must be no more.
    const grant: Grant = asked.grant;
    const scopes = list(r.permissions, "the token's permissions").map(scopeOf);
    if (scopes.some((s) => !grant.scopes.includes(s))) throw new Error(`${NAME} gave a token with permissions it wasn't asked for`);
    if (grant.repoIds !== undefined) {
      // It names them bare ("shop"), all of the installation's one organization; where the names asked for aren't known
      // here, no more of them than ids were asked for.
      const names = grant.repos?.map((x) => x.slice(x.lastIndexOf("/") + 1).toLowerCase());
      const repos = list(r.repositories, "the token's repositories").map((x) => text(x, "a repository's name").toLowerCase());
      if (r.repositorySelection !== "selected" || repos.length > grant.repoIds.length || (names && repos.some((n) => !names.includes(n)))) throw new Error(`${NAME} gave a token that reaches repos it wasn't asked for`);
    }
    return { token, expiresMs };
  },
  end: { kind: "revoke", path: "/api/apps/installation/token" },
  listPath: (account, after) => `/api/repos?${new URLSearchParams({ owner: account, limit: "50", ...(after === undefined ? {} : { after }) })}`,
  listed(body) {
    const r = row(body, "its repositories");
    const repos: DirRepo[] = [];
    for (const item of list(r.items, "its repositories")) {
      const x = row(item, "a repository");
      const repo = repoOfKey(`${KEY}/${text(x.owner, "a repository's owner")}/${text(x.name, "a repository's name")}`);
      if (repo === undefined || set(x.archivedAt)) continue;
      const out: DirRepo = { id: text(x.id, "a repository's id"), repo, url: cloneUrl(repo), private: x.visibility !== "public" };
      if (typeof x.description === "string" && x.description !== "") out.description = x.description;
      if (typeof x.updatedAt === "string") out.pushedAt = x.updatedAt;
      repos.push(out);
    }
    const next = typeof r.next === "string" && r.next !== "" ? r.next : undefined;
    return next === undefined ? { repos } : { repos, next };
  },
  // The list says nothing of mirrors: each repo's own read does.
  mirrorPath: (repo) => `/api/repos/${repo.split("/").slice(1).map(encodeURIComponent).join("/")}/github/mode`,
  mirrored: (body) => set(row(body, "the repo's GitHub mode").mirror),
  repoOf(path) {
    const m = /^\/api\/repos\/([^/?#]+)\/([^/?#]+)/.exec(path);
    return m ? repoOfKey(`${KEY}/${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}`) : undefined;
  },
  scope: (s) => s,
};

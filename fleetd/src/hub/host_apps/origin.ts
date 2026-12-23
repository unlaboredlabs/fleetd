// Origin (Cursor's git host) as a workspace's own app sees it: every address, field name and pasted value in one place.
// It follows https://docs.grok.com/build/agents-window/api/origin.md and its openapi.yaml, and was run on a real account
// in December 2026.
//
// The admin makes a private app in their own namespace (cursor.com/codebase/settings/apps) with the values below, makes
// an Ed25519 key pair on their own machine and registers its public half. The app proves itself with an EdDSA JWT
// (`kid` and `iss` the app's id, `aud` "origin-apps"). An installation token lives 15 minutes at most and never longer
// than the JWT that asked for it, so that JWT is signed for the whole 15 minutes. Origin revokes no single token:
// deleting the installation ends them all, and that the app does itself.
import { cloneUrl, HOSTS, repoOfKey } from "../../shared/git_host.ts";
import { parseMs } from "../store/time.ts";
import { type DirRepo, type Installation, type Kit } from "./rules.ts";
import { ed25519, jwt } from "./sign.ts";

const NAME = "Origin";
const KEY = HOSTS.origin.key;
const API = "/v1/origin";

/** The JWT a token is asked with: the token's whole life, which it can't outlive. */
const MINT_JWT_S = 15 * 60;
/** The JWT of any other call. */
const READ_JWT_S = 5 * 60;

/**
 * What fleetd's app asks a namespace for. `repository:metadata:read` comes with every installation. Never
 * `namespace:user_tokens:write`, which would let the app act as any member (rules.ts `NEVER`), and no
 * `namespace:repositories:create`: fleetd makes no repo on Origin.
 */
const APP_SCOPES = [
  "repository:contents:write",
  "repository:pull_requests:write",
  "repository:pull_requests:reviews:write",
  "repository:checks:write",
  "repository:labels:write",
  "repository:rulesets:read",
  "repository:members:read",
  "repository:mirror:read",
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

export const ORIGIN: Kit = {
  host: "origin",
  endpoints: { web: "https://cursor.com/codebase", api: "https://api.cursor.com" },
  scopes: {
    app: APP_SCOPES,
    // A token holds only what is asked for by name, and reading the repo itself (its default branch) needs the metadata.
    hub: ["repository:metadata:read", ...APP_SCOPES.filter((s) => s !== "repository:mirror:read")],
    // The list of repos, and which of them only mirror GitHub.
    directory: ["repository:metadata:read", "repository:mirror:read"],
  },
  maxRepos: 50,
  ids: {
    app: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/,
    installation: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/,
    organization: /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
  },
  key: ed25519,
  jwt(key, ids, _url, nowS, mint) {
    return jwt("EdDSA", key, { kid: ids.appId }, { iss: ids.appId, aud: "origin-apps", iat: nowS, exp: nowS + (mint ? MINT_JWT_S : READ_JWT_S) });
  },
  guide(ep, ask) {
    return {
      page: `${ep.web}/settings/apps`,
      values: [
        { label: "Name", value: ask.name },
        { label: "Visibility", value: "Private" },
        ...(ask.redirect === undefined ? [] : [{ label: "Callback URL", value: ask.redirect }]),
        { label: "Scopes", value: APP_SCOPES.join(" ") },
      ],
      keyCommands: ["openssl genpkey -algorithm ED25519 -out fleetd-origin.pem", "openssl pkey -in fleetd-origin.pem -pubout"],
      scopes: [...APP_SCOPES],
      needs: ask.redirect === undefined ? ["appId", "key"] : ["appId", "redirect", "key"],
    };
  },
  installUrl(ep, app) {
    const q = new URLSearchParams({ client_id: app.appId, scope: APP_SCOPES.join(" ") });
    if (app.redirect !== undefined) q.set("redirect_uri", app.redirect);
    q.set("summary", "fleetd's agents push branches, open pull requests, review and merge them");
    return `${ep.web}/apps/install?${q}`;
  },
  uninstallUrl: (ep) => `${ep.web}/settings/apps`,
  appPath: `${API}/app`,
  appId: (body) => text(row(body, "the app").id, "the app's id"),
  installationPath: (id) => `${API}/app/installations/${encodeURIComponent(id)}`,
  installation(body): Installation {
    const r = row(body, "the installation");
    return {
      id: text(r.id, "the installation's id"),
      appId: text(r.appId, "the installation's app"),
      account: text(row(r.target, "the installation's namespace").slug, "the namespace's name"),
      scopes: list(r.scopes, "the installation's scopes").map((s) => text(s, "a scope")),
      gone: false,
    };
  },
  mintPath: (id) => `${API}/app/installations/${encodeURIComponent(id)}/access_tokens`,
  // Origin reads an empty or absent list as "all the installation has": scopes are never sent so, and repos only
  // for the read of the repo list (rules.ts `Grant`).
  mintRequest: (assertion, grant) => ({
    bearer: assertion,
    body: grant.repoIds === undefined ? { scopes: grant.scopes } : { scopes: grant.scopes, repositoryIds: grant.repoIds },
  }),
  mintStatus: 200,
  minted(body) {
    const r = row(body, "a token");
    const expiresMs = parseMs(text(r.expiresAt, "the token's end"));
    if (expiresMs === undefined) throw new Unexpected("the token's end");
    return { token: text(r.token, "a token"), expiresMs };
  },
  end: { kind: "delete", path: (id) => `${API}/app/installations/${encodeURIComponent(id)}` },
  listPath: (_account, after) => `${API}/installation/repos?${new URLSearchParams({ pageSize: "100", ...(after === undefined ? {} : { pageToken: after }) })}`,
  listed(body) {
    const r = row(body, "its repositories");
    const repos: DirRepo[] = [];
    for (const item of list(r.repositories, "its repositories")) {
      const x = row(item, "a repository");
      const repo = repoOfKey(`${KEY}/${text(x.fullName, "a repository's name")}`);
      if (repo === undefined) continue;
      const out: DirRepo = { id: text(x.id, "a repository's id"), repo, url: cloneUrl(repo), private: true, mirror: x.mirror !== undefined && x.mirror !== null && x.mirror !== false };
      if (typeof x.description === "string" && x.description !== "") out.description = x.description;
      if (typeof x.pushedAt === "string") out.pushedAt = x.pushedAt;
      repos.push(out);
    }
    const next = typeof r.nextPageToken === "string" && r.nextPageToken !== "" ? r.nextPageToken : undefined;
    return next === undefined ? { repos } : { repos, next };
  },
  repoOf(path) {
    const m = /^\/v1\/origin\/repos\/([^/?#]+)\/([^/?#]+)/.exec(path);
    return m ? repoOfKey(`${KEY}/${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}`) : undefined;
  },
  // fleetd's short `r:` (shared/git_login.ts) is Origin's `repository:`.
  scope: (s) => (s.startsWith("r:") ? `repository:${s.slice(2)}` : s),
};

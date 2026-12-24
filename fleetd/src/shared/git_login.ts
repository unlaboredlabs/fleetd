// How git signs in to GitCafe and Origin with an installation token: the one place that says it. Both hosts document
// that their git over HTTPS takes an installation token as the password of a Basic login named `x-access-token`, and
// that pushing needs the contents write scope below. On Origin it was seen to work with real clones and pushes.
//
// The token is the order's variable `FLEETD_GIT_TOKEN`. git never gets it on its command line or in a repo's config:
// a credential helper bound to the host's own address reads it from git's environment, after every other helper for
// that address is cleared, so it is offered to that address alone. A redirect or a submodule on another site asks
// another address, which has no such helper.
import { HOSTS, hostOf, parseRepo, type HostFacts } from "./git_host.ts";

/** The hosts whose orders get `FLEETD_GIT_TOKEN`; GitHub's keep `GH_TOKEN`. */
export type TokenHost = "gitcafe" | "origin";

/** The variable git's helper reads the token from. */
export const GIT_TOKEN_ENV = "FLEETD_GIT_TOKEN";

type Login = {
  /** How the host's installation tokens start: a token is only ever offered to the host of its own kind. */
  prefix: string;
  /** The Basic login's name. */
  user: string;
  /** All a token handed to a writer may do: read and push the repos' contents. */
  scopes: readonly string[];
  /** All one handed to an agent that only reads or reviews may do (./repo_access.ts): read them. */
  read: readonly string[];
};

export const LOGINS = {
  gitcafe: { prefix: "gct_", user: "x-access-token", scopes: ["repo:contents:write"], read: ["repo:contents:read"] },
  origin: { prefix: "oit_", user: "x-access-token", scopes: ["r:contents:write"], read: ["r:contents:read"] },
} as const satisfies Record<TokenHost, Login>;

export const TOKEN_HOSTS = Object.keys(LOGINS) as TokenHost[];

/** The host `repo` (fleetd's name for it) is on, when its orders get `FLEETD_GIT_TOKEN`. */
export function tokenHostOf(repo: string): TokenHost | undefined {
  const id = hostOf(repo).id;
  return id === "github" ? undefined : id;
}

/** The host whose installation token `token` is; undefined for anything else, a GitHub token and a placeholder included. */
export function hostOfToken(token: string | undefined): TokenHost | undefined {
  if (token === undefined || token.length > 2048) return undefined;
  return TOKEN_HOSTS.find((h) => token.startsWith(LOGINS[h].prefix) && /^[A-Za-z0-9_.~+/=-]{8,}$/.test(token.slice(LOGINS[h].prefix.length)));
}

/** The address git's helper for `host` is bound to: scheme, name and port, as git compares them. */
export const addressOf = (host: TokenHost): string => `https://${(HOSTS[host] as HostFacts).key}`;

/** The repo an HTTPS remote names at one of these hosts' own address, and that host: the only remotes a token is for. */
export function tokenRemote(url: string | undefined): { host: TokenHost; repo: string } | undefined {
  const host = url === undefined ? undefined : TOKEN_HOSTS.find((h) => url.startsWith(`${addressOf(h)}/`));
  const repo = host && parseRepo(url!);
  return host && repo && tokenHostOf(repo) === host ? { host, repo } : undefined;
}

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The helper bound to `address`: asked for a login, it answers with `$FLEETD_GIT_TOKEN` only when git itself says the
 * request is for that address and the token is one of that host's, and says nothing to `store` or `erase`.
 */
export function helperFor(host: TokenHost, address = addressOf(host)): string {
  return (
    `!f() { test "$1" = get || exit 0; p=; h=; while IFS= read -r l; do case "$l" in protocol=*) p=\${l#protocol=};; host=*) h=\${l#host=};; esac; done; ` +
    `test "$p://$h" = ${q(address)} || exit 0; case "$${GIT_TOKEN_ENV}" in ${LOGINS[host].prefix}?*) ;; *) exit 0 ;; esac; ` +
    `echo username=${LOGINS[host].user}; printf 'password=%s\\n' "$${GIT_TOKEN_ENV}"; }; f`
  );
}

/**
 * The git config that offers the token to `address` alone: an empty helper first, which clears the machine's own
 * helpers for that address (a keychain or a store would otherwise be asked, and told to keep the token), then ours.
 */
export function configFor(host: TokenHost, address = addressOf(host)): [key: string, value: string][] {
  const key = `credential.${address}.helper`;
  return [
    [key, ""],
    [key, helperFor(host, address)],
  ];
}

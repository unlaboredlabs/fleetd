// The hub's runner's own git with GitHub (hub/runner): the clones and fetches of its bots' checkouts on the hub's
// machine, which has no computer's `gh` login to lend and must never use one. The hub sends the runner an installation
// token of its GitHub App for each of its bots' repos (`node_action` github_tokens), sealed to its box key, before a
// clone and again before each one ends; the runner keeps each in `<home>/github/<owner>@<name>` (0600). Its git that
// talks to a remote then asks a credential helper of fleetd's for github.com, which answers with the token for that
// repo and nothing else, after every helper of the machine's own configuration is cleared. Never in an agent's session:
// agents in boxes get the order's own token, as every hosted agent does.
//
// GitCafe and Origin the same way (shared/git_login.ts): a token of theirs is kept under its repo's name with its host,
// and offered to that host's address alone. Elsewhere than the runner, a token of theirs given to this git is bound to
// the host whose kind it is, whatever remote the command names.
import { githubRemoteRepo, isGitHubRepo, repoOfKey } from "../../shared/git_host.ts";
import { addressOf, configFor, GIT_TOKEN_ENV, hostOfToken, LOGINS, TOKEN_HOSTS, tokenHostOf, tokenRemote, type TokenHost } from "../../shared/git_login.ts";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Opener = { open(sealed: Uint8Array): Uint8Array | null };

let home: string | undefined;

/** The runner's home: its git with GitHub uses the tokens kept there. Undefined everywhere else. */
export const useGithubTokens = (h: string | undefined) => void (home = h);
export const githubTokensOn = () => home !== undefined;

const dirOf = (h: string) => join(h, "github");
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The file a repo's token is kept in: GitHub's `owner@name`, another host's `host@owner@name`. */
const fileOf = (repo: string) => repo.toLowerCase().replaceAll("/", "@");

/** Keeps each repo (`owner/name`, or another host's `host/owner/name`) → token the hub sealed to this node, a token
 * of another host only under a repo of that host. How many it kept. */
export function keepTokens(h: string, tokens: Record<string, string>, box: Opener): number {
  const dir = dirOf(h);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let kept = 0;
  for (const [repo, sealed] of Object.entries(tokens)) {
    const host = tokenHostOf(repo);
    if ((host ? repoOfKey(repo) !== repo : !isGitHubRepo(repo)) || repo.includes("..")) continue;
    const plain = box.open(new Uint8Array(Buffer.from(sealed, "base64")));
    if (!plain) continue;
    const token = new TextDecoder().decode(plain).trim();
    plain.fill(0);
    if (host ? hostOfToken(token) !== host : hostOfToken(token) !== undefined || !/^[A-Za-z0-9_.-]{1,400}$/.test(token)) continue;
    writeFileSync(join(dir, fileOf(repo)), token, { mode: 0o600 });
    kept++;
  }
  return kept;
}

/** The kept token of the checkout whose origin is `origin` (a GitHub URL, or an HTTPS one of GitCafe or Origin), on
 * the runner; undefined elsewhere. */
export function keptToken(origin: string | undefined): string | undefined {
  if (home === undefined || !origin) return undefined;
  const repo = githubRemoteRepo(origin) ?? tokenRemote(origin)?.repo;
  if (!repo) return undefined;
  try {
    return readFileSync(join(dirOf(home), fileOf(repo)), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The credential helper: the kept token for the repo git asks about (its path, `owner/name[.git]`), else nothing. */
export function helper(h: string): string {
  return (
    `!f() { test "$1" = get || exit 0; p=; while IFS= read -r l; do case "$l" in path=*) p=\${l#path=};; esac; done; ` +
    `p=\${p%.git}; t=${q(dirOf(h))}/$(printf %s "$p" | tr / @ | tr A-Z a-z); test -f "$t" || exit 0; ` +
    `echo username=x-access-token; printf 'password=%s\\n' "$(cat "$t")"; }; f`
  );
}

/** `helper` for GitCafe or Origin: the kept token for the repo git asks about there, when it is one of that host's.
 * Origin's older clone path (`git/owner/name`) names the same repo. */
export function hostHelper(h: string, host: TokenHost): string {
  return (
    `!f() { test "$1" = get || exit 0; p=; while IFS= read -r l; do case "$l" in path=*) p=\${l#path=};; esac; done; ` +
    `p=\${p%.git}; ${host === "origin" ? "p=${p#git/}; " : ""}t=${q(dirOf(h))}/${q(fileOf(addressOf(host).slice("https://".length)))}@$(printf %s "$p" | tr / @ | tr A-Z a-z); test -f "$t" || exit 0; ` +
    `k=$(cat "$t"); case "$k" in ${LOGINS[host].prefix}?*) ;; *) exit 0 ;; esac; ` +
    `echo username=${LOGINS[host].user}; printf 'password=%s\\n' "$k"; }; f`
  );
}

/** Adds `key = value` to the git config `env` gives git, after the entries it has (worktree/hooks.ts's own). */
function addConfig(env: Record<string, string | undefined>, key: string, value: string): void {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  env.GIT_CONFIG_COUNT = String(n + 1);
  env[`GIT_CONFIG_KEY_${n}`] = key;
  env[`GIT_CONFIG_VALUE_${n}`] = value;
}

/** Where a git given the workspace's token reads it: its own environment, never its command line or a repo's config. */
export { GIT_TOKEN_ENV };

/** A token of the workspace's this git takes for a remote: GitHub's, or an installation token of GitCafe or Origin. */
export const isGitToken = (t: string | undefined): t is string => isGithubToken(t) || hostOfToken(t) !== undefined;

/** `token` under the variable a box's git reads its kind from: `GH_TOKEN` for GitHub's, `FLEETD_GIT_TOKEN` for another host's. */
export const tokenEnv = (token: string | undefined): Record<string, string> =>
  token === undefined ? {} : hostOfToken(token) ? { [GIT_TOKEN_ENV]: token } : { GH_TOKEN: token };

/** A token GitHub takes (an App's, a person's, a PAT), not one of the placeholders an order holds while it has none
 * (shared/github_placeholders.ts, hub/github_app/session_rules.ts). */
export const isGithubToken = (t: string | undefined): t is string => t !== undefined && /^(?:ghs_[A-Za-z0-9_.-]+|(?:gh[opu]_|github_pat_)[A-Za-z0-9_]+)$/.test(t);

/**
 * `env` for a git that talks to a remote. On the runner, GitHub answered by its kept tokens alone. Elsewhere, given
 * `token` (the workspace's for the repo: an App token sent with a clone, or the order's GH_TOKEN a session holds),
 * GitHub answered by it alone, so a joined machine needs no `gh auth login` of its own; without one, the machine's
 * own login, as before. A token of GitCafe or Origin answers that host's address alone (`addresses`: a test's stand-in
 * for it).
 */
export function withGithubTokens<E extends Record<string, string | undefined>>(env: E, token?: string, addresses: Partial<Record<TokenHost, string>> = {}): E {
  if (home === undefined) {
    const host = hostOfToken(token);
    if (host) {
      (env as Record<string, string | undefined>)[GIT_TOKEN_ENV] = token;
      for (const [key, value] of configFor(host, addresses[host])) addConfig(env, key, value);
      return env;
    }
    if (!isGithubToken(token)) return env;
    (env as Record<string, string | undefined>)[GIT_TOKEN_ENV] = token;
    addConfig(env, "credential.https://github.com.helper", "");
    addConfig(env, "credential.https://github.com.helper", `!f() { test "$1" = get || exit 0; echo username=x-access-token; printf 'password=%s\\n' "$${GIT_TOKEN_ENV}"; }; f`);
    return env;
  }
  // An empty helper clears the ones before it: the machine's own (a `gh` login) are never asked.
  addConfig(env, "credential.helper", "");
  addConfig(env, "credential.https://github.com.helper", "");
  addConfig(env, "credential.https://github.com.helper", helper(home));
  addConfig(env, "credential.https://github.com.useHttpPath", "true");
  for (const host of TOKEN_HOSTS) {
    const address = addresses[host] ?? addressOf(host);
    addConfig(env, `credential.${address}.helper`, "");
    addConfig(env, `credential.${address}.helper`, hostHelper(home, host));
    addConfig(env, `credential.${address}.useHttpPath`, "true");
  }
  return env;
}

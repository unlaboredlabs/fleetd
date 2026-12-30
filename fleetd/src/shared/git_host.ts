// Repo names keep GitHub's owner/name spelling. Other hosts prefix it with the clone host.
// Keys always include the host. Callers that store case-folded keys still fold them on write.
export type HostId = "github" | "gitcafe" | "origin";
export type HostFacts = {
  id: HostId;
  name: string;
  key: string;
  can: {
    batches: boolean;
    updateBranch: boolean;
    rerun: "job" | "run" | "ask";
    issues: boolean;
    revert: boolean;
    ownCheck: "status" | "check_run";
    /** Whose whole diff of a commit counts: the host's own, or git's in the bot's checkout where the host gives parts. */
    diff: "host" | "git";
    /**
     * Whose word lets a PR past a required approval. `host`: the host's own answer, and none lets it go on to the
     * host's own check of the merge. `proven`: PRs open as fleetd's app there, so the person who ordered the work could
     * approve it: only an approval known to be another person's counts, and no answer holds the PR.
     */
    approval: "host" | "proven";
    /** Whether a merge must name the base it was checked on, tested before the merge or not. */
    checkedBase: boolean;
  };
  tokenMs: number;
};

export const HOSTS = {
  github: {
    id: "github", name: "GitHub", key: "github.com", tokenMs: 3_600_000,
    can: { batches: true, updateBranch: true, rerun: "job", issues: true, revert: true, ownCheck: "status", diff: "host", approval: "host", checkedBase: false },
  },
  gitcafe: {
    id: "gitcafe", name: "GitCafe", key: "git.cafe", tokenMs: 900_000,
    can: { batches: false, updateBranch: false, rerun: "run", issues: false, revert: false, ownCheck: "check_run", diff: "git", approval: "proven", checkedBase: true },
  },
  origin: {
    id: "origin", name: "Origin", key: "origin.cursor.com", tokenMs: 900_000,
    can: { batches: false, updateBranch: false, rerun: "ask", issues: false, revert: false, ownCheck: "check_run", diff: "git", approval: "proven", checkedBase: true },
  },
} as const satisfies Record<HostId, HostFacts>;

// These builders take a repo name, never untrusted text. Parse external input first.
export function hostOf(repo: string): HostFacts {
  if (repo.startsWith(`${HOSTS.gitcafe.key}/`)) return HOSTS.gitcafe;
  if (repo.startsWith(`${HOSTS.origin.key}/`)) return HOSTS.origin;
  return HOSTS.github;
}

export const pathOf = (repo: string) => hostOf(repo).id === "github" ? repo : repo.slice(repo.indexOf("/") + 1);
export const ownerOf = (repo: string) => pathOf(repo).split("/")[0]!;
export const nameOf = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);
export const repoKeyOf = (repo: string) => hostOf(repo).id === "github" ? `${HOSTS.github.key}/${repo}` : repo;

export function isGitHubRepo(path: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(path) && !/\/\.{1,2}$/.test(path);
}

export function repoOfKey(key: string): string | undefined {
  const slash = key.indexOf("/");
  if (slash < 0) return undefined;
  const host = key.slice(0, slash);
  const path = key.slice(slash + 1);
  if (!isGitHubRepo(path)) return undefined;
  if (host === HOSTS.github.key) return path;
  return host === HOSTS.gitcafe.key || host === HOSTS.origin.key ? key : undefined;
}

/** Only GitHub repos can enter the GitHub App, train and project flows today. */
export function githubRepoOfKey(key: string | undefined): string | undefined {
  return key?.startsWith(`${HOSTS.github.key}/`) ? repoOfKey(key) : undefined;
}

// Origin's API names its pages under /codebase, which its site sends on to /origin: people paste the second.
const webHosts = (host: HostFacts): [string, ...string[]] =>
  host.id === "origin" ? ["cursor.com/codebase", "cursor.com/origin"] : [host.key];
/** Display name for a check or proof link when there is no repo alongside it. */
export const webHostOf = (url: string): HostFacts | undefined =>
  Object.values(HOSTS).find((host) => webHosts(host).some((web) => url.startsWith(`https://${web}/`)));

/**
 * A change that lands without a pull request has a number of fleetd's own, kept above every host's in the same field:
 * C12 is 1000000012, counted per repo. The number alone says which it is.
 */
const OWN = 1_000_000_000;
export const ownNumber = (n: number) => OWN + n;
export const isOwn = (number: number) => number > OWN;
/** How people read a change's number: `#12` for a pull request, `C12` for one of fleetd's own. */
export const changeLabel = (number: number) => isOwn(number) ? `C${number - OWN}` : `#${number}`;

const webUrl = (repo: string) => `https://${webHosts(hostOf(repo))[0]}/${pathOf(repo)}`;
/** A change's address: its pull request's page, or the app's own for one that has none. */
export const prUrl = (repo: string, n: number | string) => `${isOwn(Number(n)) ? `fleetd://${repoKeyOf(repo)}` : webUrl(repo)}/pull/${n}`;
export const githubPrExample = prUrl("<owner>/<name>", "<n>");
export const commitUrl = (repo: string, sha: string) => `${webUrl(repo)}/commit/${sha}`;
export const cloneUrl = (repo: string) => `https://${repoKeyOf(repo)}`;

// For hosts without a documented permalink use the link returned by the host.
export const runUrl = (repo: string, id: number | string) =>
  hostOf(repo).id === "github" ? `${webUrl(repo)}/actions/runs/${id}` : undefined;
export const fileUrl = (repo: string, sha: string, path: string) =>
  hostOf(repo).id === "origin" ? undefined : `${webUrl(repo)}/blob/${sha}/${path}`;

/** Match raw text. URL normalization would hide userinfo, default ports, dot segments and host case. */
function webRepo(text: string): string | undefined {
  for (const host of Object.values(HOSTS)) {
    for (const web of webHosts(host)) {
      const prefix = `https://${web}/`;
      if (text.startsWith(prefix)) return repoOfKey(`${host.key}/${text.slice(prefix.length)}`);
    }
  }
  return undefined;
}

/** GitCafe's SSH shorthand and Origin's alternate HTTPS clone path, after removing .git. */
function alternateCloneKey(url: string): string | undefined {
  const cafe = HOSTS.gitcafe.key;
  if (url.startsWith(`${cafe}:`)) return repoOfKey(`${cafe}/${url.slice(cafe.length + 1)}`);
  const origin = `https://${HOSTS.origin.key}/git/`;
  if (url.startsWith(origin)) return repoOfKey(`${HOSTS.origin.key}/${url.slice(origin.length)}`);
  return undefined;
}

export function parseRepo(text: string): string | undefined {
  const value = text.trim().replace(/\/$/, "").replace(/\.git$/, "");
  const alternate = alternateCloneKey(value);
  if (alternate) return alternate;
  if (value.startsWith("https://")) return webRepo(value) ?? repoOfKey(value.slice("https://".length));
  if (value.startsWith("git@")) {
    const m = /^git@([^/:]+):(.+)$/.exec(value);
    return m ? repoOfKey(`${m[1]}/${m[2]}`) : undefined;
  }
  if (value.startsWith("ssh://git@")) return repoOfKey(value.slice("ssh://git@".length));
  return isGitHubRepo(value) ? value : repoOfKey(value);
}

/** A clone remote must name the host explicitly, unlike a bare owner/name from a project form. */
export function githubRemoteRepo(url: string): string | undefined {
  if (!["git@", "ssh://git@", "https://", `${HOSTS.github.key}/`].some((prefix) => url.startsWith(prefix))) return undefined;
  const repo = parseRepo(url);
  return repo && hostOf(repo).id === "github" ? repo : undefined;
}

export function parsePrUrl(url: string): { repo: string; number: number } | undefined {
  const m = /^(https:\/\/|fleetd:\/\/)(.+)\/pull\/([1-9][0-9]*)$/.exec(url);
  if (!m) return undefined;
  const number = Number(m[3]);
  const own = m[1] === "fleetd://";
  const repo = own ? repoOfKey(m[2]!) : webRepo(m[1]! + m[2]!);
  return repo && Number.isSafeInteger(number) && (!own || isOwn(number)) ? { repo, number } : undefined;
}

/** A PR's one address, whichever of its host's pages `url` names; any other text as it is. */
export function onePrUrl(url: string): string {
  const pr = parsePrUrl(url);
  return pr ? prUrl(pr.repo, pr.number) : url;
}

/** A remote shortened to `host/path`: `git@github.com:acme/shop.git` → `github.com/acme/shop`. */
export function shortRemote(remote: string): string {
  let url = remote.trim().replace(/\/+$/, "");
  if (url.endsWith(".git")) url = url.slice(0, -4);
  const alternate = alternateCloneKey(url);
  if (alternate) return alternate;
  if (url.startsWith("git@")) {
    const rest = url.slice(4);
    const colon = rest.indexOf(":");
    if (colon >= 0) return `${rest.slice(0, colon)}/${rest.slice(colon + 1)}`;
  }
  for (const scheme of ["https://", "http://", "ssh://git@", "ssh://", "git://"]) {
    if (url.startsWith(scheme)) {
      const rest = url.slice(scheme.length);
      // A user name ends before the path, which may hold an "@" of its own.
      return rest.replace(/^[^/]*@/, "");
    }
  }
  return url;
}

/**
 * Whether two remotes are surely one repo. On a host fleetd knows, in any form or case. Anywhere else a path's case,
 * its `.git` or the ssh user can be all that tells two repos apart, so only the same address counts.
 */
export function sameRemote(a: string, b: string): boolean {
  const key = (remote: string) => {
    const short = shortRemote(remote).toLowerCase();
    return Object.values(HOSTS).some((host) => short.startsWith(`${host.key}/`)) ? short : remote.trim().replace(/\/+$/, "");
  };
  return key(a) === key(b);
}

/** Only for checkout discovery and paste. Token and PR parsing require the original address. */
export const withoutHttpUsername = (url: string) => url.replace(/^(https?:\/\/)[A-Za-z0-9._-]+@/, "$1");

/** The old paste forms, also used in setup. Keep the path tail for callers that require an exact remote. */
export function githubPath(text: string): string | undefined {
  const t = withoutHttpUsername(text.trim());
  if (t.replace(/^(?:ssh:\/\/)?git@/, "").includes("@")) return undefined;
  const short = shortRemote(t);
  for (const host of [`${HOSTS.github.key}/`, `www.${HOSTS.github.key}/`]) {
    if (short.startsWith(host)) return short.slice(host.length);
  }
  return t.includes(":") || t.includes(".") || t.startsWith("/") || short.split("/").length !== 2 ? undefined : short;
}

/** Paste and drop accept a GitHub page such as /tree/main. Never use this to authorize a remote. */
export function githubRepo(text: string): string | undefined {
  const path = githubPath(text)?.split("/").slice(0, 2).join("/").replace(/\.git$/, "");
  return path && isGitHubRepo(path) ? path : undefined;
}

/** A repo to add as a person types or pastes it: GitHub's forms, or a GitCafe or Origin address. */
export function repoToAdd(text: string): string | undefined {
  const github = githubRepo(text);
  if (github !== undefined) return github;
  const repo = parseRepo(withoutHttpUsername(text.trim()));
  return repo !== undefined && hostOf(repo).id !== "github" ? repo : undefined;
}

/** A page may link to a tab or a comment in the apps. The train requires the exact URL. */
export const prLink = (url: string) => parsePrUrl(url.replace(/(\/pull\/[1-9]\d*)[/?#].*$/, "$1"));

export function githubPrLink(url: string): { repo: string; number: number } | undefined {
  const pr = prLink(url);
  return pr && hostOf(pr.repo).id === "github" ? pr : undefined;
}

/** A display label. Never authorizes a URL. */
export function prLabel(url: string): string {
  const number = /\/pull\/([0-9]+)$/.exec(url)?.[1];
  if (number === undefined) return `PR ${url}`;
  return isOwn(Number(number)) ? changeLabel(Number(number)) : `PR #${number}`;
}

/**
 * The change a person or an agent names: its address, or `C12` or `#12`, after its repo (`acme/shop C12`,
 * `acme/shop#12`) unless `repos` has only one.
 */
export function changeRef(text: string, repos: readonly string[]): { repo: string; number: number } | undefined {
  const value = text.trim();
  const match = (repo: string) => repos.find((r) => r.toLowerCase() === repo.toLowerCase());
  const named = parsePrUrl(value) ?? prLink(value);
  if (named) {
    const repo = match(named.repo);
    return repo ? { repo, number: named.number } : undefined;
  }
  const m = /([#Cc])([1-9][0-9]{0,8})$/.exec(value);
  if (!m) return undefined;
  const prefix = value.slice(0, m.index);
  if (prefix && m[1] !== "#" && !/\s$/.test(prefix)) return undefined;
  const wanted = prefix ? parseRepo(prefix) : repos.length === 1 ? repos[0] : undefined;
  const repo = wanted && match(wanted);
  return repo ? { repo, number: m[1] === "#" ? Number(m[2]) : ownNumber(Number(m[2])) } : undefined;
}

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
  };
  tokenMs: number;
};

export const HOSTS = {
  github: {
    id: "github", name: "GitHub", key: "github.com", tokenMs: 3_600_000,
    can: { batches: true, updateBranch: true, rerun: "job", issues: true, revert: true, ownCheck: "status" },
  },
  gitcafe: {
    id: "gitcafe", name: "GitCafe", key: "git.cafe", tokenMs: 900_000,
    can: { batches: false, updateBranch: false, rerun: "run", issues: false, revert: false, ownCheck: "check_run" },
  },
  origin: {
    id: "origin", name: "Origin", key: "origin.cursor.com", tokenMs: 900_000,
    can: { batches: false, updateBranch: false, rerun: "ask", issues: false, revert: false, ownCheck: "check_run" },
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
export const nameOf = (repo: string) => pathOf(repo).split("/")[1]!;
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

const webHost = (host: HostFacts) => host.id === "origin" ? "cursor.com/codebase" : host.key;
const webUrl = (repo: string) => `https://${webHost(hostOf(repo))}/${pathOf(repo)}`;
export const prUrl = (repo: string, n: number) => `${webUrl(repo)}/pull/${n}`;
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
    const prefix = `https://${webHost(host)}/`;
    if (text.startsWith(prefix)) return repoOfKey(`${host.key}/${text.slice(prefix.length)}`);
  }
  return undefined;
}

export function parseRepo(text: string): string | undefined {
  const value = text.trim().replace(/\/$/, "").replace(/\.git$/, "");
  if (value.startsWith("https://")) return webRepo(value) ?? repoOfKey(value.slice(8));
  if (value.startsWith("git@")) {
    const m = /^git@([^/:]+):(.+)$/.exec(value);
    return m ? repoOfKey(`${m[1]}/${m[2]}`) : undefined;
  }
  if (value.startsWith("ssh://git@")) return repoOfKey(value.slice(10));
  return isGitHubRepo(value) ? value : repoOfKey(value);
}

export function parsePrUrl(url: string): { repo: string; number: number } | undefined {
  const m = /^(https:\/\/.+)\/pull\/([1-9][0-9]*)$/.exec(url);
  if (!m) return undefined;
  const repo = webRepo(m[1]!);
  const number = Number(m[2]);
  return repo && Number.isSafeInteger(number) ? { repo, number } : undefined;
}

/** A remote shortened to `host/path`: `git@github.com:acme/shop.git` → `github.com/acme/shop`. */
export function shortRemote(remote: string): string {
  let url = remote.trim().replace(/\/+$/, "");
  if (url.endsWith(".git")) url = url.slice(0, -4);
  if (url.startsWith("git@")) {
    const rest = url.slice(4);
    const colon = rest.indexOf(":");
    if (colon >= 0) return `${rest.slice(0, colon)}/${rest.slice(colon + 1)}`;
  }
  for (const scheme of ["https://", "http://", "ssh://git@", "ssh://", "git://"]) {
    if (url.startsWith(scheme)) {
      const rest = url.slice(scheme.length);
      const at = rest.lastIndexOf("@");
      return at >= 0 ? rest.slice(at + 1) : rest;
    }
  }
  return url;
}

/**
 * The GitHub repository in what a person pastes or drops: a URL (a `/tree/main` or `/pull/3` tail is ignored),
 * `github.com/o/r`, `git@github.com:o/r.git` or `o/r`.
 */
export function githubRepo(text: string): string | undefined {
  const t = text.trim();
  const short = shortRemote(t);
  let path: string | undefined;
  for (const host of [`${HOSTS.github.key}/`, `www.${HOSTS.github.key}/`]) {
    if (short.startsWith(host)) {
      path = short.slice(host.length).split("/").slice(0, 2).join("/");
      break;
    }
  }
  if (path === undefined) {
    if (t.includes(":") || t.includes(".") || t.startsWith("/")) return undefined;
    path = short;
  }
  if (path.endsWith(".git")) path = path.slice(0, -4);
  return isGitHubRepo(path) ? path : undefined;
}


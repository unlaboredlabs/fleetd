// The apps use the same pure repo and link helpers as the hub and node.
import { githubRepo, hostOf, HOSTS, nameOf, prLink, parseRepo, pathOf, repoOfKey, type HostFacts } from "../../../../fleetd/src/shared/git_host.ts";
export { hostOf, HOSTS, nameOf, pathOf, prLink, webHostOf, prUrl, repoKeyOf, repoOfKey, runUrl, shortRemote, type HostFacts } from "../../../../fleetd/src/shared/git_host.ts";

/** Display only. Keep the whole repo in routes, tool inputs and keys. */
export function repoText(repo: string, suffix = ""): string {
  const host = hostOf(repo);
  return pathOf(repo) + suffix + (host.id === "github" ? "" : ` on ${host.name}`);
}

export const shortRef = (repo: string, suffix = "") => hostOf(repo).id === "github" ? nameOf(repo) + suffix : repoText(repo, suffix);

/** A project's repos carry remote keys, while PRs and clone drafts carry repo names. */
export function projectHosts(repos: readonly { repoKey?: string }[] = []): HostFacts[] {
  return [...new Set(repos.flatMap(({ repoKey }) => {
    const repo = repoKey && repoOfKey(repoKey);
    return repo ? [hostOf(repo)] : [];
  }))];
}

export const hostNames = (hosts: readonly HostFacts[]) =>
  [...new Set(hosts.map((host) => host.name))].join(" or ") || HOSTS.github.name;

/** Keep GitHub's existing paste forms, including links into a repo. */
export function pastedRepo(text: string): string | undefined {
  const github = githubRepo(text);
  if (github) return github;
  const repo = parseRepo(text) ?? prLink(text)?.repo;
  return repo && hostOf(repo).id !== "github" ? repo : undefined;
}

/** Dropped files and remotes have to name a host. A folder path alone isn't a link. */
export function linkedRepo(url: string): string | undefined {
  const repo = pastedRepo(url.split(/[?#]/u)[0] ?? "");
  return repo && (hostOf(repo).id !== "github" || url.includes(HOSTS.github.key)) ? repo : undefined;
}

// The apps use the same pure repo and link helpers as the hub and node.
import { changeLabel, hostOf, HOSTS, nameOf, prLink, repoToAdd, pathOf, repoOfKey, type HostFacts } from "../../../../fleetd/src/shared/git_host.ts";
export {
  changeLabel,
  changeRef,
  hostOf,
  HOSTS,
  isOwn,
  nameOf,
  ownNumber,
  parsePrUrl,
  pathOf,
  prLabel,
  prLink,
  webHostOf,
  prUrl,
  repoKeyOf,
  repoOfKey,
  runUrl,
  shortRemote,
  type HostFacts,
} from "../../../../fleetd/src/shared/git_host.ts";

/** Display only. Keep the whole repo in routes, tool inputs and keys. */
export function repoText(repo: string, suffix = ""): string {
  const host = hostOf(repo);
  return pathOf(repo) + suffix + (host.id === "github" ? "" : ` on ${host.name}`);
}

export const shortRef = (repo: string, suffix = "") => hostOf(repo).id === "github" ? nameOf(repo) + suffix : repoText(repo, suffix);

/** Display a repo + change label: "acme/shop#3726" or "acme/shop C12" (plus " on <host>" for non-GitHub). */
export function repoChangeRef(repo: string, number: number): string {
  const label = changeLabel(number);
  return repoText(repo, label.startsWith("#") ? label : ` ${label}`);
}

/** Compact repo + change label: "shop#3726" or "shop C12". */
export function shortChangeRef(repo: string, number: number): string {
  const label = changeLabel(number);
  return shortRef(repo, label.startsWith("#") ? label : ` ${label}`);
}

/** True only for http(s) URLs that can safely be opened in a browser (never `fleetd://` addresses). */
export const isWebUrl = (url: string | undefined): url is string => typeof url === "string" && /^https?:\/\//i.test(url);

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
  return repoToAdd(text) ?? prLink(text)?.repo;
}

/** Dropped files and remotes have to name a host. A folder path alone isn't a link. */
export function linkedRepo(url: string): string | undefined {
  const repo = pastedRepo(url.split(/[?#]/u)[0] ?? "");
  return repo && (hostOf(repo).id !== "github" || url.includes(HOSTS.github.key)) ? repo : undefined;
}

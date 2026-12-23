// A repo on any git host as its origin remote shortened and lowercased (crates/fleetd-contracts/src/projects.rs
// `short_remote`, work.rs `RepoKey::of`), and the repo and base a project's work lands on.
import { shortRemote } from "../../shared/git_host.ts";
import type { RepoKey } from "../../shared/contracts.ts";

/** The repo and base a project's work lands on. */
export type WorkScope = { repoKey: RepoKey; base: string };

export { shortRemote } from "../../shared/git_host.ts";

/** Whether `s` is a repo key: one lowercase line of at most 300 UTF-16 units. */
export const isRepoKey = (s: string) => s !== "" && s.length <= 300 && !/[\r\n]/.test(s) && s === s.toLowerCase();

/** The repo key of a remote in any form; undefined when it shortens to nothing. */
export function repoKeyOf(remote: string): string | undefined {
  const key = shortRemote(remote).toLowerCase();
  return isRepoKey(key) ? key : undefined;
}

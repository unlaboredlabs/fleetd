// The Git history kept for a bot whose repo is on no host (./history.ts keeps it and puts it back): what is kept, for
// choosing a computer too, so nothing here may import what starts a lead.
import type { ProjectRef } from "fleetd/contracts";
import { githubRepoOfKey } from "fleetd/shared/git_host";
import type { Tx } from "../area.ts";
import { repos } from "../projects/store.ts";
import { botAt } from "./folder_copies.ts";

/** Where a bot's history is, in its team's objects and `hosted_copies`: one copy, the newest. */
export const botHistoryAt = (projectId: string) => [...botAt(projectId), "history"] as const;

/** `from`: the team's computer whose repo it is of. */
export type StoredHistory = { gen: string; packedMs: number; from: string; kind: "history"; inner: "."; parts: number; bytes: number; sha256: string; tips: string };

export async function historyGet(tx: Tx, projectId: string): Promise<StoredHistory | undefined> {
  const [row] = await tx<{ copies: StoredHistory[] }[]>`select copies from hosted_copies where at = ${botHistoryAt(projectId).join("/")}`;
  return row?.copies?.[0];
}

/** Whether the bot's own folder is a GitHub repository (cloned fresh from GitHub rather than synced as a no-repo folder). */
export async function hasGitHubRepo(tx: Tx, r: ProjectRef): Promise<boolean> {
  const list = await repos.of(tx, r);
  return list.some((x) => x.checkout.projectId === r.projectId && githubRepoOfKey(x.repoKey) !== undefined);
}

/** The Git history kept for a bot (./history.ts), which whatever computer it runs on next has to put back; none for one
 * on GitHub, cloned from there. */
export const keptHistory = async (tx: Tx, r: ProjectRef): Promise<StoredHistory | undefined> => ((await hasGitHubRepo(tx, r)) ? undefined : await historyGet(tx, r.projectId));

/** Whether a Git history is kept for the bot or for a repo with no host added to it. */
export const keepsHistory = async (tx: Tx, r: ProjectRef): Promise<boolean> => {
  if (await keptHistory(tx, r)) return true;
  for (const { repoKey, checkout } of await repos.of(tx, r)) {
    if (repoKey === undefined && checkout.projectId !== r.projectId && (await historyGet(tx, checkout.projectId))) return true;
  }
  return false;
};

// What a change without a pull request asks of its git host beyond what the train already does (`TrainGithub`): a commit
// made on GitHub, a branch pointed at it, and the base moved to it. All of it is GitHub's API as the team's App; nothing
// needs a checkout.
import { nameOf, ownerOf } from "fleetd/shared/git_host";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import type { Service } from "../area.ts";
import { appForRepo, GithubError } from "../github/index.ts";
import { caller, type Open } from "./github.ts";

export type OwnGit = {
  /** The repo's default branch. */
  defaultBranch(service: Service, team: string, repo: string): Promise<string>;
  /** Makes a commit of `tree` on `parent`, by whoever wrote the commit `by`: its sha. No branch has it yet. */
  make(service: Service, team: string, repo: string, commit: { tree: string; parent: string; by: string; message: string }): Promise<string>;
  /** Points the train's own branch `branch` at `sha`, made when there is none, whatever it was at. */
  point(service: Service, team: string, repo: string, branch: string, sha: string): Promise<void>;
  /** The files `sha` changes since it left `base`, each with its hunks; undefined when there may be more than GitHub lists. */
  files(service: Service, team: string, repo: string, base: string, sha: string): Promise<MergeFile[] | undefined>;
  /** Moves `branch` forward from exactly `from` to `to`, never forced. Refused when it is at any other commit. */
  advance(service: Service, team: string, repo: string, branch: string, from: string, to: string): Promise<void>;
};

/** The most files GitHub lists of a comparison. */
const FILES_MAX = 300;
const REPO_ID = "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }";
const MOVE = `mutation($repo: ID!, $ref: GitRefname!, $from: GitObjectID!, $to: GitObjectID!) {
  updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $ref, beforeOid: $from, afterOid: $to, force: false }] }) { clientMutationId }
}`;

export function ownGit(defaultBranch: OwnGit["defaultBranch"], open: Open = (service, team, repo) => appForRepo(service, team, repo)): OwnGit {
  const call = caller(open);
  return {
    defaultBranch,
    make: (service, team, repo, { tree, parent, by, message }) =>
      call(service, team, repo, async (g, auth) => {
        const wrote = (await g.rest("GET", `/repos/${repo}/git/commits/${encodeURIComponent(by)}`, { auth, reads: true })) as { author?: { name?: string; email?: string; date?: string } } | null;
        if (!wrote?.author?.name || !wrote.author.email) throw new Error(`GitHub's answer for ${by} had no author`);
        const made = (await g.rest("POST", `/repos/${repo}/git/commits`, { auth, body: { message, tree, parents: [parent], author: wrote.author } })) as { sha?: unknown } | null;
        if (typeof made?.sha !== "string") throw new Error(`GitHub's answer to a commit on ${repo} had no sha`);
        return made.sha.toLowerCase();
      }),
    point: (service, team, repo, branch, sha) =>
      call(service, team, repo, async (g, auth) => {
        try {
          await g.rest("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { auth, body: { sha, force: true } });
        } catch (error) {
          // There is none yet: GitHub says 422 "Reference does not exist".
          if (!(error instanceof GithubError && (error.status === 404 || (error.status === 422 && /does not exist/i.test(error.message))))) throw error;
          await g.rest("POST", `/repos/${repo}/git/refs`, { auth, body: { ref: `refs/heads/${branch}`, sha } });
        }
      }),
    files: (service, team, repo, base, sha) =>
      call(service, team, repo, async (g, auth) => {
        const c = (await g.rest("GET", `/repos/${repo}/compare/${encodeURIComponent(base)}...${sha}`, { auth, reads: true })) as { files?: { filename: string; previous_filename?: string; status?: string; patch?: string }[] } | null;
        if (!Array.isArray(c?.files) || c.files.length >= FILES_MAX) return undefined;
        return c.files.map((f): MergeFile => ({ path: f.filename, status: f.status ?? "modified", ...(f.previous_filename !== undefined ? { previousPath: f.previous_filename } : {}), ...(f.patch !== undefined ? { patch: f.patch } : {}) }));
      }),
    // `updateRefs`, as the REST call takes no expected old value: it would move a base somebody set back.
    advance: (service, team, repo, branch, from, to) =>
      call(service, team, repo, async (g, auth) => {
        const id = ((await g.graphql(REPO_ID, { owner: ownerOf(repo), name: nameOf(repo) }, auth)) as { repository?: { id?: unknown } | null } | null)?.repository?.id;
        if (typeof id !== "string") throw new Error(`GitHub's answer for ${repo} had no id`);
        const result = await g.graphql(MOVE, { repo: id, ref: `refs/heads/${branch}`, from, to }, auth) as { updateRefs?: object } | undefined;
        if (!result?.updateRefs) throw new GithubError(`GitHub did not confirm moving ${repo}'s ${branch}`);
      }),
  };
}

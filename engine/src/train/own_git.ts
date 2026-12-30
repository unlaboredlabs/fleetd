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
  make(service: Service, team: string, repo: string, commit: { tree: string; parent: string; by?: string; message: string }): Promise<string>;
  /** A temporary ref can only be created, replaced or deleted at its known old value. */
  point(service: Service, team: string, repo: string, branch: string, sha: string, before: string | undefined): Promise<void>;
  drop(service: Service, team: string, repo: string, branch: string, before: string): Promise<void>;
  /** The files `sha` changes since it left `base`, each with its hunks; undefined when there may be more than GitHub lists. */
  files(service: Service, team: string, repo: string, base: string, sha: string): Promise<MergeFile[] | undefined>;
  /** Moves `branch` forward from exactly `from` to `to`, never forced. Calls beforeWrite immediately before the mutation. */
  advance(service: Service, team: string, repo: string, branch: string, from: string, to: string, writer: { branch: string; tip: string }, beforeWrite: () => Promise<void>): Promise<void>;
};

/** The most files GitHub lists of a comparison. */
const FILES_MAX = 300;
const REPO_ID = "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }";
const ZERO = "0".repeat(40);
const MOVE = `mutation($repo: ID!, $updates: [RefUpdate!]!) {
  updateRefs(input: { repositoryId: $repo, refUpdates: $updates }) { clientMutationId }
}`;
const ref = (branch: string, beforeOid: string, afterOid: string, force = false) => ({ name: `refs/heads/${branch}`, beforeOid, afterOid, force });

export function ownGit(defaultBranch: OwnGit["defaultBranch"], open: Open = (service, team, repo) => appForRepo(service, team, repo)): OwnGit {
  const call = caller(open);
  const update = (service: Service, team: string, repo: string, updates: ReturnType<typeof ref>[], beforeWrite?: () => Promise<void>) =>
    call(service, team, repo, async (g, auth) => {
      const id = ((await g.graphql(REPO_ID, { owner: ownerOf(repo), name: nameOf(repo) }, auth)) as { repository?: { id?: unknown } | null } | null)?.repository?.id;
      if (typeof id !== "string") throw new Error(`GitHub's answer for ${repo} had no id`);
      if (beforeWrite) await beforeWrite();
      const result = await g.graphql(MOVE, { repo: id, updates }, auth) as { updateRefs?: object } | undefined;
      if (!result?.updateRefs) throw new GithubError(`GitHub did not confirm moving ${repo}'s refs`);
    });
  return {
    defaultBranch,
    make: (service, team, repo, { tree, parent, by, message }) =>
      call(service, team, repo, async (g, auth) => {
        const wrote = !by ? undefined : (await g.rest("GET", `/repos/${repo}/git/commits/${encodeURIComponent(by)}`, { auth, reads: true })) as { author?: { name?: string; email?: string; date?: string } } | null;
        if (by && (!wrote?.author?.name || !wrote.author.email)) throw new Error(`GitHub's answer for ${by} had no author`);
        const made = (await g.rest("POST", `/repos/${repo}/git/commits`, { auth, body: { message, tree, parents: [parent], ...(wrote?.author && { author: wrote.author }) } })) as { sha?: unknown } | null;
        if (typeof made?.sha !== "string") throw new Error(`GitHub's answer to a commit on ${repo} had no sha`);
        return made.sha.toLowerCase();
      }),
    point: (service, team, repo, branch, sha, before) =>
      update(service, team, repo, [ref(branch, before ?? ZERO, sha, before !== undefined)]),
    drop: (service, team, repo, branch, before) => update(service, team, repo, [ref(branch, before, ZERO)]),
    files: (service, team, repo, base, sha) =>
      call(service, team, repo, async (g, auth) => {
        const c = (await g.rest("GET", `/repos/${repo}/compare/${encodeURIComponent(base)}...${sha}`, { auth, reads: true })) as { files?: { filename: string; previous_filename?: string; status?: string; patch?: string }[] } | null;
        if (!Array.isArray(c?.files) || c.files.length >= FILES_MAX) return undefined;
        return c.files.map((f): MergeFile => ({ path: f.filename, status: f.status ?? "modified", ...(f.previous_filename !== undefined ? { previousPath: f.previous_filename } : {}), ...(f.patch !== undefined ? { patch: f.patch } : {}) }));
      }),
    // GitHub checks every beforeOid in one atomic operation. Leave the writer’s ref at its expected tip.
    advance: (service, team, repo, branch, from, to, writer, beforeWrite) =>
      update(service, team, repo, [ref(writer.branch, writer.tip, writer.tip), ref(branch, from, to)], beforeWrite),
  };
}

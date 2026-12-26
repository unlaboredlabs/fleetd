// What the CI waits (src/tasks/ci_wait.ts), a writer's PR lookup (src/tasks/pr_ports.ts) and the landings
// (src/tasks/work/seams.ts) ask of a repo's git host, named as fleetd's `HostApi` names them (fleetd/hub/train/host_api.ts).
// GitHub's answers, as it gave them: a field it left out is absent, and a failure is the client's own `GithubError`,
// which says whether GitHub refused, didn't answer or waits on its rate limit. The train's own reads are its `Github` types'
// (src/train/github.ts), which turn those into its errors.
import type { CheckRun } from "fleetd/hub/train/checks";
import { type ClosedPull, MERGED_PAGE, MERGED_PAGES, merged, type MergedPull } from "fleetd/hub/work/landing_rules";
import { nameOf, ownerOf } from "fleetd/shared/git_host";
import type { Auth, Github } from "./client.ts";
import type { Unsupported } from "./unsupported.ts";

/** A PR as the waits and the lookup read it. */
export type PullNow = {
  number: number;
  state: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base?: { ref: string };
};
export type RunNow = { status?: string | null; conclusion?: string | null; name?: string | null };
export type JobNow = { name?: string; conclusion?: string | null };

export type HostReads = {
  /** Workflow run `run`; null when the host's answer was empty. */
  workflowRun(repo: string, run: number): Promise<RunNow | null | Unsupported>;
  /** The jobs of workflow run `run`, each at its latest attempt (one page). */
  runJobs(repo: string, run: number): Promise<JobNow[] | Unsupported>;
  pull(repo: string, n: number): Promise<Partial<PullNow> | null>;
  /** The workflow runs on commit `sha` (one page). */
  shaRuns(repo: string, sha: string): Promise<{ status?: string }[]>;
  /** Every check run on `sha`, a re-run beside the one before it. `base`: the branch it merges into, for a host whose checks run on both. */
  allCheckRuns(repo: string, sha: string, base?: string): Promise<CheckRun[]>;
  /** The PRs whose head is `branch` of `repo` itself, in `state` (`open`, `closed`, `all`; ten at most). */
  pullsFor(repo: string, branch: string, state: string): Promise<PullNow[]>;
  /** The repo's open PRs, newest first (one page). */
  openPulls(repo: string): Promise<PullNow[]>;
  /** Merged PRs, most recently updated first, back to `sinceMs`. */
  mergedPulls(repo: string, sinceMs: number): Promise<MergedPull[]>;
  /** The merged PRs a commit came from. */
  mergedPullsOf(repo: string, sha: string): Promise<MergedPull[]>;
};

/** GitHub answered a list's question with something else: asking again may help, and it refused nothing. */
export class UnexpectedAnswer extends Error {}

/** A GitHub path's `owner/name`, each part as one segment. */
const repoPath = (repo: string) => [ownerOf(repo), nameOf(repo)].map(encodeURIComponent).join("/");

/** GitHub's own, through the client and token `forRepo` opened for the repo. */
export function readsOf({ github, auth }: { github: Github; auth: Auth }): HostReads {
  const get = (path: string) => github.rest("GET", path, { auth, reads: true });
  const pulls = async (path: string): Promise<PullNow[]> => {
    const answer = await get(path);
    if (!Array.isArray(answer)) throw new UnexpectedAnswer(`GitHub's answer to ${path} has an unexpected shape`);
    return answer as PullNow[];
  };
  return {
    workflowRun: async (repo, run) => (await get(`/repos/${repo}/actions/runs/${run}`)) as RunNow | null,
    async runJobs(repo, run) {
      const answer = (await get(`/repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`)) as { jobs?: JobNow[] } | null;
      return answer?.jobs ?? [];
    },
    pull: async (repo, n) => (await get(`/repos/${repo}/pulls/${n}`)) as Partial<PullNow> | null,
    async shaRuns(repo, sha) {
      const answer = (await get(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`)) as { workflow_runs?: { status?: string }[] } | null;
      return answer?.workflow_runs ?? [];
    },
    allCheckRuns: async (repo, sha) => (await github.pages(`/repos/${repo}/commits/${sha}/check-runs`, { auth, reads: true }, "check_runs")) as CheckRun[],
    pullsFor: (repo, branch, state) => pulls(`/repos/${repo}/pulls?head=${encodeURIComponent(`${ownerOf(repo)}:${branch}`)}&state=${state}&per_page=10`),
    openPulls: (repo) => pulls(`/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=100`),
    async mergedPulls(repo, sinceMs) {
      // Closed PRs, most recently updated first, paged until one was last updated before `sinceMs` (src/train/github.ts).
      const out: MergedPull[] = [];
      for (let page = 1; page <= MERGED_PAGES; page++) {
        const answer = await get(`/repos/${repoPath(repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=${MERGED_PAGE}&page=${page}`);
        const closed = Array.isArray(answer) ? (answer as ClosedPull[]) : [];
        const last = closed.at(-1);
        const lastAt = last?.updated_at ? Date.parse(last.updated_at) : Number.NaN;
        for (const p of closed) {
          const m = merged(p);
          if (m) out.push(m);
        }
        if (closed.length < MERGED_PAGE || last === undefined || !(lastAt >= sinceMs)) break;
      }
      return out;
    },
    async mergedPullsOf(repo, sha) {
      const answer = await get(`/repos/${repoPath(repo)}/commits/${encodeURIComponent(sha)}/pulls`);
      return (Array.isArray(answer) ? (answer as ClosedPull[]) : []).map(merged).filter((m): m is MergedPull => m !== undefined);
    },
  };
}

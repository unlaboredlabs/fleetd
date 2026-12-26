// What a PR's build for a screen reads (src/browser/builds.ts): the PR's head, its CI runs, a run's artifacts and where
// one downloads from. Artifacts are GitHub's alone: a repo elsewhere has no build to pick here (`forRepo` refuses it).
import type { Auth, Github } from "./client.ts";

export type BuildArtifact = { id: number; name: string; expired?: boolean; size_in_bytes?: number };

export type BuildReads = {
  /** The head commit of PR `n`; '' when GitHub named none. */
  headSha(repo: string, n: number): Promise<string>;
  /** The newest `count` workflow runs on commit `sha`. */
  shaRuns(repo: string, sha: string, count: number): Promise<{ id: number; status?: string }[]>;
  artifacts(repo: string, run: number): Promise<BuildArtifact[]>;
  /** Where the artifact's zip is, a link that works for a minute. */
  artifactUrl(repo: string, artifact: number): Promise<string>;
};

export function buildReads({ github, auth }: { github: Github; auth: Auth }): BuildReads {
  const get = (path: string) => github.rest("GET", path, { auth });
  return {
    async headSha(repo, n) {
      return ((await get(`/repos/${repo}/pulls/${n}`)) as { head?: { sha?: string } }).head?.sha ?? "";
    },
    async shaRuns(repo, sha, count) {
      return ((await get(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=${count}`)) as { workflow_runs?: { id: number; status?: string }[] }).workflow_runs ?? [];
    },
    async artifacts(repo, run) {
      return ((await get(`/repos/${repo}/actions/runs/${run}/artifacts?per_page=100`)) as { artifacts?: BuildArtifact[] }).artifacts ?? [];
    },
    async artifactUrl(repo, artifact) {
      const answer = await github.send("GET", `${github.endpoints.api}/repos/${repo}/actions/artifacts/${artifact}/zip`, { auth });
      const where = answer.status === 302 ? answer.headers.get("location") : null;
      if (!where) throw new Error(`GitHub answered ${answer.status}`);
      return where;
    },
  };
}

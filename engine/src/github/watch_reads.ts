// What a watcher reads of a repo's git host (src/automations/watchers.ts), as the team's App: a branch's checks, its
// deployments, and whether the repo can be seen at all, named as fleetd's `HostApi` names them. Made over one read by path, so a
// test answers GitHub's paths and the reads stay these.
import type { CheckRun } from "fleetd/hub/train/checks";
import type { Check, Deployment, Head, Status } from "fleetd/hub/watchers/rules";
import { isGitHubRepo } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { latest } from "../train/reruns.ts";
import { GITHUB, GithubError } from "./client.ts";
import { forRepo } from "./index.ts";

/** GitHub's answer to one GET of the bot's repo, as the team's App: its body, or its status and why (0: the App isn't there). */
export type GithubGet = { ok: true; value: unknown } | { ok: false; status: number; message: string };
/** `path` under GitHub's API (`repos/<owner>/<name>/…`), as the team's App on `repo`. */
export type RepoGet = (service: Service, team: string, repo: string, path: string) => Promise<GithubGet>;

/** Where a branch stands: its newest commit (absent when GitHub gave none), that commit's checks and statuses. */
export type BranchState = { branch: string; head?: Head; checks: Check[]; statuses: Status[] };

/** One issue or pull request as GitHub's issues list gives it. */
export type NewIssue = { number?: unknown; title?: unknown; state?: unknown; created_at?: unknown; html_url?: unknown; user?: { login?: unknown }; pull_request?: unknown };

export type WatchReads = {
  /** Whether the repo has deployments; "refused" when the App may not read them. Throws when GitHub didn't say. */
  hasDeployments(service: Service, team: string, repo: string): Promise<boolean | "refused">;
  /** Each environment's newest deployment and its latest status, eight at most. */
  deployments(service: Service, team: string, repo: string): Promise<Deployment[]>;
  /** `base`'s state (the default branch without one). */
  baseState(service: Service, team: string, repo: string, base?: string): Promise<BranchState>;
  /** Whether the team's App sees the repo: false when it isn't there or GitHub shows it none. Any other refusal says nothing, so true. */
  repoExists(service: Service, team: string, repo: string): Promise<boolean>;
  /** Its newest issues and pull requests, GitHub's alone; else why not: `unseen` as `repoExists` false, or GitHub's status. */
  newestIssues(service: Service, team: string, repo: string): Promise<{ items: NewIssue[] } | { unseen: boolean; status: number }>;
};

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
/** No install there is GitHub's 0 here, a repo it can't see a 404 or 403. */
const unseen = (status: number) => status === 0 || status === 403 || status === 404;

export function watchReads(read: RepoGet): WatchReads {
  const getter = (service: Service, team: string, repo: string) => async (path: string): Promise<unknown> => {
    const got = await read(service, team, repo, path);
    if (!got.ok) throw new Error(`GitHub answered ${got.status} for ${path.split("?")[0]}: ${got.message}`);
    return got.value;
  };
  return {
    async hasDeployments(service, team, repo) {
      const path = `repos/${repo}/deployments?per_page=1`;
      const got = await read(service, team, repo, path);
      if (got.ok) return Array.isArray(got.value) && got.value.length > 0;
      if (got.status === 403) return "refused";
      throw new Error(`GitHub answered ${got.status} for ${path.split("?")[0]}: ${got.message}`);
    },
    async deployments(service, team, repo) {
      const get = getter(service, team, repo);
      const list = (await get(`repos/${repo}/deployments?per_page=50`)) as { id: number; environment: string; ref?: string; sha?: string; created_at?: string }[];
      const newest = new Map<string, Deployment>();
      for (const d of Array.isArray(list) ? list : []) {
        if (newest.has(d.environment) || newest.size >= 8) continue;
        newest.set(d.environment, { id: d.id, environment: d.environment, ...(d.ref ? { ref: d.ref } : {}), ...(d.sha ? { sha: d.sha } : {}), ...(d.created_at ? { createdAt: d.created_at } : {}) });
      }
      for (const d of newest.values()) {
        const statuses = (await get(`repos/${repo}/deployments/${d.id}/statuses?per_page=1`)) as { state?: string; created_at?: string; description?: string; log_url?: string; environment_url?: string }[];
        const s = Array.isArray(statuses) ? statuses[0] : undefined;
        if (!s) continue;
        if (s.state) d.state = s.state;
        if (s.created_at) d.stateAt = s.created_at;
        if (s.description) d.description = s.description;
        const url = s.log_url || s.environment_url;
        if (url) d.url = url;
      }
      return [...newest.values()];
    },
    async baseState(service, team, repo, base) {
      const get = getter(service, team, repo);
      const branch = base ?? str(((await get(`repos/${repo}`)) as { default_branch?: unknown }).default_branch) ?? "main";
      const commit = (await get(`repos/${repo}/commits/${encodeURIComponent(branch)}`)) as { sha?: unknown; commit?: { message?: unknown; committer?: { date?: unknown } } };
      const sha = str(commit.sha);
      if (sha === undefined) return { branch, checks: [], statuses: [] };
      const runs = (await get(`repos/${repo}/commits/${sha}/check-runs?per_page=100`)) as { check_runs?: CheckRun[] };
      const status = (await get(`repos/${repo}/commits/${sha}/status`)) as { statuses?: { context: string; state: string; target_url?: string | null }[] };
      const at = str(commit.commit?.committer?.date);
      const said = str(commit.commit?.message)?.split("\n")[0];
      return {
        branch,
        head: { sha, ...(at ? { at } : {}), ...(said ? { message: said } : {}) },
        checks: latest(Array.isArray(runs.check_runs) ? runs.check_runs : []).map((c) => ({
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
          startedAt: c.started_at,
          completedAt: c.completed_at,
          url: c.html_url,
        })),
        statuses: (Array.isArray(status.statuses) ? status.statuses : []).map((s) => ({ context: s.context, state: s.state, url: s.target_url })),
      };
    },
    async repoExists(service, team, repo) {
      const got = await read(service, team, repo, `repos/${repo}`);
      return got.ok || !unseen(got.status);
    },
    async newestIssues(service, team, repo) {
      const got = await read(service, team, repo, `repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=20`);
      if (!got.ok) return { unseen: unseen(got.status), status: got.status };
      return { items: (Array.isArray(got.value) ? got.value : []) as NewIssue[] };
    },
  };
}

/** The reads as the team's App, for real. */
export const WATCH_READS: WatchReads = watchReads(async (service, team, repo, path) => {
  const at = await forRepo(service, team, repo);
  if (!at) return { ok: false, status: 0, message: `fleetd's GitHub App isn't installed on ${repo}` };
  try {
    return { ok: true, value: await at.github.rest("GET", `/${path}`, { auth: at.auth, reads: true }) };
  } catch (error) {
    if (error instanceof GithubError && error.status !== undefined) return { ok: false, status: error.status, message: error.message };
    throw error;
  }
});

/** Whether anyone can see `repo`: GitHub's public API with no token, as anyone's browser reads it: 200 only for a public one. */
export async function isPublic(repo: string): Promise<boolean> {
  if (!isGitHubRepo(repo)) return false;
  const got = await fetch(`${GITHUB.api}/repos/${repo}`, { headers: { accept: "application/vnd.github+json", "user-agent": "fleetd" }, signal: AbortSignal.timeout(10_000) });
  await got.body?.cancel();
  return got.status === 200;
}

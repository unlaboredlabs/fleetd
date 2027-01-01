// What other areas call: GitHub as fleetd's App on the team's own installation, for one repository. The merge train stands on it (a PR, its
// checks and reviews, a commit status, a merge), and so do the PR views. Every call goes through the client, which
// handles GitHub's rate limits and retries in one place; a failure is a `GithubError`, and `unanswered(error)` says
// whether GitHub didn't answer at all (down, or 5xx through every try) rather than refused.
import type { ProjectRef } from "fleetd/contracts";
import type { CommitStatus } from "fleetd/hub/train/checks";
import { ToolError } from "fleetd/shared/errors";
import { hostOf } from "fleetd/shared/git_host";
import type { RepoAccess } from "fleetd/shared/repo_access";
import type { Service } from "../area.ts";
import { type Deps, installationToken, renamedTo, reposToken, TOKEN_MARGIN_MS } from "./app.ts";
import { DEPS } from "./deps.ts";
import { Conditional, Github, GithubError } from "./client.ts";
import { observer } from "./fresh.ts";
import type { At } from "./login.ts";
import * as sessions from "./sessions.ts";

export { type Auth, Github, GithubError, rateLimitedUntil, unanswered } from "./client.ts";
export { pullDetail, pullFiles, pullsPage } from "./pulls.ts";
export { installed, reaches, stillForRepos } from "./app.ts";
export { stillHanded, tokenKey } from "./handed.ts";
export { NoLogin } from "./login.ts";

/**
 * The one place that picks a repo's git host. GitHub's is the only one here: a repo of another host is refused in plain
 * words, before any token is asked for, and never read, written or merged through GitHub's API or App.
 */
function onGitHub(repo: string): void {
  const host = hostOf(repo);
  if (host.id !== "github") throw new ToolError("invalid", `fleetd isn't connected to ${host.name}, so it can't reach ${repo}`, "Use a repo on GitHub");
}

/** An answer GitHub gave whole. One cut off halfway reads as null: no answer, as when GitHub is down. */
export function whole<T>(answer: unknown): T {
  if (answer === null || answer === undefined) throw new GithubError("GitHub's answer was cut off");
  return answer as T;
}

/** The reads kept for GitHub's 304s, but for one cut off halfway, which reads as empty: a 304 would stand for it from then on. */
class Whole extends Conditional {
  override set(key: string, kept: Parameters<Conditional["set"]>[1]): void {
    if (kept.raw === "") this.drop(key);
    else super.set(key, kept);
  }
}
const KEPT = new Whole();

/** GitHub for `repo` (`owner/name`) backed by an installation token already minted for the team. */
export function repoClient(service: Service, team: string, repo: string, token: string, deps: Deps = DEPS): At {
  onGitHub(repo);
  // Each call's end tells the status area whether GitHub answers for the repo (./fresh.ts).
  const observe = observer(service, team, repo);
  return { github: new Github(deps.endpoints, { clock: service.clock, observe, team, kept: KEPT, ...(deps.sleep ? { sleep: deps.sleep } : {}) }), auth: { bearer: token } };
}

/**
 * GitHub for `repo` (`owner/name`) as fleetd's App, with a token of the team's installation good for at least
 * `marginMs`; refused for a repo of another host; undefined when GitHub isn't set up or no installation of the team's reaches it. On a self-hosted
 * fleetd the computer's own login stands in there (`Deps.login`), and `NoLogin` is thrown without one. The token is for the
 * calls' headers only: never return it from a tool, log it or keep it past the call.
 */
export async function forRepo(service: Service, team: string, repo: string, marginMs = TOKEN_MARGIN_MS, deps: Deps = DEPS): Promise<At | undefined> {
  const app = await appForRepo(service, team, repo, marginMs, deps);
  return deps.login ? deps.login.over(app, (own) => repoClient(service, team, repo, own, deps)) : app;
}

/** For writes only the team's installation may make, even on a server with a computer login. */
export async function appForRepo(service: Service, team: string, repo: string, marginMs = TOKEN_MARGIN_MS, deps: Deps = DEPS): Promise<At | undefined> {
  onGitHub(repo);
  const token = await installationToken(deps, service, team, repo, marginMs);
  return token && repoClient(service, team, repo, token.token, deps);
}

/** The latest status for every context on a commit, across all pages. */
export async function commitStatuses({ github, auth }: At, repo: string, sha: string): Promise<CommitStatus[]> {
  return await github.pages(`/repos/${repo}/commits/${sha}/status`, { auth, reads: true, complete: true }, "statuses") as CommitStatus[];
}

/**
 * At each task's launch, with no transaction held: hands the order's agents in `on` their GitHub token of `access`, a
 * writer's or one that only reads. A string back is `TOKEN_PENDING`, told to the task after its prompt; the task
 * starts either way.
 */
export const deliverAtLaunch = (service: Service, team: string, r: ProjectRef, order: string, repoId: string | undefined, writer: boolean, on: ProjectRef, access: RepoAccess): Promise<string | undefined> =>
  sessions.deliverAtLaunch(DEPS, service, team, r, order, repoId, writer, on, access);

/**
 * An installation token that only reads `repo`, with at least `marginMs` left, for the clones and fetches of one of
 * fleetd's computers, sealed to that computer at once: never to return from a tool, log or keep.
 */
export const tokenFor = async (service: Service, team: string, repo: string, marginMs: number, deps: Deps = DEPS) => {
  onGitHub(repo);
  const got = await reposToken(deps, service, team, [repo], marginMs, "read");
  return got && "token" in got ? got : undefined;
};

/**
 * One installation token limited to the bot's `repos` (`owner/name`) reached by the first one's installation, with
 * what a writer's holds (never Administration, never setting a commit status), with at least `marginMs` left, or
 * GitHub's refusal in its words, for a lead's computer, which alone gets it: never to return from a tool, log or keep
 * past that computer.
 */
export const reposTokenFor = async (service: Service, team: string, repos: readonly string[], marginMs: number, deps: Deps = DEPS) => {
  for (const repo of repos) onGitHub(repo);
  return await reposToken(deps, service, team, repos, marginMs, "write");
};

/** Where `repo` is now when GitHub renamed or moved it (`owner/name`), as the team's installations read it; undefined
 * when it wasn't, or nobody can tell now. */
export const renamed = (service: Service, team: string, repo: string, deps: Deps = DEPS) => renamedTo(deps, service, team, repo);

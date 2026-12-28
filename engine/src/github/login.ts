// The GitHub login of the computer a self-hosted fleetd runs on: what its own calls use where its GitHub App doesn't
// reach, as the hub's `gh` does. A service of many teams has none: `Deps`
// says no `login`, and nothing here is asked. It is only ever for the service's own calls, in their headers: no agent's
// computer is handed it, as `reposToken` (./app.ts) never knows of it.
import type { RepoCreateCall } from "fleetd/hub/projects/repo_create_rules";
import type { GhRepos } from "fleetd/shared/sessions";
import type { Service } from "../area.ts";
import { type Auth, type Github, GithubError } from "./client.ts";
import type { Created } from "./create.ts";

/** GitHub, and who asks it. `byLogin`: the computer's own login does, or did its last call, which GitHub refused the App.
 * `loginAccepted`: GitHub accepted that login on a request begun since the last refusal. */
export type At = { readonly github: Github; readonly auth: Auth; byLogin?: boolean; loginAccepted?: () => boolean };

export type Login = {
  /**
   * GitHub for a repo: as the App (`app`) where it reaches it, and what GitHub refuses the App itself once more as the
   * login; as the login anywhere else, or `NoLogin`. `as`: the client of a token.
   */
  over(app: At | undefined, as: (token: string) => At): Promise<At>;
  /** Why there is no login to use now; undefined with one. */
  missing(): Promise<NoLogin | undefined>;
  /** The repositories the login lists, as `gh repo list` gives them. */
  repoList(service: Service, team: string): Promise<GhRepos>;
  /** Makes a repository as the login. */
  create(service: Service, team: string, input: RepoCreateCall): Promise<Created>;
};

export const GH_AUTH_FIX = "run `gh auth login` on the workspace's machine";

/** No App reaches the repo and the computer has no login GitHub takes: a refusal, in the hub's words. */
export class NoLogin extends GithubError {
  constructor(readonly gh: "missing" | "signed_out", readonly override?: "GH_TOKEN" | "GITHUB_TOKEN") {
    super(override
      ? `GitHub rejected the sign-in from ${override}. Update or remove ${override} in fleetd's environment and restart fleetd.`
      : gh === "missing" ? `gh is not installed on the workspace's machine: install the GitHub CLI, then ${GH_AUTH_FIX}` : `gh is not authenticated: ${GH_AUTH_FIX}`, 401);
  }

  /** As a page of pull requests says it. */
  get shown(): string {
    if (this.override) return this.message;
    return this.gh === "missing" ? "The GitHub CLI (gh) isn't installed on the machine fleetd runs on." : "GitHub isn't signed in on the machine fleetd runs on: run `gh auth login` there.";
  }
}

// A person's GitHub token, narrowed before it goes to a computer to what the work there needs. The service keeps the
// person's whole token (./people.ts) and never seals it to a computer: each checkout's agents get one GitHub made from
// it with `POST /applications/{client_id}/token/scoped`, for the bot's repositories on the checkout's account and
// `handedPermissions`: what the agent's kind of work needs (a writer's, or reading alone for one that only reads or
// reviews), without Administration and never setting a commit status. It is made again from each new token the person's
// refresh gives.
//
// Making one takes the App's client secret, which no computer holds, nor does one hold a refresh token: an agent can't
// make a wider one from its own. GitHub's answer is checked: a token with more permissions than asked is revoked, never
// handed out.
import { isGitHubRepo, nameOf, ownerOf } from "fleetd/shared/git_host";
import type { RepoAccess } from "fleetd/shared/repo_access";
import { widerThan } from "fleetd/shared/repo_access";
import { type Deps, appOf, githubOf, handedPermissions } from "./app.ts";
import type { Service } from "../area.ts";
import { GithubError } from "./client.ts";
import { parseMs } from "fleetd/hub/store/time";

/**
 * A token GitHub made from the person's `token` for the bot's `repos` (`owner/name`) on one account,
 * with what an agent of `access` may do there alone, and when it ends (never past `endsMs`, the person's
 * token's end). Throws when GitHub makes none, or one with more permissions than asked (which it revokes first).
 * Never logged or kept here: it is sealed to the checkout's computer at once.
 */
export async function scopedToken(deps: Deps, service: Service, token: string, endsMs: number, repos: readonly string[], access: RepoAccess): Promise<{ token: string; expiresMs: number }> {
  const app = appOf(deps);
  const github = githubOf(deps, service);
  const repo = repos[0];
  const target = repo && ownerOf(repo);
  if (!target || !repos.every((name) => isGitHubRepo(name) && ownerOf(name).toLowerCase() === target.toLowerCase())) throw new GithubError("Expected repositories on one GitHub account");
  const repositories = repos.map(nameOf);
  const auth = { basic: [app.clientId, app.clientSecret] as const };
  const url = `${deps.endpoints.api}/applications/${app.clientId}/token/scoped`;
  const permissions = handedPermissions(access);
  // Asked again, as a read is, when GitHub doesn't answer or answers 5xx (500 ms, then 2 s: ./client.ts): it made no
  // token then.
  const got = await github.send("POST", url, { auth, reads: true, body: { access_token: token, target, repositories, permissions } });
  const body = (got.body ?? {}) as { token?: unknown; expires_at?: unknown; installation?: { permissions?: Record<string, unknown>; repository_selection?: string } };
  if (got.status < 200 || got.status >= 300 || typeof body.token !== "string" || body.token === "") {
    throw new GithubError(`GitHub made no token for ${repo} from the person's (${got.status})`, got.status);
  }
  const scoped = body.token;
  if (widerThan(body.installation?.permissions ?? {}, permissions) || body.installation?.repository_selection === "all") {
    await github.send("DELETE", `${deps.endpoints.api}/applications/${app.clientId}/token`, { auth, body: { access_token: scoped } }).catch(() => {});
    throw new GithubError(`GitHub made a token for ${target} with more access than asked: it was revoked`);
  }
  const ends = typeof body.expires_at === "string" ? parseMs(body.expires_at) : undefined;
  return { token: scoped, expiresMs: Math.min(ends ?? endsMs, endsMs) };
}

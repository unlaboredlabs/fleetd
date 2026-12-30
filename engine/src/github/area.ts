// fleetd's GitHub App over HTTP, and PRs (the hub's hub/github_app, prs): what the area serves. The App is in
// ./app.ts, installing it on a team in ./install.ts, its webhook in ./webhook.ts, people's connections in
// ./people.ts, the tools in ./tools.ts, and every call to GitHub goes through ./client.ts. `githubArea` takes where
// GitHub is, the App and how secrets are sealed (the team's key, src/vault/team_keys.ts), so tests give a stand-in
// GitHub; `area` is the service's own, on github.com.
// DEPS first, from a file that imports none of the others: areas this one reaches read them as they load, before
// the rest of this file has run.
export { appFrom, APP_VARIABLES, DEPS, endpointsFrom } from "./deps.ts";
import limitedUntil from "../../migrations/202612281400_github_limited_until.sql" with { type: "text" };
import { type Area, outside } from "../area.ts";
import type { Deps } from "./app.ts";
import { DEPS } from "./deps.ts";
import { EXISTING_PATH, existingRoute, installRoute, SETUP_PATH, setupRoute } from "./install.ts";
import { FIXES_JOB, ISSUE_JOB, LANDED_JOB, STARTED_JOB } from "./issue_rows.ts";
import { fixesJob, issueJob, landedJob, startedJob } from "./issues.ts";
import { FORGET_JOB, forgetJob } from "./people.ts";
import { REVOKE_JOB, revokeJob } from "./cutoff.ts";
import { prDiff, prFiles, prGet, prList } from "./prs.ts";
import { drainPasses, TOKENS_JOB, tokensJob, WITHDRAW_JOB, withdrawJob } from "./sessions.ts";
import { githubAppGet, githubAppRemove, githubAppTest, githubConnect, githubDisconnect } from "./tools.ts";
import { AGAIN_PATH, againRoute, againSession, callbackRoute, connectRoute, reposRoute, WEB_CALLBACK_PATH } from "./web.ts";
import { webhookRoute } from "./webhook.ts";
import { webSession } from "../plugs/sign_in.ts";
import { WEB_HOST } from "../web/origin.ts";
import { each, everyBot, keyless, labelled, REMOVED } from "../seeing.ts";
import { type ChangeThreads, defaultThreads } from "../train/threads.ts";

/** The shared host (no team) that GitHub's browser redirect and webhook come to. */
const ACCOUNTS_HOST = "accounts";

export function githubArea(deps: Deps, threads: ChangeThreads = defaultThreads(deps)): Area {
  return {
    name: "github",
    migrations: [{ name: "202612281400_github_limited_until", sql: limitedUntil }],
    tools: labelled(REMOVED, ["github_app_remove", "github_disconnect"], {
      github_app_get: ({ tx, caller }) => githubAppGet(deps, tx, caller),
      github_app_test: outside((call) => githubAppTest(deps, call)),
      github_connect: outside((call, input) => githubConnect(deps, call, input)),
      github_disconnect: outside((call) => githubDisconnect(deps, call)),
      pr_list: outside((call, input) => prList(deps, call, input)),
      pr_get: outside((call, input) => prGet(deps, call, input, threads)),
      pr_files: outside((call, input) => prFiles(deps, call, input)),
      pr_diff: outside((call, input) => prDiff(deps, call, input)),
      // Last: what a caller going down the list calls after it finds nothing left to work on.
      github_app_remove: outside((call) => githubAppRemove(deps, call)),
    }),
    routes: keyless(everyBot("an installation is the workspace's, whichever of its bots work in its repositories"), [
      { method: "POST", path: "/github/v1/install", auth: "key", handle: (asked, service) => installRoute(deps, asked, service) },
      // The same, from the web app: its session's key in the path's team, and GitHub's way back to the web app.
      { host: WEB_HOST, method: "POST", path: "/t/{team_id}/github/v1/install", auth: "session", session: webSession, handle: (asked, service) => installRoute(deps, asked, service, true) },
      // GitHub in one trip from the web app (./web.ts), and the repositories the team's installations reach.
      { host: WEB_HOST, method: "POST", path: "/t/{team_id}/github/v1/web/connect", auth: "session", session: webSession, handle: (asked, service) => connectRoute(deps, asked, service) },
      // Connect again, the link on the page of a way back that couldn't finish: a fresh round, straight to GitHub.
      { host: WEB_HOST, method: "GET", path: `/t/{team_id}${AGAIN_PATH}`, auth: "session", session: againSession, handle: (asked, service) => againRoute(deps, asked, service) },
      { host: WEB_HOST, method: "GET", path: WEB_CALLBACK_PATH, auth: "none", handle: (asked, service) => callbackRoute(deps, asked, service) },
      { method: "GET", path: "/github/v1/repos", auth: "key", handle: (asked, service) => reposRoute(deps, asked, service) },
      { host: WEB_HOST, method: "GET", path: "/t/{team_id}/github/v1/repos", auth: "session", session: webSession, handle: (asked, service) => reposRoute(deps, asked, service) },
      { host: ACCOUNTS_HOST, method: "GET", path: SETUP_PATH, auth: "none", handle: (asked, service) => setupRoute(deps, asked, service) },
      // The person's own installations to use in the workspace, before GitHub's install page (./install.ts).
      { host: ACCOUNTS_HOST, method: "GET", path: EXISTING_PATH, auth: "none", handle: (asked, service) => existingRoute(deps, asked, service) },
      { host: ACCOUNTS_HOST, method: "POST", path: "/github/webhook", auth: "none", handle: (asked, service) => webhookRoute(deps, asked, service) },
    ]),
    jobs: each(everyBot("a repository and the people signed in to it are the workspace's, whichever of its bots work there"), {
      [FORGET_JOB]: forgetJob(deps),
      [TOKENS_JOB]: tokensJob(deps),
      [WITHDRAW_JOB]: withdrawJob(deps),
      [REVOKE_JOB]: revokeJob(deps),
      // Issues as orders (./issues.ts), the hub's issues loop.
      [ISSUE_JOB]: issueJob(deps),
      [STARTED_JOB]: startedJob(deps),
      [FIXES_JOB]: fixesJob(deps),
      [LANDED_JOB]: landedJob(deps),
    }),
    drain: (service) => drainPasses(service),
    // The hub's github_app loop (its sessions sweep): the jobs github.tokens, github.withdraw and github.revoke. Its issues loop (its
    // poll of the watched repos and its follower of the train's events): the webhook's github.issue jobs and the rest.
    loops: ["github_app", "issues"],
  };
}

export const area: Area = githubArea(DEPS);

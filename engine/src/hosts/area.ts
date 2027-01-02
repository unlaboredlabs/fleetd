// A team's GitCafe and Origin, through fleetd's own app on each (the service's; a self-hosted workspace's admin
// makes an app of their own, fleetd's hub/host_apps): installing it (./install.ts), the tokens of the installation
// (./tokens.ts, ./order_tokens.ts), the hosts' webhooks (./webhook.ts), and its test and end (./disconnect.ts). With a
// host's app unset in the service's configuration (./deps.ts), its routes answer 404, its card isn't listed, no token
// is made and no job does anything.
import type { Area } from "../area.ts";
import { outside } from "../area.ts";
import { webSession } from "../plugs/sign_in.ts";
import { WEB_HOST } from "../web/origin.ts";
import { type Deps, DEPS, hosts } from "./deps.ts";
import { cafeSetupRoute, installRoute, originSetupRoute, passOnRoute, SETUP_PATH, SIGNIN_PATH, signinRoute, START_PATH, startRoute, WEB_SETUP_PATH, WEB_SIGNIN_PATH } from "./install.ts";
import { refreshJob, tickJob } from "./passes.ts";
import { REFRESH_JOB, TICK_JOB } from "./rows.ts";
import { hostAppDisconnect, hostAppGet, hostAppTest } from "./tools.ts";
import { cafeWebhookRoute, originWebhookRoute } from "./webhook.ts";
import { each, everyBot, keyless, labelled, REMOVED } from "../seeing.ts";

const ACCOUNTS_HOST = "accounts";

/** The area over `deps`: the service's own (`area`), or a test's stand-in hosts. */
export function hostsArea(deps: Deps): Area {
  return {
    name: "hosts",
    start: (service) => {
      hosts(service).deps = deps;
    },
    // A test that finds the installation gone, or on its way out, takes its tokens back from every bot's agents too.
    tools: labelled(REMOVED, ["host_app_disconnect", "host_app_test"], {
      host_app_get: ({ tx, caller }) => hostAppGet(deps, tx, caller),
      host_app_test: outside((call, input) => hostAppTest(deps, call, input)),
      host_app_disconnect: outside((call, input) => hostAppDisconnect(deps, call, input)),
    }),
    routes: keyless(everyBot("an installation is the workspace's, whichever of its bots work in its repositories"), [
      { method: "POST", path: "/hosts/v1/install", auth: "key", handle: (asked, service) => installRoute(deps, asked, service) },
      // The same, from the web app: its session's key in the path's team, and the host's way back to the web app.
      { host: WEB_HOST, method: "POST", path: "/t/{team_id}/hosts/v1/install", auth: "session", session: webSession, handle: (asked, service) => installRoute(deps, asked, service, true) },
      // The page a connect opens, and each way back: on the web app's host, where the browser's fleetd sign-in says whose it is.
      { host: WEB_HOST, method: "GET", path: START_PATH, auth: "none", handle: (asked, service) => startRoute(deps, asked, service) },
      { host: WEB_HOST, method: "GET", path: WEB_SIGNIN_PATH, auth: "none", handle: (asked, service) => signinRoute(deps, asked, service) },
      { host: WEB_HOST, method: "GET", path: WEB_SETUP_PATH.gitcafe, auth: "none", handle: (asked, service) => cafeSetupRoute(deps, asked, service) },
      { host: WEB_HOST, method: "GET", path: WEB_SETUP_PATH.origin, auth: "none", handle: (asked, service) => originSetupRoute(deps, asked, service) },
      // Where the hosts send a browser back to, as their apps are registered: only passed on to the pages above.
      { host: ACCOUNTS_HOST, method: "GET", path: SIGNIN_PATH, auth: "none", handle: (asked, service) => Promise.resolve(passOnRoute(deps, asked, service, "gitcafe", WEB_SIGNIN_PATH)) },
      { host: ACCOUNTS_HOST, method: "GET", path: SETUP_PATH.gitcafe, auth: "none", handle: (asked, service) => Promise.resolve(passOnRoute(deps, asked, service, "gitcafe", WEB_SETUP_PATH.gitcafe)) },
      { host: ACCOUNTS_HOST, method: "GET", path: SETUP_PATH.origin, auth: "none", handle: (asked, service) => Promise.resolve(passOnRoute(deps, asked, service, "origin", WEB_SETUP_PATH.origin)) },
      { host: ACCOUNTS_HOST, method: "POST", path: "/gitcafe/webhook", auth: "none", handle: (asked, service) => cafeWebhookRoute(deps, asked, service) },
      { host: ACCOUNTS_HOST, method: "POST", path: "/origin/webhook", auth: "none", handle: (asked, service) => originWebhookRoute(deps, asked, service) },
    ]),
    jobs: each(everyBot("a repository's keys are renewed for every bot with work there"), {
      [TICK_JOB]: tickJob(deps),
      [REFRESH_JOB]: refreshJob(deps),
    }),
    // The hub's host_tokens loop (its orders' tokens, renewed every minute) and host_apps loop (its disconnects
    // carried on): the team's `hosts.tick`. Their passes end with the instance's others (src/github/area.ts `drain`).
    loops: ["host_tokens", "host_apps"],
  };
}

export const area: Area = hostsArea(DEPS);

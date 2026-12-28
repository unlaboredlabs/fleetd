// MCP servers and their sign-in (the hub's hub/mcp_servers, mcp_oauth, integrations): what the area serves. The
// servers' tools are in ./tools.ts on the rows of ./store.ts; the OAuth sign-in is ./sign_in.ts over the client of
// ./oauth.ts, and an agent's relay asks it for a new token through ./lead_calls.ts (`mcp_oauth_renew`, which the
// leads area dispatches); what it reaches in other areas is ./ports.ts. fleetd's sign-in return page for self-hosted
// workspaces is ./oauth_return.ts. The pages a signing-in browser meets are ./browser.ts: the service sends it back to
// the team's address, which passes it on to the web app's host, where its fleetd sign-in says whose browser it is.
import { type Area, outside, type Run } from "../area.ts";
import { WEB_HOST } from "../web/origin.ts";
import { back, passOn, start } from "./browser.ts";
import { JOB as OAUTH_JOB, renewJob, RETURN_PATH, START_PATH, throughApp } from "./sign_in.ts";
import { VAULT_JOB, vaultJob } from "./vault_sync.ts";
import { oauthReturn } from "./oauth_return.ts";
import { FORGETS_JOB, forgetQueued, oauthStart, serverRemove, serverSet, serversGet, serverTest } from "./tools.ts";
import { each, everyBot, ITS_BOT, keyless } from "../seeing.ts";

export const area: Area = {
  name: "mcp_servers",
  tools: {
    mcp_servers_get: (call, input) => serversGet(call, input),
    mcp_server_set: outside((call, input) => serverSet(call, input)),
    mcp_server_remove: outside((call, input) => serverRemove(call, input)),
    mcp_server_test: outside((call, input) => serverTest(call, input)),
    mcp_oauth_start: outside((call, input) => oauthStart(call, input)),
  },
  jobs: {
    ...each(ITS_BOT, { [OAUTH_JOB]: ({ tx, team, service }, job) => renewJob(tx, service, team, job.data as { machineId: string; projectId: string; name: string }) }),
    ...each(everyBot("a server's sign-in is withdrawn, and a login saved, for whichever bots use it"), { [FORGETS_JOB]: ({ tx, team, service }: Run) => forgetQueued(tx, service, team), [VAULT_JOB]: vaultJob }),
  },
  routes: keyless(everyBot("a sign-in's own state says which server it is for"), [
    { host: WEB_HOST, method: "GET", path: START_PATH, auth: "none", handle: start },
    { method: "GET", path: "/oauth/callback", auth: "team", handle: async ({ url, team }, service) => throughApp(service).way?.back(url, team, service) ?? passOn(url, team, service) },
    { host: WEB_HOST, method: "GET", path: RETURN_PATH, auth: "none", handle: back },
    // fleetd's return page for self-hosted workspaces without https, on the accounts host of no team.
    { host: "accounts", method: "GET", path: "/oauth/return", auth: "none", handle: ({ url }) => Promise.resolve(oauthReturn(url)) },
    { host: "accounts", method: "GET", path: "/oauth/return/{workspace}", auth: "none", handle: ({ url }) => Promise.resolve(oauthReturn(url)) },
  ]),
  loops: ["mcp_oauth", "mcp_servers"],
};

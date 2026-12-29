// Google connections (Gmail, Calendar, Drive, Docs and Sheets), through Composio: a workspace has one for
// each Google account it connected. The connection an app shows is a server of src/mcp_servers (`google`, `google-2`),
// whose sharing rules say who may connect it and which bots use it; which account at Composio it runs on is kept here,
// where no app and no agent reads it.
import { ToolError } from "fleetd/shared/errors";
import { type Area, outside } from "../area.ts";
import { WEB_HOST } from "../web/origin.ts";
import { back, start } from "./browser.ts";
import { googleConnect, JOB, RETURN_PATH, signInOver, START_PATH } from "./connect.ts";
import { each, everyBot, keyless } from "../seeing.ts";

export const area: Area = {
  name: "google",
  tools: {
    // The address the browser comes back to is the workspace's own, never one an app names (`returnTo`).
    google_connect: outside((call, input) => googleConnect(call, input)),
    // Self-hosted workspaces bring a key; here the service has one.
    google_key_set: async () => {
      throw new ToolError("invalid", "Google needs no key in this workspace.", "Press Connect on Google in Connections.");
    },
  },
  loops: ["google"],
  jobs: each(everyBot("a Google account is the workspace's, and any of its bots may use it"), { [JOB]: ({ tx, service }, job) => signInOver(tx, service, job.data as { accountId: string; server?: string }) }),
  // The way back finds the account by the state it was asked with.
  routes: keyless(everyBot("a sign-in's own state says whose it is"), [
    { host: WEB_HOST, method: "GET", path: START_PATH, auth: "none", handle: start },
    { host: WEB_HOST, method: "GET", path: RETURN_PATH, auth: "none", handle: back },
  ]),
};

// `GET /oauth/callback`: where a service sends the person's browser back after they sign in to an MCP server. The hub
// trades nothing here, as it can't tell whose browser this is: it sends the browser on to the address the app that
// started the sign-in listens on, on its own computer, and that app finishes it with its device's key (`oauth_finish`).
// A sign-in it doesn't know gets a small page saying so, which loads nothing and is never cached.
//
// GitCafe and Origin send the browser here too, after an admin installs the workspace's app there, with the
// installation's id in the address. The page shows the id to paste in Connections and the hub does nothing with it:
// whoever opened the address, an id counts only once an admin gives it and the app's own key reads it (host_apps).
import type { Route } from "../http/route.ts";
import { returned } from "./index.ts";
import { onward, page } from "./page.ts";

export { escape, page } from "./page.ts";

/** An installation's id as host_app_install takes it. */
const INSTALLATION = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export const oauthCallback: Route = async (req, ctx) => {
  const url = new URL(req.url);
  const state = url.searchParams.get("state");
  const installation = url.searchParams.get("installation_id") ?? "";
  const installed = INSTALLATION.test(installation);
  if (!state && !installed) {
    return page(400, "Sign-in failed", "The service sent the browser back without its sign-in state. Start the sign-in again from fleetd.");
  }
  const back = state ? await returned(ctx.hub, state) : { failed: "" };
  if ("to" in back) return onward(back.to, url.search);
  if (installed) return page(200, "Almost done", `Copy this installation ID and paste it in fleetd, where you started: ${installation}`);
  return page(400, "Sign-in failed", back.failed);
};

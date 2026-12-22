// `GET /oauth/google`: where a person's browser comes back after Google's sign-in, whatever happened there. The app,
// watching the connection, carries on by itself.
import type { Route } from "../http/route.ts";
import { page } from "../mcp_oauth/page.ts";
import { finish } from "./index.ts";

export const googleCallback: Route = async (req, ctx) => {
  const state = new URL(req.url).searchParams.get("state");
  const done = state ? await finish(ctx.hub, state) : { failed: "Google's page sent the browser back without its sign-in. Start again from fleetd." };
  if ("account" in done) return page(200, "Google is connected", "Go back to fleetd. You can close this tab.");
  return page(400, "Google isn't connected", done.failed);
};

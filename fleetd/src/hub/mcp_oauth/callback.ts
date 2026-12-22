// `GET /oauth/callback`: where a service sends the person's browser back after they sign in to an MCP server. The hub
// trades nothing here, as it can't tell whose browser this is: it sends the browser on to the address the app that
// started the sign-in listens on, on its own computer, and that app finishes it with its device's key (`oauth_finish`).
// A sign-in it doesn't know gets a small page saying so, which loads nothing and is never cached.
import type { Route } from "../http/route.ts";
import { returned } from "./index.ts";
import { onward, page } from "./page.ts";

export { escape, page } from "./page.ts";

export const oauthCallback: Route = async (req, ctx) => {
  const url = new URL(req.url);
  const state = url.searchParams.get("state");
  if (!state) {
    return page(400, "Sign-in failed", "The service sent the browser back without its sign-in state. Start the sign-in again from fleetd.");
  }
  const back = await returned(ctx.hub, state);
  return "to" in back ? onward(back.to, url.search) : page(400, "Sign-in failed", back.failed);
};

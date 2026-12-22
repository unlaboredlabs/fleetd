// `GET /oauth/google`: where a person's browser comes back after Google's sign-in, whatever happened there. The hub
// can't tell whose browser this is, so it sends it on to the address the app that started the sign-in listens on, on
// its own computer; that app finishes it with its device's key (`oauth_finish`).
import type { Route } from "../http/route.ts";
import { onward, page } from "../mcp_oauth/page.ts";
import { returned } from "./index.ts";

export const googleCallback: Route = async (req, ctx) => {
  const url = new URL(req.url);
  const state = url.searchParams.get("state");
  const back = state ? await returned(ctx.hub, state) : { failed: "Google's page sent the browser back without its sign-in. Start again from fleetd." };
  return "to" in back ? onward(back.to, url.search) : page(400, "Google isn't connected", back.failed);
};

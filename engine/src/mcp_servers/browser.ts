// The pages a browser meets while its person signs an MCP server in (./sign_in.ts):
//
// - GET app.<base>/oauth/mcp/start?team&state: what the app opens. Signed in to fleetd as the person who started the
//   sign-in, on to the service's own page; with no fleetd sign-in, that first; signed in as anyone else, refused
//   before the service asks for anything.
// - GET <team>.<base>/oauth/callback: where the service sends the browser back, the address its client was registered
//   with. A team's host never sees the browser's fleetd sign-in, so it only passes what came on to the web app's host.
// - GET app.<base>/oauth/mcp?team&state&code: the same check again, and only then is the code traded for the tokens.
//
// A sign-in is finished only by the person who started it. The check is the web app's own, the one a Google
// connection makes, and a way back that comes to anyone else's browser ends the sign-in with its code never used:
// no token is granted, so there is none to revoke or keep. The state names its sign-in on every page, so two under
// way in one browser, in one workspace or two, don't meet, and an older tab's way back finds its own state gone.
import { type Asked, isUuid, type Service } from "../area.ts";
import { signedIn } from "../plugs/sign_in.ts";
import { returnPath, webAddress } from "../web/origin.ts";
import { plainPage } from "../web/page.ts";
import { go } from "../web/request.ts";
import { finish, open, PENDING_MS, RETURN_PATH, START_PATH } from "./sign_in.ts";

type At = { team: string; state: string };
const at = (q: URLSearchParams): At | undefined => {
  const [team, state] = [q.get("team") ?? "", q.get("state") ?? ""];
  return isUuid(team) && /^[A-Za-z0-9_-]{43}$/.test(state) ? { team, state } : undefined;
};

const AGAIN = "Start the sign-in again from fleetd.";
const USED = `This sign-in link was already used, replaced by a newer one, or is more than 15 minutes old. ${AGAIN}`;
const failed = (line: string, name?: string) => plainPage(400, name !== undefined ? `Signing in to ${name} failed` : "Sign-in failed", line);
const notYours = (email: string, line: string) => plainPage(403, "This isn't your sign-in", `You're signed in to fleetd as ${email}, and someone else started this sign-in. ${line}`);

/** `GET /oauth/mcp/start?team&state`: on to the service's sign-in page, for the person who started the sign-in. */
export async function start(asked: Asked, service: Service): Promise<Response> {
  const here = at(asked.url.searchParams);
  const signIn = here && (await open(service, here.team, here.state));
  if (!here || !signIn || signIn.person === undefined || service.clock.now() - signIn.startedMs > PENDING_MS) return failed(USED);
  const browser = await signedIn(asked, service, here.team, signIn.person, `${START_PATH}?team=${here.team}&state=${here.state}`);
  if (browser instanceof Response) return browser;
  if (!browser.theirs) return notYours(browser.email, `Only they can finish it. If they sent you this link, don't go on: it would give their workspace your ${signIn.name} account.`);
  return go(signIn.link);
}

/** What the service sent back with: its code, or why there is none. */
const SENT = ["state", "code", "error", "error_description"] as const;

/** `GET <team>/oauth/callback`: on to the web app's host, where the browser's fleetd sign-in is, with what the service sent. */
export function passOn(url: URL, team: string, service: Service): Response {
  const query: Record<string, string> = { team };
  for (const name of SENT) {
    const value = url.searchParams.get(name);
    if (value !== null) query[name] = value;
  }
  return go(webAddress(service.config, RETURN_PATH, query));
}

/** `GET /oauth/mcp?team&state&code`: the service's code traded for the tokens, for the person who started the sign-in. */
export async function back(asked: Asked, service: Service): Promise<Response> {
  const q = asked.url.searchParams;
  const here = at(q);
  if (!here) return failed(`The service sent the browser back without its sign-in state. ${AGAIN}`);
  const signIn = await open(service, here.team, here.state);
  if (!signIn || signIn.person === undefined) return failed(USED);
  const sent = new URLSearchParams({ team: here.team });
  for (const name of SENT) if (q.get(name) !== null) sent.set(name, q.get(name) as string);
  const path = `${RETURN_PATH}?${sent}`;
  const browser = await signedIn(asked, service, here.team, signIn.person, path);
  if (browser instanceof Response) {
    // Signed out of fleetd on the way: the sign-in page brings a browser back to a short path only, and a code can be long.
    if (browser.status === 302 && returnPath(path) !== path) {
      return failed(`This browser was signed out of fleetd while you signed in to ${signIn.name}, so nothing was connected. Sign in to fleetd here, then start the sign-in again.`, signIn.name);
    }
    return browser;
  }
  // The service's description, else its error code.
  const described = q.get("error_description")?.trim();
  const error = q.get("error") === null ? undefined : described ? described : `\`${q.get("error")}\``;
  const done = await finish(service, here.team, here.state, browser.theirs ? signIn.person : undefined, q.get("code") ?? undefined, error);
  if (!browser.theirs) return notYours(browser.email, `Only they can finish it, so nothing was connected and what you allowed at ${signIn.name} is never used. If they sent you a link, don't use it.`);
  if ("connected" in done) {
    const rest = done.onMachine
      ? "Go back to fleetd: it tests the connection and asks which tools its lead may use without asking."
      : "Its machine is offline: the lead gets it once the machine is back. You can go back to fleetd.";
    return plainPage(200, `Signed in to ${done.connected}`, `${rest} You can close this tab.`);
  }
  // Hosts and codes are marked as code for the app; the page shows them plain.
  return failed(done.failed.replaceAll("`", ""), done.name);
}

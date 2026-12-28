// The two pages a browser meets while its person connects Google, on the web app's host, where its fleetd sign-in is:
//
// - GET /oauth/google/start?team&state: what Connect opens. Signed in as the person who pressed Connect, on to Google;
//   with no fleetd sign-in, that first; signed in as anyone else, refused before Google asks for anything.
// - GET /oauth/google?session_uri: the way back. The same check again, and only then the account becomes ACTIVE at
//   Composio and the workspace's (./connect.ts `finish`).
//
// A sign-in is finished only in the browser that began it, by the person who pressed Connect.
// Composio's project has this page as its "OAuth user verification": it holds every sign-in that Google finished until
// the service completes it with the `session_uri` it gave that browser and nobody else. The cookie, given only past the
// start page's check, says which sign-in the browser is on; the session, whose browser it is.
import type { Asked, Service } from "../area.ts";
import { isUuid } from "../area.ts";
import { signedIn } from "../plugs/sign_in.ts";
import { plainPage } from "../web/page.ts";
import { cookie, cookies, go } from "../web/request.ts";
import { cancelled, CONNECT_AGAIN, finish, left, notAtUs, type Said, START_PATH, RETURN_PATH } from "./connect.ts";
import { peek, SIGN_IN_MS } from "./store.ts";

/** The sign-in the browser is on. */
const on = (asked: Asked, service: Service): At | undefined => at(...((cookie(asked.request, cookies(service).google) ?? "").split(".") as [string, string?]));

type At = { team: string; state: string };
const at = (team: string | null | undefined, state: string | null | undefined): At | undefined => (isUuid(team ?? "") && /^[A-Za-z0-9_-]{43}$/.test(state ?? "") ? { team: team as string, state: state as string } : undefined);

const USED = `This sign-in was already used, replaced by a newer one, or is more than 15 minutes old. ${CONNECT_AGAIN}`;
const failed = (line: string) => plainPage(400, "Google wasn't connected", line);

/** `GET /oauth/google/start?team&state`: on to Google, for the person who pressed Connect. */
export async function start(asked: Asked, service: Service): Promise<Response> {
  const q = asked.url.searchParams;
  const here = at(q.get("team"), q.get("state"));
  const pending = here && (await service.db.transaction(here.team, (tx) => peek(tx, here.state)));
  if (!here || !pending || service.clock.now() - pending.startedMs > SIGN_IN_MS) return failed(USED);
  const browser = await signedIn(asked, service, here.team, pending.personId, `${START_PATH}?team=${here.team}&state=${here.state}`);
  if (browser instanceof Response) return browser;
  if (!browser.theirs) return plainPage(403, "This isn't your sign-in", `You're signed in to fleetd as ${browser.email}, and someone else pressed Connect. Only they can finish it. If they sent you this link, don't go on: it would give their workspace your Google account.`);
  const c = cookies(service);
  const before = on(asked, service);
  if (before && before.state !== here.state) await left(service, before);
  return go(pending.link, { "set-cookie": c.set(c.google, `${here.team}.${here.state}`, SIGN_IN_MS / 1000, "Lax") });
}

/** `GET /oauth/google`: where Composio sends the browser, with `session_uri` once the person allowed the access, or `status` when they didn't. */
export async function back(asked: Asked, service: Service): Promise<Response> {
  // Never clears the cookie: a sign-in started meanwhile may have set it again. A spent one names no sign-in, and it ends by age.
  const show = (said: Said) => ("workspace" in said ? plainPage(200, "Google is connected", `${said.email} is connected to ${said.workspace}. You can close this tab.`) : failed(said.why));
  const here = on(asked, service);
  if (!here) return failed(`This browser didn't start connecting Google, so nothing was connected. ${CONNECT_AGAIN} If someone sent you a link, don't use it.`);
  const pending = await service.db.transaction(here.team, (tx) => peek(tx, here.state));
  if (!pending) return failed(USED);
  const uri = asked.url.searchParams.get("session_uri");
  if (!uri || uri.length > 200) {
    const account = asked.url.searchParams.get("connected_account_id");
    if (asked.url.searchParams.get("status") !== "success") return show(await cancelled(service, here, account));
    console.error(`google: a finished sign-in came back with no session_uri: set "OAuth user verification" in Composio's project to this service's ${RETURN_PATH}`);
    return show(await notAtUs(service, here, account));
  }
  const browser = await signedIn(asked, service, here.team, pending.personId, `${RETURN_PATH}?team=${here.team}&session_uri=${encodeURIComponent(uri)}`);
  if (browser instanceof Response) return browser;
  return show(await finish(service, here, { sessionUri: uri }, browser.theirs ? undefined : browser.email));
}

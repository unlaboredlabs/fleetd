// GitHub from the web app, in one trip: the person connects their own account through fleetd's App and, when the team
// needs it, installs the App, then comes back to the page that sent them. The desktop's connect calls back to loopback
// (./tools.ts `github_connect`); a browser can't, so GitHub sends this one to the web app's own host, at a callback the
// App lists beside the loopback one.
//
//   POST /t/<team id>/github/v1/web/connect  { return?, install? }   the session's: `{ url }`, GitHub's page to go to
//   GET  /t/<team id>/github/v1/web/again?return                     Connect again, a link: a fresh round, straight there
//   GET  /web/github/callback?code&state                             GitHub's way back after the person authorised
//   GET  /t/<team id>/github/v1/repos, GET /github/v1/repos          the repositories the team's installations reach
//
// The trip: GitHub's authorise page (GitHub passes straight through when the person authorised the App before), back
// to the callback, which trades the code for the person's tokens (./people.ts `connect`), then, with `install`, on to
// GitHub's install page with an install round of theirs (./install.ts), whose way back (the App's Setup URL, on the
// accounts host) binds the installation by the same proof as the desktop's and goes on to the page. Each end comes
// back to the page's path with `github=connected`, `installed`, `requested` or `failed` (and `why`) before its hash.
//
// What binds the way back: the state names a round of one person of one team (`github_web_rounds`, its secret's hash,
// an hour, used once), and the browser that opened it holds the secret and the PKCE verifier in a cookie of its own
// (Lax, so GitHub's redirect brings it), never written anywhere else. A link with someone else's state, opened in
// another browser, finds no cookie and connects nobody: the person whose GitHub authorises is the one who started.
// The hour is for a person who signs in to GitHub on the way (a password, then a code from their phone): binding the
// round to its browser and using it once is what keeps it safe, not a short window. A way back that can't finish says
// which it was (over the hour, another browser, or used already) and offers Connect again, a fresh round in one click.
// `install` defaults to the team needing it: an owner or admin, and no installation bound yet.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Asked, isUuid, type Service } from "../area.ts";
import { getPerson } from "../people/store.ts";
import { webSession } from "../plugs/sign_in.ts";
import { returnPath, webAddress, webOrigin } from "../web/origin.ts";
import { plainPage } from "../web/page.ts";
import { body, cookie, cookies, hashOf } from "../web/request.ts";
import { type Deps, installed, NOT_SET_UP, teamRepos } from "./app.ts";
import { GithubError } from "./client.ts";
import { InstallRefusal, openRound, webGithubPath } from "./install.ts";
import { account, connect } from "./people.ts";
import { administrator } from "./tools.ts";
import { SUPPORT_EMAIL } from "../support.ts";

export const WEB_CALLBACK_PATH = "/web/github/callback";
/** Connect again's path under `/t/<team id>`: the link a way back that couldn't finish offers. */
export const AGAIN_PATH = "/github/v1/web/again";
/**
 * How long a connect's round, and its cookie, are good for: long enough for a person to sign in to GitHub on the way,
 * password and two-factor code included.
 */
export const WEB_ROUND_MS = 60 * 60_000;
const MAX_BODY = 16 * 1024;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
const refusal = (status: number, code: string, message: string, fix: string) => json(status, { code, message, fix });

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Where GitHub sends the browser back: the web app's own host. */
export const webCallback = (service: Service) => `${webOrigin(service.config)}${WEB_CALLBACK_PATH}`;

type Refused = { status: number; code: string; message: string; fix: string };
type Started = { url: string; setCookie?: string } | { refused: Refused };
const refused = (status: number, code: string, message: string, fix: string): Started => ({ refused: { status, code, message, fix } });

/** `POST /t/<team id>/github/v1/web/connect`: GitHub's page to go to, for a trip that comes back to `return`. */
export async function connectRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  if (!deps.app) return refusal(503, "failed", `${NOT_SET_UP}.`, `Write to ${SUPPORT_EMAIL}.`);
  if (!asked.caller?.person) return refusal(403, "forbidden", "Only a person connects their own GitHub.", "Sign in to the web app as yourself.");
  const bytes = await body(asked.request, MAX_BODY);
  let sent: { return?: unknown; install?: unknown } | null;
  try {
    sent = bytes === undefined || bytes.length === 0 ? {} : JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    sent = null;
  }
  if (!sent || typeof sent !== "object" || (sent.install !== undefined && typeof sent.install !== "boolean") || (sent.return !== undefined && typeof sent.return !== "string")) {
    return refusal(400, "invalid", "This request isn't `{ return?, install? }`.", "Reload the page, then try again.");
  }
  const started = await start(deps, asked, service, returnPath(typeof sent.return === "string" ? sent.return : null), sent.install);
  if ("refused" in started) return refusal(started.refused.status, started.refused.code, started.refused.message, started.refused.fix);
  return json(200, { url: started.url }, started.setCookie === undefined ? {} : { "set-cookie": started.setCookie });
}

/**
 * `GET /t/<team id>/github/v1/web/again?return&install`: Connect again, from the page a way back that couldn't finish
 * shows: straight on to GitHub with a fresh round, or back to `return` saying why not. Its session as `againSession`
 * reads it; the session cookie is Strict and the link is on the web app's own host, so only that page's click has it.
 */
export async function againRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const back = returnPath(asked.url.searchParams.get("return"));
  const toPage = (said: Record<string, string>) => redirect(webAddress(service.config, back, said));
  if (!deps.app) return toPage({ github: "failed", why: `${NOT_SET_UP}.` });
  if (!asked.caller?.person) return toPage({ github: "failed", why: "Only a person connects their own GitHub: sign in to the web app as yourself." });
  const install = asked.url.searchParams.get("install");
  const started = await start(deps, asked, service, back, install === "true" ? true : install === "false" ? false : undefined);
  if ("refused" in started) return started.refused.code === "already_connected" ? toPage({ github: "connected" }) : toPage({ github: "failed", why: `${started.refused.message} ${started.refused.fix}` });
  return redirect(started.url, started.setCookie === undefined ? {} : { "set-cookie": started.setCookie });
}

/**
 * Connect again's session: the web app's, but a browser that isn't signed in to the workspace (another browser, a
 * session that ended) goes back to the page, which signs it in, rather than to a refusal in JSON.
 */
export function againSession(asked: Asked, service: Service): ReturnType<typeof webSession> {
  const toPage = () => redirect(webAddress(service.config, returnPath(asked.url.searchParams.get("return")), { github: "failed", why: "Sign in to fleetd in this browser, then connect GitHub again." }));
  const found = webSession(asked, service);
  if (found instanceof Response) return toPage();
  return { ...found, holds: found.holds.then((held) => (held ? toPage() : undefined)) };
}

const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers } });

/** A round for the caller, back to `back`: GitHub's page to go to and the trip's cookie, or why not. */
async function start(deps: Deps, asked: Asked, service: Service, back: string, asking: boolean | undefined): Promise<Started> {
  const app = deps.app;
  const caller = asked.caller;
  const person = caller?.person;
  if (!app) return refused(503, "failed", `${NOT_SET_UP}.`, `Write to ${SUPPORT_EMAIL}.`);
  if (!caller || !person) return refused(403, "forbidden", "Only a person connects their own GitHub.", "Sign in to the web app as yourself.");
  const admin = administrator(caller);
  const team = asked.team;
  const { mine, has } = await service.db.transaction(team, async (tx) => ({ mine: await account(tx, person.personId), has: await installed(tx) }));
  const install = asking ?? (admin && !has);
  if (install && !admin) return refused(403, "forbidden", "Only the workspace's owners and admins install fleetd's GitHub App.", "Ask an owner or admin of the workspace to connect its GitHub.");
  if (mine && mine.lapsed !== true) {
    if (!install) return refused(409, "already_connected", `Your GitHub is connected as ${mine.login}.`, "Nothing to do; add repositories from the picker if you need more.");
    try {
      return await openRound(deps, service, team, person.personId, back);
    } catch (error) {
      if (error instanceof InstallRefusal) return refused(error.status, error.status === 403 ? "forbidden" : "failed", error.message, error.fix);
      throw error;
    }
  }
  const secret = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const now = service.clock.now();
  await service.db.transaction(team, async (tx) => {
    // One open at a time per person: a new one replaces theirs.
    await tx`delete from github_web_rounds where person_id = ${person.personId}`;
    await tx`insert into github_web_rounds (state_hash, person_id, install, return_path, expires_ms)
      values (${hashOf(secret)}, ${person.personId}, ${install}, ${back}, ${now + WEB_ROUND_MS})`;
  });
  const q = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: webCallback(service),
    state: `${team}.${secret}`,
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
  });
  const c = cookies(service);
  return { url: `${deps.endpoints.web}/login/oauth/authorize?${q}`, setCookie: c.set(c.github, `${secret}.${verifier}`, WEB_ROUND_MS / 1000, "Lax") };
}

type Round = { person: string; install: boolean; back: string; expired: boolean };

/**
 * The round the state names: its person, whether to install, the path to go back to, and whether it is over the hour.
 * Taken once, by the browser that holds its secret; `peek` only reads it, for the line a browser without it is shown.
 */
async function findRound(service: Service, team: string, secret: string, peek = false): Promise<Round | undefined> {
  type Row = { person_id: string; install: boolean; return_path: string; expires_ms: string };
  const [row] = await service.db.transaction(team, (tx) =>
    peek
      ? tx<Row[]>`select person_id, install, return_path, expires_ms from github_web_rounds where state_hash = ${hashOf(secret)}`
      : tx<Row[]>`delete from github_web_rounds where state_hash = ${hashOf(secret)} returning person_id, install, return_path, expires_ms`,
  );
  if (!row) return undefined;
  return { person: row.person_id, install: row.install, back: row.return_path, expired: Number(row.expires_ms) <= service.clock.now() };
}

/** Why a way back couldn't finish, as its page says it. */
export const LOST = {
  expired: `Connecting GitHub took too long: GitHub sent you back more than ${WEB_ROUND_MS / 60_000} minutes after you started. Nothing was connected.`,
  browser: "You started connecting GitHub in another browser, so this one can't finish it. Nothing was connected.",
  over: "This GitHub connection already finished, or a newer one replaced it. Nothing was connected.",
  unknown: "fleetd didn't start this GitHub connection, so nothing was connected.",
} as const;

/** `GET /web/github/callback`: GitHub's code traded for the person's tokens, then the install page or back to the page. */
export async function callbackRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const c = cookies(service);
  const clear = c.clear(c.github);
  const go = (location: string) => new Response(null, { status: 302, headers: { location, "set-cookie": clear, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  // A way back that can't finish: why, and Connect again, a fresh round from the same page (./web.ts `againRoute`).
  // The round's own return and install when it is known, so the new round is the same trip.
  const lost = (why: keyof typeof LOST, team?: string, round?: Round) => {
    const query = { return: round?.back ?? (team === undefined ? "/" : webGithubPath(team)), ...(round ? { install: String(round.install) } : {}) };
    const again = team === undefined ? undefined : `/t/${team}${AGAIN_PATH}?${new URLSearchParams(query)}`;
    return plainPage(400, "GitHub didn't connect", LOST[why], again === undefined ? ["Back to fleetd", "/"] : ["Connect again", again], { "set-cookie": clear });
  };
  const q = asked.url.searchParams;
  const state = q.get("state") ?? "";
  const dot = state.indexOf(".");
  const team = state.slice(0, dot);
  const secret = state.slice(dot + 1);
  if (dot < 0 || !isUuid(team) || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return lost("unknown");
  const held = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{64})$/.exec(cookie(asked.request, c.github) ?? "");
  if (!held || !same(secret, held[1] as string)) {
    // Not this browser's: read, never taken, so the browser that holds it still can (unless it is over the hour).
    const theirs = await findRound(service, team, secret, true);
    return lost(theirs === undefined ? "over" : theirs.expired ? "expired" : "browser", team, theirs);
  }
  const round = await findRound(service, team, secret);
  if (!round) return lost("over", team);
  if (round.expired) return lost("expired", team, round);
  const failed = (why: string) => go(webAddress(service.config, round.back, { github: "failed", why }));
  if (q.get("error") !== null) return failed(q.get("error") === "access_denied" ? "Cancelled on GitHub: nothing was connected." : "GitHub didn't sign you in.");
  const code = q.get("code") ?? "";
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) return failed("GitHub didn't send a code.");
  if (!deps.app) return failed(`${NOT_SET_UP}.`);
  try {
    const p = await service.db.transaction(team, (tx) => getPerson(tx, round.person));
    if (!p || p.removedAt !== undefined) return failed("You aren't in that workspace any more.");
    await connect(deps, service, team, round.person, code, held[2] as string, webCallback(service));
    if (!round.install) return go(webAddress(service.config, round.back, { github: "connected" }));
    return go((await openRound(deps, service, team, round.person, round.back)).url);
  } catch (error) {
    if (error instanceof InstallRefusal) return failed(`${error.message} ${error.fix}`);
    if (error instanceof GithubError) return failed(`${error.message}. Try again in a while.`);
    throw error;
  }
}

/** `GET /github/v1/repos` (a key) or `/t/<team id>/github/v1/repos` (the session): `{ repos, truncated? }`. */
export async function reposRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  if (!asked.caller) return refusal(401, "unauthorized", "You need to be signed in to this workspace.", "Sign in again.");
  if (!deps.app) return refusal(503, "failed", `${NOT_SET_UP}.`, `Write to ${SUPPORT_EMAIL}.`);
  try {
    const found = await teamRepos(deps, service, asked.team);
    if (!found) return refusal(404, "not_found", "fleetd's GitHub App isn't installed for this workspace yet.", "An owner or admin connects the workspace's GitHub.");
    return json(200, { repos: found.repos, ...(found.truncated ? { truncated: true } : {}) });
  } catch (error) {
    // A 503, never a 502: a proxy in front of the service may swap a 502 for a page of its own, and the picker would
    // get HTML instead of the line to show.
    if (error instanceof GithubError) return refusal(503, "failed", error.message, "Try again in a while.");
    throw error;
  }
}

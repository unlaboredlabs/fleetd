// A team connects GitCafe or Origin by installing fleetd's own app there. Only here: a self-hosted workspace's
// admin makes an app of their own instead (fleetd's hub/host_apps, `host_app_guide`, `host_app_key_set`,
// `host_app_install`).
//
//   POST https://<team>.<base>/hosts/v1/install            { host }            an owner's or admin's device: the page to open
//   POST https://app.<base>/t/<team id>/hosts/v1/install   { host, return? }   the same from the web app, back to its page
//   GET  https://app.<base>/oauth/hosts/start      that page: on to the host, for the person who pressed Connect
//   GET  https://accounts.<base>/gitcafe/signin    where GitCafe's sign-in comes back (the app's redirect URI)
//   GET  https://accounts.<base>/gitcafe/setup     where GitCafe sends the browser after the install (the app's setup URL)
//   GET  https://accounts.<base>/origin/setup      where Origin sends the browser after the install (the app's callback)
//   GET  https://app.<base>/oauth/hosts/gitcafe/signin, /oauth/hosts/gitcafe/setup, /oauth/hosts/origin/setup
//                                                  where those three pass the browser on to, and where each step is taken
//
// A connect belongs to the person who pressed Connect: every page of it asks first whose browser it is.
// The page fleetd answers is its own, on the web app's host, where the browser's fleetd sign-in is: it goes on to the
// host only in a browser signed in to fleetd as that person, in that workspace. The hosts send the browser back to the
// accounts host, the address their apps are registered with, which holds no sign-in and only passes it on to the web
// app's host; there the same question is asked before a step is taken. With no fleetd sign-in, that first; signed in
// as anyone else, refused, and on a way back the round ends with nothing bound.
//
// An installation id comes back in the browser's address, where anyone can type any id: it is never enough. Each
// connect is a round of one person of one team: a `state` (`<team id>.<secret>`, kept as its hash in
// `host_install_rounds`, used once, within the hour), and what the host itself proves about the installation:
//
// - Origin signs a receipt for the approval (./origin_facts.ts). fleetd binds the installation the receipt names, never
//   the address's, once the receipt is Origin's own (signature, kind), for fleetd's app, not ended, never seen before
//   (its one-time id, kept 24 hours in `host_deliveries`) and carries this round's state; and fleetd's own key reads
//   that installation at Origin as one of fleetd's app.
// - GitCafe signs nothing on the way back, so three proofs must all hold: the round's state is unused; GitCafe's
//   signed `installation.created` event for that id has arrived (./webhook.ts) and is fresh by the event's own time
//   (GitCafe can send an old event again for 30 days, signed anew: one from before the round is no proof); and the
//   admin that event names is the person, known because they signed in at GitCafe for this round before its install
//   page was shown. Then fleetd's own key reads the installation as one of fleetd's app. Short of all three, nothing
//   is bound, and the page says so. An installation made before the round has no fresh event: it is uninstalled at
//   GitCafe and installed again from fleetd.
//
// A team has one installation on each host, and an installation is one team's: a second connect is refused until the
// first is disconnected, and an installation another workspace bound is refused. Everything a round needs is in its
// row, so any instance takes the next step, and the binding is one transaction that takes the round with it: it
// happens once or not at all. A webhook alone never binds (./webhook.ts only keeps that the event came).
import { createHash, randomBytes } from "node:crypto";
import { APP_HOSTS, type AppHost, hostName, type Installation, missingOf } from "fleetd/hub/host_apps/rules";
import { type Asked, type Caller, isUuid, type Service, type Tx } from "../area.ts";
import { InstallRefusal, webGithubPath, webReturnOf } from "../github/install.ts";
import { administrator } from "../github/tools.ts";
import { getPerson } from "../people/store.ts";
import { settingsPath } from "../settings_path.ts";
import { signedIn } from "../plugs/sign_in.ts";
import { accountsOrigin, returnPath, webAddress } from "../web/origin.ts";
import { plainPage } from "../web/page.ts";
import { body, hashOf } from "../web/request.ts";
import { HostError, readInstallation, send } from "./app.ts";
import { type AppConfig, type Deps, hosts, KITS } from "./deps.ts";
import * as cafe from "./gitcafe_facts.ts";
import { kidOf, verifyJwt } from "./jose.ts";
import * as origin from "./origin_facts.ts";
import { bound } from "./rows.ts";

/** How long a connect's state is good for. */
export const ROUND_MS = 60 * 60_000;
/** How far GitCafe's clock may be behind fleetd's for an event made right after the round opened to still count as after it. */
export const SKEW_MS = 60_000;
/** How often the page that waits for GitCafe's event asks again by itself. */
const WAIT_SECONDS = 3;

export const SIGNIN_PATH = "/gitcafe/signin";
export const SETUP_PATH: Record<AppHost, string> = { gitcafe: "/gitcafe/setup", origin: "/origin/setup" };
/** On the web app's host, where the browser's fleetd sign-in is: the page a connect opens, and where each way back is passed on to. */
export const START_PATH = "/oauth/hosts/start";
export const WEB_SIGNIN_PATH = "/oauth/hosts/gitcafe/signin";
export const WEB_SETUP_PATH: Record<AppHost, string> = { gitcafe: "/oauth/hosts/gitcafe/setup", origin: "/oauth/hosts/origin/setup" };

/** The nonce of a round's sign-in: of the round's secret, so the ID token that comes back is this round's and no other's. */
const nonceOf = (secret: string) => createHash("sha256").update(`fleetd gitcafe sign-in\u0000${secret}`).digest("base64url");
const json = (status: number, answer: unknown) => Response.json(answer, { status, headers: { "cache-control": "no-store" } });
const isHost = (v: unknown): v is AppHost => typeof v === "string" && (APP_HOSTS as readonly string[]).includes(v);

const again = (host: AppHost) => `Connect ${hostName(host)} again from ${settingsPath("Connections")} in fleetd.`;
const notAdmin = (host: AppHost) =>
  new InstallRefusal(403, `Only the workspace's owners and admins connect its ${hostName(host)}.`, `Ask an owner or admin; they connect ${hostName(host)} from ${settingsPath("Connections")}.`);
const unknownRound = (host: AppHost) => new InstallRefusal(400, "This page wasn't opened from fleetd, or it was used or is over an hour old.", again(host));

/** Where the host sends the browser back to after an install, on the accounts host: what the app is registered with there. */
export const setupUrl = (service: Service, host: AppHost) => `${accountsOrigin(service.config)}${SETUP_PATH[host]}`;
const signinUrl = (service: Service) => `${accountsOrigin(service.config)}${SIGNIN_PATH}`;

/** The host's own page that installs fleetd's app, carrying a round's state. */
function installPage(deps: Deps, service: Service, host: AppHost, app: AppConfig, state: string): string {
  const page = KITS[host].installUrl(deps.endpoints[host], { appId: app.appId, ...(app.slug === undefined ? {} : { slug: app.slug }), ...(host === "origin" ? { redirect: setupUrl(service, host) } : {}) });
  if (page === undefined) throw new HostError(`fleetd's ${hostName(host)} app has no install page`);
  return `${page}${page.includes("?") ? "&" : "?"}state=${encodeURIComponent(state)}`;
}

/**
 * Opens a round for `person`, an owner or admin of the team, and answers the page to open: fleetd's own (START_PATH),
 * which sends only `person`'s browser on to the host.
 */
export async function openRound(deps: Deps, service: Service, team: string, person: string, host: AppHost, webReturn?: string): Promise<{ url: string }> {
  const app = deps.apps[host];
  const name = hostName(host);
  if (!app) throw new InstallRefusal(404, `fleetd's ${name} app isn't set up on this service.`, "Nothing to connect.");
  const secret = randomBytes(32).toString("base64url");
  const verifier = host === "gitcafe" ? randomBytes(48).toString("base64url") : null;
  const now = service.clock.now();
  await service.db.transaction(team, async (tx) => {
    const p = await getPerson(tx, person);
    if (!p || p.removedAt !== undefined || (p.role !== "owner" && p.role !== "admin")) throw notAdmin(host);
    const b = await bound(tx, host);
    if (b?.state === "connected") throw new InstallRefusal(409, `This workspace is already connected to ${b.account} on ${name}.`, `Disconnect it in ${settingsPath("Connections")} first to connect another.`);
    if (b) throw new InstallRefusal(409, `This workspace is still disconnecting from ${b.account} on ${name}.`, `Finish that in ${settingsPath("Connections")} first.`);
    // One open at a time per person and host: a new one replaces theirs.
    await tx`delete from host_install_rounds where person_id = ${person} and host = ${host}`;
    await tx`delete from host_install_rounds where expires_ms <= ${now}`;
    await tx`insert into host_install_rounds (state_hash, host, person_id, opened_ms, expires_ms, web_return, verifier)
      values (${hashOf(secret)}, ${host}, ${person}, ${now}, ${now + ROUND_MS}, ${webReturn ?? null}, ${verifier})`;
  });
  return { url: webAddress(service.config, START_PATH, { host, state: `${team}.${secret}` }) };
}

/** Opens a round for the caller: an owner's or admin's own device. */
export async function begin(deps: Deps, service: Service, team: string, caller: Caller | undefined, host: AppHost, webReturn?: string): Promise<{ url: string }> {
  if (!caller || !administrator(caller) || !caller.person) throw notAdmin(host);
  return openRound(deps, service, team, caller.person.personId, host, webReturn);
}

/**
 * `POST /hosts/v1/install` `{ host }`, with an owner's or admin's device key: `{ url }` to open in the browser, whose
 * way back ends on a page of its own. `web`: from the web app, with `{ host, return? }`, whose way back goes back to
 * the web app. 404 for a host whose app isn't set up on the service, as if the address weren't there.
 */
export async function installRoute(deps: Deps, asked: Asked, service: Service, web = false): Promise<Response> {
  const nothing = () => json(404, { code: "not_found", message: "Nothing is here." });
  if (asked.request.method !== "POST" || Object.keys(deps.apps).length === 0) return nothing();
  const bytes = await body(asked.request, 16 * 1024);
  let sent: { host?: unknown; return?: unknown } | null;
  try {
    sent = bytes === undefined || bytes.length === 0 ? null : (JSON.parse(Buffer.from(bytes).toString("utf8")) as typeof sent);
  } catch {
    sent = null;
  }
  if (!sent || typeof sent !== "object" || !isHost(sent.host) || (sent.return !== undefined && typeof sent.return !== "string")) {
    return json(400, { code: "invalid", message: "This request isn't `{ host, return? }` with a host of `gitcafe` or `origin`.", fix: "Reload the page, then try again." });
  }
  const host = sent.host;
  // An app the workspace made itself is installed from its own page (`host_app_install` takes it from there).
  if (!deps.apps[host] || deps.apps[host].own) return nothing();
  let webReturn: string | undefined;
  if (web) {
    const back = sent.return === undefined ? webGithubPath(asked.team) : webReturnOf(service, sent.return);
    if (back === null) return json(400, { code: "invalid", message: `${hostName(host)} only comes back to a page of fleetd's web app.`, fix: "Reload the page, then try again." });
    webReturn = back;
  }
  try {
    return json(200, await begin(deps, service, asked.team, asked.caller, host, webReturn));
  } catch (error) {
    if (error instanceof InstallRefusal) return json(error.status, { code: error.status === 403 ? "forbidden" : "failed", message: error.message, fix: error.fix });
    if (error instanceof HostError) return json(503, { code: "failed", message: error.message, fix: "Try again in a while." });
    throw error;
  }
}

// --- a round ---

type Round = { team: string; secret: string; host: AppHost; person: string; openedMs: number; webReturn?: string; verifier?: string; subject?: string; installationId?: string };

/** The round its state names, left where it is: its steps read it, and the binding takes it. Throws when it is no round of `host`, used or old. */
async function round(service: Service, host: AppHost, state: string): Promise<Round> {
  const dot = state.indexOf(".");
  const team = state.slice(0, dot);
  const secret = state.slice(dot + 1);
  if (dot < 0 || !isUuid(team) || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw unknownRound(host);
  type Row = { host: string; person_id: string; opened_ms: string; expires_ms: string; web_return: string | null; verifier: string | null; subject: string | null; installation_id: string | null };
  const [row] = await service.db.transaction(
    team,
    (tx) => tx<Row[]>`select host, person_id, opened_ms, expires_ms, web_return, verifier, subject, installation_id from host_install_rounds where state_hash = ${hashOf(secret)}`,
  );
  if (!row || row.host !== host || Number(row.expires_ms) <= service.clock.now()) throw unknownRound(host);
  return {
    team,
    secret,
    host,
    person: row.person_id,
    openedMs: Number(row.opened_ms),
    ...(row.web_return === null ? {} : { webReturn: row.web_return }),
    ...(row.verifier === null ? {} : { verifier: row.verifier }),
    ...(row.subject === null ? {} : { subject: row.subject }),
    ...(row.installation_id === null ? {} : { installationId: row.installation_id }),
  };
}

/** Ends a round that came to nothing: its state is used. */
const end = (service: Service, r: Round) => service.db.transaction(r.team, (tx) => tx`delete from host_install_rounds where state_hash = ${hashOf(r.secret)}`).then(() => undefined);

/**
 * Binds `installation`, which fleetd's own key just read at the host, to the round's team, and takes the round: one
 * transaction, so it happens once on whichever instance gets there, and a restart before it leaves the round as it
 * was. `once`: an id that must never have been seen (Origin's receipt's). Throws why not; the round is used either way.
 */
async function bind(service: Service, r: Round, installation: Installation, once?: string): Promise<void> {
  const name = hostName(r.host);
  const now = service.clock.now();
  const refused = await service.db.transaction(r.team, async (tx: Tx): Promise<InstallRefusal | undefined> => {
    const taken = await tx`delete from host_install_rounds where state_hash = ${hashOf(r.secret)} and expires_ms > ${now} returning 1 as taken`;
    if (taken.length === 0) return unknownRound(r.host);
    if (once !== undefined) {
      const first = await tx`insert into host_deliveries (host, delivery_id, installation_id, event_type, seen_ms) values (${r.host}, ${once}, ${installation.id}, 'receipt', ${now}) on conflict do nothing returning 1 as first`;
      if (first.length === 0) return new InstallRefusal(400, `${name}'s receipt for this install was used before.`, again(r.host));
    }
    // Still the team's owner or admin, now that the host has answered.
    const p = await getPerson(tx, r.person);
    if (!p || p.removedAt !== undefined || (p.role !== "owner" && p.role !== "admin")) return notAdmin(r.host);
    const b = await bound(tx, r.host);
    if (b) return new InstallRefusal(409, `This workspace is already connected to ${b.account} on ${name}.`, `Disconnect it in ${settingsPath("Connections")} first to connect another.`);
    const mine = await tx`insert into host_install_teams (host, installation_id) values (${r.host}, ${installation.id}) on conflict do nothing returning 1 as mine`;
    if (mine.length === 0) {
      return new InstallRefusal(409, `Another fleetd workspace is connected to that installation on ${name}.`, `It is disconnected there first, or fleetd's app is installed on another account.`);
    }
    const missing = missingOf(KITS[r.host].scopes.app, installation.scopes);
    await tx`insert into host_installations (host, installation_id, app_id, account, actor_id, bound_by, bound_ms, state, held, missing)
      values (${r.host}, ${installation.id}, ${installation.appId}, ${installation.account}, ${installation.actorId ?? null}, ${r.person}, ${now}, 'connected', ${installation.held ?? null}, ${JSON.stringify(missing)}::text::jsonb)`;
    return undefined;
  });
  if (refused) throw refused;
}

/** The installation as fleetd's own key reads it, when it is one of fleetd's app that is still there. Throws otherwise. */
async function ours(deps: Deps, service: Service, host: AppHost, app: AppConfig, id: string): Promise<Installation> {
  const name = hostName(host);
  if (id === app.ownInstallation) throw new InstallRefusal(409, `That is fleetd's own installation on ${name}, which no workspace connects.`, "Install fleetd's app on another account.");
  const read = await readInstallation(deps, service, host, id);
  if (read.kind === "refused") throw new HostError(read.why, true);
  if (read.kind === "gone" || read.installation.appId !== app.appId) {
    throw new InstallRefusal(404, `${name} has no installation of fleetd's app by that id.`, again(host));
  }
  return read.installation;
}

// --- pages ---

const openFleetd = (service: Service): [string, string] => ["Open fleetd", webAddress(service.config, "/")];
const backTo = (service: Service, r: { webReturn?: string } | undefined): [string, string] =>
  r?.webReturn !== undefined ? ["Back to fleetd", webAddress(service.config, r.webReturn)] : openFleetd(service);
const toWeb = (service: Service, path: string, saidAs: Record<string, string>) =>
  new Response(null, { status: 302, headers: { location: webAddress(service.config, path, saidAs), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
const onward = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

function connectedPage(service: Service, r: Round, account: string): Response {
  if (r.webReturn !== undefined) return toWeb(service, r.webReturn, { [r.host]: "installed" });
  return plainPage(200, `${hostName(r.host)} is connected`, `fleetd now works on ${account}'s repos for your workspace. Go back to fleetd; you can close this tab.`, openFleetd(service));
}

/** What a step that failed answers: the refusal's words on a page, or back to the web app with them. A host that didn't answer is a 503 the person can reload. */
function failedPage(service: Service, host: AppHost, r: Round | undefined, error: unknown): Response {
  const name = hostName(host);
  const why = error instanceof InstallRefusal ? `${error.message} ${error.fix}` : error instanceof HostError ? `${error.message}. Nothing was connected; reload this page in a while.` : undefined;
  if (why === undefined) throw error;
  if (error instanceof InstallRefusal && r?.webReturn !== undefined) return toWeb(service, r.webReturn, { [host]: "failed", why });
  return plainPage(error instanceof InstallRefusal ? error.status : 503, `${name} isn't connected`, why, backTo(service, r));
}

const nothingHere = (what: string) => plainPage(404, "Nothing is here", what);

/** Installed from the host's own pages, not from fleetd: nothing says which workspace it is for, so nothing is bound. */
const finishInFleetd = (service: Service, host: AppHost) =>
  plainPage(
    200,
    "Finish in fleetd",
    `fleetd's app is on ${hostName(host)}, but not connected to a workspace, as this page wasn't opened from fleetd. An owner or admin connects ${hostName(host)} from ${settingsPath("Connections")} in fleetd.`,
    openFleetd(service),
  );

// --- whose browser ---

const notYours = (host: AppHost, email: string, line: string) =>
  plainPage(403, "This isn't your connection", `You're signed in to fleetd as ${email}, and someone else pressed Connect for ${hostName(host)}. ${line}`);

/** A page's own path with what was sent to it, for the browser to come back to: `names` of the address's query, in their order. */
function pathOf(path: string, q: URLSearchParams, names: readonly string[]): string {
  const sent = new URLSearchParams();
  for (const name of names) if (q.get(name) !== null) sent.set(name, q.get(name) as string);
  return `${path}?${sent}`;
}

/**
 * A way back's question before its step: is this browser signed in to fleetd as the round's person, in its workspace?
 * Undefined when it is. Else the page to answer: the way to a fleetd sign-in and back to `path`; or, signed in as
 * anyone else, a refusal, and the round ends with nothing bound.
 */
async function comesBack(asked: Asked, service: Service, r: Round, path: string): Promise<Response | undefined> {
  const name = hostName(r.host);
  const browser = await signedIn(asked, service, r.team, r.person, path);
  if (browser instanceof Response) {
    // Signed out of fleetd on the way: the sign-in page brings a browser back to a short path only, and what a host sends can be long.
    if (browser.status === 302 && returnPath(path) !== path) {
      return plainPage(400, `${name} isn't connected`, `This browser was signed out of fleetd while you were at ${name}, so nothing was connected. Sign in to fleetd here, then connect ${name} again from ${settingsPath("Connections")}.`, ["Sign in to fleetd", "/web/sign-in"]);
    }
    return browser;
  }
  if (browser.theirs) return undefined;
  await end(service, r);
  return notYours(r.host, browser.email, "Only they can finish it, so nothing was connected. If they sent you a link, don't use it.");
}

/**
 * `GET /oauth/hosts/start?host&state` on the web app's host: the page a connect opens. On to the host for the person
 * who pressed Connect: GitCafe's sign-in first (who they are there, nothing else), which goes on to its install page;
 * Origin's install page. Anyone else is refused, and the round stays good for the person it is for.
 */
export async function startRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const q = asked.url.searchParams;
  const host = q.get("host");
  const app = isHost(host) ? deps.apps[host] : undefined;
  if (asked.request.method !== "GET" || !isHost(host) || !app) return nothingHere("This address opens a connect that was started in fleetd.");
  let r: Round | undefined;
  try {
    r = await round(service, host, q.get("state") ?? "");
    const state = `${r.team}.${r.secret}`;
    const browser = await signedIn(asked, service, r.team, r.person, pathOf(START_PATH, q, ["host", "state"]));
    if (browser instanceof Response) return browser;
    if (!browser.theirs) return notYours(host, browser.email, `Only they can finish it. If they sent you this link, don't go on: it would give their workspace your ${hostName(host)} account.`);
    // GitCafe's sign-in until it was finished for this round, then its install page.
    if (host === "gitcafe" && r.verifier !== undefined) {
      return onward(cafe.authorizeUrl(deps.endpoints.gitcafe, { clientId: app.clientId ?? "", redirect: signinUrl(service), state, verifier: r.verifier, nonce: nonceOf(r.secret) }));
    }
    return onward(installPage(deps, service, host, app, state));
  } catch (error) {
    return failedPage(service, host, r, error);
  }
}

/**
 * A host's way back on the accounts host, the address its app is registered with: on to the same step on the web
 * app's host (`to`), where the browser's fleetd sign-in is, with what the host sent. Nothing is read or bound here.
 */
export function passOnRoute(deps: Deps, asked: Asked, service: Service, host: AppHost, to: string): Response {
  if (asked.request.method !== "GET" || !deps.apps[host]) return nothingHere(`This address takes ${hostName(host)}'s way back to fleetd.`);
  return onward(`${webAddress(service.config, to)}${asked.url.search}`);
}

// --- GitCafe ---

/**
 * `GET /oauth/hosts/gitcafe/signin?code&state` on the web app's host: the way back from GitCafe's sign-in, in the
 * browser of the round's person. Keeps who signed in on the round (GitCafe's own id for the account, from an ID token
 * GitCafe signed for this round), and goes on to GitCafe's install page for fleetd's app. Nothing of the person's is
 * asked for but who they are.
 */
export async function signinRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const app = deps.apps.gitcafe;
  if (asked.request.method !== "GET" || !app) return nothingHere("This address takes GitCafe's way back after signing in.");
  const q = asked.url.searchParams;
  let r: Round | undefined;
  try {
    r = await round(service, "gitcafe", q.get("state") ?? "");
    const refused = await comesBack(asked, service, r, pathOf(WEB_SIGNIN_PATH, q, ["state", "code", "error"]));
    if (refused) return refused;
    const code = q.get("code") ?? "";
    if (code === "" || code.length > 2000 || r.verifier === undefined || r.subject !== undefined) {
      await end(service, r);
      throw new InstallRefusal(400, q.get("error") ? "The sign-in at GitCafe wasn't finished." : "This sign-in was used before, or GitCafe sent no code.", again("gitcafe"));
    }
    const ep = deps.endpoints.gitcafe;
    // The code works once at GitCafe: without its keys in hand the answer couldn't be checked, so it isn't spent yet.
    if ((await hosts(service).keys.keys(`${ep.api}${cafe.SIGN_IN.keys}`)).length === 0) throw new HostError("GitCafe's sign-in keys can't be read", true);
    const got = await send(deps, "gitcafe", "POST", cafe.SIGN_IN.token, { form: cafe.tokenForm({ clientId: app.clientId ?? "", redirect: signinUrl(service), code, verifier: r.verifier }) });
    if (got.status >= 500 || got.status === 429) throw new HostError(`GitCafe didn't answer for the sign-in (HTTP ${got.status})`, true);
    const idToken = got.status === 200 ? (got.body as { id_token?: unknown } | null)?.id_token : undefined;
    const jwt = typeof idToken === "string" ? verifyJwt(idToken, await hosts(service).keys.keys(`${ep.api}${cafe.SIGN_IN.keys}`, kidOf(idToken)), cafe.SIGN_IN.algs) : undefined;
    const subject = jwt && cafe.subjectOf(jwt, { issuer: cafe.issuerOf(ep), clientId: app.clientId ?? "", nonce: nonceOf(r.secret), nowS: Math.floor(service.clock.now() / 1000) });
    if (subject === undefined) {
      await end(service, r);
      throw new InstallRefusal(400, "GitCafe didn't confirm who signed in.", again("gitcafe"));
    }
    const secret = r.secret;
    // Once: the verifier goes as the subject comes, so a second arrival finds neither to use.
    const kept = await service.db.transaction(
      r.team,
      (tx) => tx`update host_install_rounds set subject = ${subject}, verifier = null where state_hash = ${hashOf(secret)} and subject is null and verifier is not null returning 1 as kept`,
    );
    if (kept.length === 0) throw unknownRound("gitcafe");
    return onward(installPage(deps, service, "gitcafe", app, `${r.team}.${r.secret}`));
  } catch (error) {
    return failedPage(service, "gitcafe", r, error);
  }
}

/** GitCafe's signed `installation.created` for `id`, as ./webhook.ts kept each: when it happened by GitCafe, and who did it. */
async function createdEvents(service: Service, id: string): Promise<{ atMs: number; actor?: string }[]> {
  const rows = await service.db.sql<{ event_ms: string | null; actor: string | null }[]>`
    select event_ms, actor from host_deliveries where host = 'gitcafe' and installation_id = ${id} and event_type = ${cafe.CREATED} and event_ms is not null order by event_ms desc`;
  return rows.map((row) => ({ atMs: Number(row.event_ms), ...(row.actor === null ? {} : { actor: row.actor }) }));
}

/**
 * `GET /oauth/hosts/gitcafe/setup?installation_id&state` on the web app's host: where GitCafe's setup URL is passed on
 * to. Binds only in the browser of the round's person, when the round's state is unused, GitCafe's own signed event
 * says the installation was made after the round opened, and by the account that signed in for the round. Until the
 * event has come the page waits and asks again by itself; anything else binds nothing and says why.
 */
export async function cafeSetupRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const app = deps.apps.gitcafe;
  if (asked.request.method !== "GET" || !app) return nothingHere("This address takes GitCafe's way back after installing fleetd's app.");
  const q = asked.url.searchParams;
  const state = q.get("state") ?? "";
  if (state === "") return finishInFleetd(service, "gitcafe");
  let r: Round | undefined;
  try {
    r = await round(service, "gitcafe", state);
    const taken = r;
    const refused = await comesBack(asked, service, taken, pathOf(WEB_SETUP_PATH.gitcafe, q, ["installation_id", "state"]));
    if (refused) return refused;
    const id = q.get("installation_id") ?? "";
    if (!KITS.gitcafe.ids.installation.test(id)) throw new InstallRefusal(400, "GitCafe didn't say which installation this is.", again("gitcafe"));
    if (taken.subject === undefined) {
      await end(service, taken);
      throw new InstallRefusal(400, "This connect skipped the sign-in at GitCafe, so fleetd can't tell who installed the app.", again("gitcafe"));
    }
    // The round is about one installation: the first it came back with.
    const pinned = await service.db.transaction(
      taken.team,
      (tx) => tx`update host_install_rounds set installation_id = ${id} where state_hash = ${hashOf(taken.secret)} and (installation_id is null or installation_id = ${id}) returning 1 as pinned`,
    );
    if (pinned.length === 0) {
      await end(service, taken);
      throw new InstallRefusal(400, "This connect came back with another installation than before.", again("gitcafe"));
    }
    const events = await createdEvents(service, id);
    const fresh = events.filter((e) => e.atMs >= taken.openedMs - SKEW_MS);
    if (fresh.length === 0) {
      if (events.length > 0) {
        await end(service, taken);
        throw new InstallRefusal(
          409,
          "GitCafe says that installation was made before this connect began, so nothing proves it is yours to connect: nothing was connected.",
          `Uninstall fleetd's app on GitCafe, then connect again from ${settingsPath("Connections")} in fleetd, which installs it anew.`,
        );
      }
      // Not yet: GitCafe's event is on its way. The page asks again by itself until the round ends.
      return plainPage(
        200,
        "Waiting for GitCafe",
        "GitCafe hasn't confirmed the installation to fleetd yet. This page checks again by itself; it usually takes a few seconds. Nothing is connected until GitCafe confirms it.",
        backTo(service, taken),
        { refresh: String(WAIT_SECONDS) },
      );
    }
    if (!fresh.some((e) => e.actor === taken.subject)) {
      await end(service, taken);
      throw new InstallRefusal(
        403,
        "GitCafe says another account installed the app than the one you signed in with: nothing was connected.",
        `The admin who installs fleetd's app on GitCafe connects it from their own fleetd, signed in at GitCafe as themselves.`,
      );
    }
    const installation = await ours(deps, service, "gitcafe", app, id);
    await bind(service, taken, installation);
    return connectedPage(service, taken, installation.account);
  } catch (error) {
    return failedPage(service, "gitcafe", r, error);
  }
}

// --- Origin ---

/**
 * `GET /oauth/hosts/origin/setup?installation_receipt&state` on the web app's host: where Origin's callback is passed
 * on to. Binds the installation the receipt names, in the browser of the round's person, once the receipt is Origin's
 * own for fleetd's app, in time, new, and of a round of this state.
 */
export async function originSetupRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const app = deps.apps.origin;
  if (asked.request.method !== "GET" || !app) return nothingHere("This address takes Origin's way back after installing fleetd's app.");
  const q = asked.url.searchParams;
  const state = q.get("state") ?? "";
  const raw = q.get("installation_receipt") ?? "";
  if (raw === "" && state === "") return finishInFleetd(service, "origin");
  let r: Round | undefined;
  try {
    const ep = deps.endpoints.origin;
    const forged = () => new InstallRefusal(400, "This isn't a receipt Origin signed for fleetd's app, or it is over five minutes old: nothing was connected.", again("origin"));
    if (raw === "" || raw.length > 8000) throw forged();
    const keys = await hosts(service).keys.keys(`${ep.api}${origin.KEYS_PATH}`, kidOf(raw));
    // No keys at all is Origin not answering, not a forged receipt: the round waits for a reload.
    if (keys.length === 0) throw new HostError("Origin's keys can't be read", true);
    const jwt = verifyJwt(raw, keys, origin.RECEIPT.algs);
    const receipt = jwt && origin.receiptOf(jwt, { issuer: origin.issuerOf(ep), appId: app.appId, nowS: Math.floor(service.clock.now() / 1000) });
    if (!receipt || !KITS.origin.ids.installation.test(receipt.installationId)) throw forged();
    // The round is the one the receipt itself names; the address's state, when there, must be the same.
    if (state !== "" && state !== receipt.state) throw new InstallRefusal(400, "Origin's receipt is for another connect than this page's: nothing was connected.", again("origin"));
    r = await round(service, "origin", receipt.state);
    const refused = await comesBack(asked, service, r, pathOf(WEB_SETUP_PATH.origin, q, ["installation_receipt", "state"]));
    if (refused) return refused;
    // The installation is the receipt's, never the address's.
    const installation = await ours(deps, service, "origin", app, receipt.installationId);
    await bind(service, r, installation, `receipt:${receipt.jti}`);
    return connectedPage(service, r, installation.account);
  } catch (error) {
    return failedPage(service, "origin", r, error);
  }
}

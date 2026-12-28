// A team installs fleetd's GitHub App. A self-hosted hub's admin makes an App of their own instead (GitHub's manifest
// flow, which has no part here).
//
//   POST https://<team>.<base>/github/v1/install     an owner's or admin's device: GitHub's install page to open
//   POST https://app.<base>/t/<team id>/github/v1/install  { return? }   the same from the web app, back to its page
//   GET  https://accounts.<base>/github/setup        where GitHub sends the browser back (the App's Setup URL)
//   GET  https://accounts.<base>/github/existing?state  the person's own installations to use, or install another
//
// A round a device opened ends on a page of the accounts host's own, which says what came of it: the desktop and
// phone apps read the App again when they get the focus back. A round the web app opened goes back to the web app, in
// the tab GitHub's page was opened in: to `return` (a page of the web app's own origin, never another's) with what
// came of it. Without one, it goes back to Settings › Workspace › Connections on the team, which says what came of it too.
//
// An installation id comes back from GitHub in the browser's address, where anyone can type any id: it is never
// enough. The install page carries a `state` made for one person of one team (`<team id>.<secret>`, kept as its
// hash in `github_install_rounds`, used once, within the hour), so the address names who started it; and the
// installation is bound only once GitHub confirms, with that person's own GitHub token (their connection through the
// same App, ./people.ts), that their account reaches it (`/user/installations`) and administers the account it is
// installed on: that account is theirs, or they are an admin of that organization. A member of an organization who
// only reaches some of its repositories can't bind its installation, and with it tokens for every repository it
// takes.
//
// One installation bound by two teams: each binds it by the same proof, and each then gets tokens for it. Who
// administers the account on GitHub decides where its repositories may be worked on.
//
// An account the App is already on (installed for another workspace): GitHub's install page then only offers to
// configure it, on a page of GitHub's own that comes back with no state, so nothing could say which workspace it is
// for. So a round whose person's own token reaches an installation on an account they administer, not yet this
// team's, opens on a page of the accounts host first (`/github/existing`): "Use <account>"
// goes straight to the Setup URL with the round's state and that id, which binds by the same proof as GitHub's way
// back; "Another account" goes on to GitHub's install page as before.
import { randomBytes } from "node:crypto";
import { type Asked, type Caller, isUuid, type Service } from "../area.ts";
import { appJwt, appOf, bind, type Deps, githubOf, NOT_SET_UP, testApp } from "./app.ts";
import { GithubError } from "./client.ts";
import { account, userToken } from "./people.ts";
import { administrator } from "./tools.ts";
import { getPerson } from "../people/store.ts";
import { returnPath, teamOrigin, webAddress, webOrigin } from "../web/origin.ts";
import { esc, PAGE_CSP, pageHtml, plainPage } from "../web/page.ts";
import { body, hashOf } from "../web/request.ts";
import { SUPPORT_EMAIL } from "../support.ts";
import { settingsPath } from "../settings_path.ts";

/** How long an install page's state is good for. */
export const ROUND_MS = 60 * 60_000;
/** Pages of the person's installations read: GitHub lists 100 a page. */
const INSTALL_PAGES = 10;

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** A refusal the person reads in the app, or on the page the host sends them back to (../hosts/install.ts too). */
export class InstallRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fix: string,
  ) {
    super(message);
  }
}

/** Opens a round for the caller and answers GitHub's install page for fleetd's App, carrying its state. */
export async function begin(deps: Deps, service: Service, team: string, caller: Caller | undefined, webReturn?: string): Promise<{ url: string }> {
  if (!deps.app) throw new InstallRefusal(503, `${NOT_SET_UP}.`, `Write to ${SUPPORT_EMAIL}.`);
  if (!caller || !administrator(caller) || !caller.person) throw notAdmin();
  return await openRound(deps, service, team, caller.person.personId, webReturn);
}

const notAdmin = () => new InstallRefusal(403, "Only the workspace's owners and admins connect its GitHub.", `Ask an owner or admin; they install fleetd's GitHub App from ${settingsPath("Connections")}.`);

/**
 * The install page for `person`, an owner or admin of the team whose own GitHub is connected: a round of theirs, and
 * GitHub's page carrying its state. `webReturn`: the web app's path GitHub's way back goes on to (./web.ts).
 */
export async function openRound(deps: Deps, service: Service, team: string, person: string, webReturn?: string): Promise<{ url: string }> {
  const app = deps.app;
  if (!app) throw new InstallRefusal(503, `${NOT_SET_UP}.`, `Write to ${SUPPORT_EMAIL}.`);
  const secret = randomBytes(32).toString("base64url");
  const now = service.clock.now();
  await service.db.transaction(team, async (tx) => {
    const p = await getPerson(tx, person);
    if (!p || p.removedAt !== undefined || (p.role !== "owner" && p.role !== "admin")) throw notAdmin();
    const a = await account(tx, person);
    if (!a || a.lapsed === true) {
      throw new InstallRefusal(
        409,
        "Connect your own GitHub first: fleetd asks GitHub, as you, that you administer the account you install it on.",
        "Connect GitHub in Settings › Account › GitHub, then install again.",
      );
    }
    // One open at a time per person: a new one replaces theirs.
    await tx`delete from github_install_rounds where person_id = ${person}`;
    await tx`insert into github_install_rounds (state_hash, person_id, expires_ms, web_return) values (${hashOf(secret)}, ${person}, ${now + ROUND_MS}, ${webReturn ?? null})`;
  });
  const state = `${team}.${secret}`;
  // The person's own installations on accounts they administer, not yet this team's: a page to pick one first.
  const theirs = await existing(deps, service, team, person).catch(() => []);
  if (theirs.length > 0) return { url: `${accountsOrigin(service)}${EXISTING_PATH}?state=${encodeURIComponent(state)}` };
  return { url: installPage(deps, state) };
}

/** GitHub's install page for fleetd's App, carrying a round's state. */
const installPage = (deps: Deps, state: string) => `${deps.endpoints.web}/apps/${appOf(deps).slug}/installations/new?state=${encodeURIComponent(state)}`;

/** Where the accounts host answers a browser: GitHub's Setup URL and the page of the person's own installations. */
const accountsOrigin = (service: Service) => teamOrigin(service.config, "accounts");
export const EXISTING_PATH = "/github/existing";

/** Where the web app's GitHub page is for `team`: its Settings › Workspace › Connections, on that team (`?team=`). */
export const webGithubPath = (team: string) => `/?team=${encodeURIComponent(team)}#/settings/hub/github`;

/** A page of the web app to go back to: a path of its own, or a whole address on its origin. Null for anything else. */
export function webReturnOf(service: Service, raw: string): string | null {
  const origin = new URL(webOrigin(service.config)).origin;
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const path = `${url.pathname}${url.search}${url.hash}`;
  return returnPath(path) === path ? path : null;
}

/**
 * `POST /github/v1/install`, with an owner's or admin's device key: `{ url }` to open in the browser, whose way back
 * ends on a page of its own. `web`: from the web app, with `{ return? }`, whose way back goes back to the web app.
 */
export async function installRoute(deps: Deps, asked: Asked, service: Service, web = false): Promise<Response> {
  if (asked.request.method !== "POST") return json(404, { code: "not_found", message: "Nothing is here." });
  let webReturn: string | undefined;
  if (web) {
    const bytes = await body(asked.request, 16 * 1024);
    let sent: { return?: unknown } | null;
    try {
      sent = bytes === undefined ? null : bytes.length === 0 ? {} : JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      sent = null;
    }
    if (!sent || typeof sent !== "object" || (sent.return !== undefined && typeof sent.return !== "string")) {
      return json(400, { code: "invalid", message: "This request isn't `{ return? }`.", fix: "Reload the page, then try again." });
    }
    const back = sent.return === undefined ? webGithubPath(asked.team) : webReturnOf(service, sent.return);
    if (back === null) return json(400, { code: "invalid", message: "GitHub only comes back to a page of fleetd's web app.", fix: "Reload the page, then try again." });
    webReturn = back;
  }
  try {
    return json(200, await begin(deps, service, asked.team, asked.caller, webReturn));
  } catch (error) {
    if (error instanceof InstallRefusal) return json(error.status, { code: error.status === 403 ? "forbidden" : "failed", message: error.message, fix: error.fix });
    throw error;
  }
}

/** Who the person is on GitHub, as their own token says. */
async function whoAmI(deps: Deps, service: Service, token: string): Promise<{ login: string; id: number }> {
  const user = ((await githubOf(deps, service).rest("GET", "/user", { auth: { bearer: token } })) ?? {}) as { login?: unknown; id?: unknown };
  if (typeof user.login !== "string" || typeof user.id !== "number") throw new GithubError("GitHub didn't say who you are");
  return { login: user.login, id: user.id };
}

type Account = { login: string; type: "User" | "Organization"; id?: number };
const accountOf = (a: { login?: unknown; type?: unknown; id?: unknown } | undefined): Account => ({
  login: typeof a?.login === "string" ? a.login : "",
  type: a?.type === "Organization" ? "Organization" : "User",
  ...(typeof a?.id === "number" ? { id: a.id } : {}),
});

/** The installations of fleetd's App the person's own token reaches (`/user/installations`), each with its account. */
async function reachable(deps: Deps, service: Service, token: string): Promise<{ id: number; account: Account }[]> {
  const github = githubOf(deps, service);
  const out: { id: number; account: Account }[] = [];
  for (let page = 1; page <= INSTALL_PAGES; page++) {
    const body = ((await github.rest("GET", `/user/installations?per_page=100&page=${page}`, { auth: { bearer: token } })) ?? {}) as { installations?: unknown };
    const listed = Array.isArray(body.installations) ? (body.installations as { id?: unknown; account?: { login?: unknown; type?: unknown; id?: unknown } }[]) : [];
    for (const i of listed) if (typeof i.id === "number") out.push({ id: i.id, account: accountOf(i.account) });
    if (listed.length < 100) break;
  }
  return out;
}

/**
 * Why the person may not bind an installation on `account`, or undefined when they administer it: it is their own
 * user account, or GitHub says, asked with their own token, that they are an owner of that organization.
 */
async function notAdministered(deps: Deps, service: Service, token: string, me: { login: string; id: number }, account: Account): Promise<InstallRefusal | undefined> {
  if (account.type === "User") {
    return account.id === me.id ? undefined : new InstallRefusal(403, `That installation is on ${account.login}'s account, not ${me.login}'s.`, `${account.login} installs it from their own fleetd.`);
  }
  let role: { state?: unknown; role?: unknown } = {};
  try {
    role = ((await githubOf(deps, service).rest("GET", `/user/memberships/orgs/${encodeURIComponent(account.login)}`, { auth: { bearer: token } })) ?? {}) as typeof role;
  } catch (error) {
    if (!(error instanceof GithubError) || error.status === undefined || error.status >= 500) throw error;
  }
  if (role.state === "active" && role.role === "admin") return undefined;
  return new InstallRefusal(
    403,
    `GitHub says ${me.login} isn't an owner of ${account.login}: only an owner of an organization connects its installation to a workspace.`,
    `Ask an owner of ${account.login} on GitHub to install it from their fleetd.`,
  );
}

/**
 * The installations of fleetd's App the person could bind to `team` without installing anything: their own token
 * reaches each, it is on an account they administer, and it isn't the team's yet. None when their GitHub isn't
 * connected. The binding itself still goes through `prove`.
 */
export async function existing(deps: Deps, service: Service, team: string, person: string): Promise<{ id: number; account: string }[]> {
  const token = (await userToken(deps, service, team, person))?.token;
  if (token === undefined) return [];
  const listed = await reachable(deps, service, token);
  if (listed.length === 0) return [];
  const bound = new Set((await service.db.transaction(team, (tx) => tx<{ installation_id: string }[]>`select installation_id from github_installations`)).map((r) => Number(r.installation_id)));
  const open = listed.filter((i) => !bound.has(i.id));
  if (open.length === 0) return [];
  const me = await whoAmI(deps, service, token);
  const out: { id: number; account: string }[] = [];
  for (const i of open) if ((await notAdministered(deps, service, token, me, i.account)) === undefined) out.push({ id: i.id, account: i.account.login });
  return out;
}

/**
 * Binds `installation` to the person's team once GitHub confirms, with the person's own token, that they reach it and
 * administer its account. Throws why not, in words for the page.
 */
export async function prove(deps: Deps, service: Service, team: string, person: string, installation: number): Promise<{ account: string }> {
  const app = appOf(deps);
  const token = (await userToken(deps, service, team, person))?.token;
  if (token === undefined) throw new InstallRefusal(409, "Your GitHub isn't connected to fleetd any more.", "Connect GitHub in Settings › Account › GitHub, then install again.");
  const github = githubOf(deps, service, team);
  const me = await whoAmI(deps, service, token);
  if (!(await reachable(deps, service, token)).some((i) => i.id === installation)) {
    throw new InstallRefusal(403, `GitHub says ${me.login} can't reach that installation of fleetd's App.`, "Install it again from fleetd, signed in to GitHub as an admin of the account you install it on.");
  }
  let got: { account?: { login?: unknown; type?: unknown; id?: unknown } };
  try {
    got = ((await github.rest("GET", `/app/installations/${installation}`, { auth: { bearer: appJwt(app, service.clock.now()) } })) ?? {}) as typeof got;
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) throw new InstallRefusal(404, "GitHub doesn't know that installation of fleetd's App.", "Install it again from fleetd.");
    throw error;
  }
  // The account as the App's own read says, never the person's list: that is the one the binding names.
  const { login, type, ...rest } = accountOf(got.account);
  const refused = await notAdministered(deps, service, token, me, { login, type, ...rest });
  if (refused) throw refused;
  await service.db.transaction(team, async (tx) => {
    // Still the team's owner or admin, now that GitHub has answered.
    const p = await getPerson(tx, person);
    if (!p || p.removedAt !== undefined || (p.role !== "owner" && p.role !== "admin")) throw new InstallRefusal(403, "Only the workspace's owners and admins connect its GitHub.", "Ask an owner or admin of the workspace.");
    await bind(tx, { id: installation, account: login, type }, person, service.clock.now());
  });
  // Where it reaches, read now so the app shows it; one GitHub doesn't answer is read at its first use.
  await testApp(deps, service, team).catch(() => undefined);
  return { account: login };
}

/**
 * Takes the round its state names: the team and the person, once. Throws when it is no round, used or old. `peek`
 * reads it and leaves it for the Setup URL to take.
 */
async function takeRound(service: Service, state: string, peek = false): Promise<{ team: string; person: string; webReturn?: string }> {
  const dot = state.indexOf(".");
  const team = state.slice(0, dot);
  const secret = state.slice(dot + 1);
  const unknown = () => new InstallRefusal(400, "This page wasn't opened from fleetd, or it was used or is over an hour old.", `Install again from ${settingsPath("Connections")} in fleetd.`);
  if (dot < 0 || !isUuid(team) || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw unknown();
  const now = service.clock.now();
  type Row = { person_id: string; expires_ms: string; web_return: string | null };
  const [row] = await service.db.transaction(team, (tx) =>
    peek
      ? tx<Row[]>`select person_id, expires_ms, web_return from github_install_rounds where state_hash = ${hashOf(secret)}`
      : tx<Row[]>`delete from github_install_rounds where state_hash = ${hashOf(secret)} returning person_id, expires_ms, web_return`,
  );
  if (!row || Number(row.expires_ms) <= now) throw unknown();
  return { team, person: row.person_id, ...(row.web_return === null ? {} : { webReturn: row.web_return }) };
}

const page = (status: number, title: string, line: string) => plainPage(status, title, line);

/** Back to the web app's page that opened the round, with what came of it in the address. */
const toWeb = (service: Service, path: string, said: Record<string, string>) =>
  new Response(null, { status: 302, headers: { location: webAddress(service.config, path, said), "cache-control": "no-store", "referrer-policy": "no-referrer" } });

/** A page's way back: to the web app's page the round came from, else the web app. */
const backTo = (service: Service, round: { webReturn?: string } | undefined): [string, string] =>
  round?.webReturn !== undefined ? ["Back to fleetd", webAddress(service.config, round.webReturn)] : ["Open fleetd", webAddress(service.config, "/")];

/**
 * `GET /github/existing?state` on the accounts host: a round's person's own installations of fleetd's App on accounts
 * they administer, each to use in the round's workspace in one click (the Setup URL with the round's state and its
 * id, which proves it as GitHub's way back does), or GitHub's install page for another account. Straight on to
 * GitHub's page when there is none left to use.
 */
export async function existingRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method !== "GET") return page(404, "Nothing is here", "This address lists your installations of fleetd's GitHub App.");
  if (!deps.app) return page(503, NOT_SET_UP, `Write to ${SUPPORT_EMAIL}.`);
  const state = asked.url.searchParams.get("state") ?? "";
  let round: { team: string; person: string; webReturn?: string };
  let theirs: { id: number; account: string }[];
  try {
    round = await takeRound(service, state, true);
    theirs = await existing(deps, service, round.team, round.person);
  } catch (error) {
    const why = error instanceof InstallRefusal ? `${error.message} ${error.fix}` : error instanceof GithubError ? `${error.message}. Install again from fleetd in a while.` : undefined;
    if (why === undefined) throw error;
    return plainPage(error instanceof InstallRefusal ? error.status : 503, "GitHub isn't connected", why, ["Open fleetd", webAddress(service.config, "/")]);
  }
  const install = installPage(deps, state);
  if (theirs.length === 0) return new Response(null, { status: 302, headers: { location: install, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  const use = (i: { id: number; account: string }) =>
    `<a href="${esc(`${SETUP_PATH}?${new URLSearchParams({ installation_id: String(i.id), setup_action: "install", state })}`)}">${esc(`Use ${i.account}`)}</a>`;
  const [label, address] = backTo(service, round);
  const html = pageHtml(
    "Choose a GitHub account",
    `<p>Use an existing installation of fleetd’s GitHub App in this workspace. It keeps the repositories you chose on GitHub.</p>
    <div class="actions">${theirs.map(use).join("")}<a href="${esc(install)}">Another account</a></div>
    <p class="help"><a href="${esc(address)}">${esc(label)}</a></p>`,
    `main{padding-top:clamp(32px,17vh,200px)}.actions{flex-direction:column}
    .actions a{justify-content:center;text-align:center;height:auto;min-height:36px;padding:7px 14px;overflow-wrap:anywhere}`,
  );
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" },
  });
}

/** GitHub's Setup URL's path on the accounts host. */
export const SETUP_PATH = "/github/setup";

/**
 * `GET /github/setup` on the accounts host: GitHub's Setup URL. Binds once the proof holds; answers a page either way,
 * or, for a round the web app opened, goes back to it with `github=installed`, `requested` or `failed` (and `why`).
 */
export async function setupRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method !== "GET") return page(404, "Nothing is here", "This address takes GitHub's way back after installing fleetd's App.");
  if (!deps.app) return page(503, NOT_SET_UP, `Write to ${SUPPORT_EMAIL}.`);
  const q = asked.url.searchParams;
  const state = q.get("state") ?? "";
  if (q.get("setup_action") === "request") {
    // An organization's member asked its owners on GitHub: nothing to bind. The round ends either way.
    const round = state === "" ? undefined : await takeRound(service, state).catch(() => undefined);
    if (round?.webReturn !== undefined) return toWeb(service, round.webReturn, { github: "requested" });
    return plainPage(200, "Asked on GitHub", "An owner of the account approves the installation on GitHub; once they have, they connect it to your workspace from their fleetd.", backTo(service, round));
  }
  const id = Number(q.get("installation_id"));
  // A change made on GitHub's own pages (repositories added or taken away), which it sends back here with no state:
  // nothing to bind, and its webhook has the installation read again. An update that carries a state is an install
  // page fleetd opened for an account the App was already on (one taken off its team, say), and binds as an install.
  if (q.get("setup_action") === "update" && state === "") {
    return plainPage(
      200,
      "Saved on GitHub",
      `fleetd reads the installation's repositories again. This doesn't add it to another workspace: for that, an owner or admin there connects GitHub from ${settingsPath("Connections")}, which offers this installation. You can close this tab.`,
      ["Open fleetd", webAddress(service.config, "/")],
    );
  }
  // Installed from GitHub's own page (the App's page, or Marketplace), not from fleetd: GitHub has it, but nothing
  // says which team it is for. Connect GitHub in fleetd finds the installation and binds it.
  if (state === "" && Number.isSafeInteger(id) && id > 0) {
    return plainPage(
      200,
      "Finish in fleetd",
      `fleetd's GitHub App is installed on GitHub, but not yet for your workspace, as it wasn't installed from fleetd. In fleetd, an owner or admin opens ${settingsPath("Connections")} and connects GitHub from there, which offers this installation: nothing is installed twice.`,
      ["Open fleetd", webAddress(service.config, "/")],
    );
  }
  let round: { team: string; person: string; webReturn?: string } | undefined;
  try {
    if (!Number.isSafeInteger(id) || id <= 0 || state === "") throw new InstallRefusal(400, "GitHub didn't say which installation this is.", `Install again from ${settingsPath("Connections")} in fleetd.`);
    round = await takeRound(service, state);
    const { account } = await prove(deps, service, round.team, round.person, id);
    if (round.webReturn !== undefined) return toWeb(service, round.webReturn, { github: "installed" });
    return plainPage(200, "GitHub is connected", `fleetd now works on ${account}'s repositories for your workspace. Go back to fleetd; you can close this tab.`, ["Open fleetd", webAddress(service.config, "/")]);
  } catch (error) {
    const why = error instanceof InstallRefusal ? `${error.message} ${error.fix}` : error instanceof GithubError ? `${error.message}. Install again from fleetd in a while.` : undefined;
    if (why === undefined) throw error;
    if (round?.webReturn !== undefined) return toWeb(service, round.webReturn, { github: "failed", why });
    // GitHub down is a 503: a proxy in front of the service may show a page of its own for a 502, not this one.
    return plainPage(error instanceof InstallRefusal ? error.status : 503, "GitHub isn't connected", why, backTo(service, round));
  }
}

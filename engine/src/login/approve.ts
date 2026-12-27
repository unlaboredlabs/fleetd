// The approve page of `fleetd login`, on the web app's host where the person's browser sign-in is: the
// command line opened it with its sign-in's token. A page of the service's own (src/web/page.ts), no script: what is
// asked ("Let the fleetd command line on <computer> act as you in <workspace>?"), the code the terminal shows, and one
// form: Allow (one button per workspace when the sign-in names none and the person is in several) or Don't allow.
//
// - GET /login/approve?token=…: the page; with no session, the sign-in first, then back here.
// - POST /login/approve (token, and team or deny): the answer, kept for the command line's next poll.
//
// The session's cookie is SameSite=Strict and never sent to a team's address; the POST must also come from the web
// app's own origin, so no other site, a team's address included, can press Allow for the person. The page can't be
// framed (frame-ancestors 'none'), so no site can trick a click on it either.
import type { Asked, Service } from "../area.ts";
import { callerIn } from "../keys/index.ts";
import { type BrowserSession, browserSession } from "../plugs.ts";
import { esc, pageHtml, plainPage } from "../web/page.ts";
import { fromHere, webOrigin } from "../web/origin.ts";
import { body } from "../web/request.ts";
import { APPROVE_PATH } from "./http.ts";
import { allow, deny, isSecret, type Role, roleEverywhere, waiting } from "./logins.ts";

/** The page's own CSP: as src/web/page.ts's, and its form goes to this origin alone. */
const APPROVE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
/**
 * The page keeps its referrer to its own origin (`same-origin`):
 * under `no-referrer` a browser posts the form with `Origin: null`. To any other origin it still sends none, so the
 * link's token goes nowhere.
 */
const HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": APPROVE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "same-origin" };
const MAX_FORM = 4 * 1024;

const STYLE = `form{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.quiet{background:none;color:var(--text);border-color:var(--border);box-shadow:none}
code{font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace}
b{font-weight:600}`;

const html = (status: number, page: string) => new Response(page, { status, headers: HEADERS });
const go = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

const RUN_AGAIN = "Run `fleetd login` again in the terminal.";
const ranOut = () => plainPage(410, "This sign-in link has run out", `It was already used, or it is more than 10 minutes old. ${RUN_AGAIN}`);
const signInPath = (token: string) => `/web/sign-in?return=${encodeURIComponent(`${APPROVE_PATH}?token=${token}`)}`;

type Workspace = { id: string; name: string; person: string; role: Role };

/**
 * The session's workspaces where its key still works, is a person's and is one for every machine, with that person
 * and what the key may do there, which is the most the command line's key gets: `only` alone when given.
 */
async function workspaces(service: Service, session: BrowserSession, only: string | null, now: number): Promise<Workspace[]> {
  const ids = session.keys.map((k) => k.team).filter((t) => only === null || t === only);
  if (ids.length === 0) return [];
  const rows = await service.db.plain((tx) => tx<{ team_id: string; name: string; title: string | null }[]>`select team_id, name, title from teams where team_id = any(${tx.array(ids, "uuid")})`);
  const found = await Promise.all(
    ids.map(async (id) => {
      const caller = await callerIn(service.db, id, session.keyIn(id), now);
      const person = caller?.person?.personId;
      const role = caller && roleEverywhere(caller);
      const row = rows.find((r) => r.team_id === id);
      return person === undefined || role === undefined || !row ? undefined : { id, name: row.title ?? row.name, person, role };
    }),
  );
  return found.filter((w): w is Workspace => w !== undefined);
}

/**
 * A page loaded again from this origin, so the browser sends the session's Strict cookie it left off another site's
 * redirect (the way back from a sign-in on another site).
 */
function hop(token: string): Response {
  const again = `${APPROVE_PATH}?token=${token}&again=1`;
  return html(200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${esc(again)}"><title>Signing in · fleetd</title></head><body><a href="${esc(again)}">Continue</a></body></html>`);
}

/** The question, the code, and the form. */
export function approveHtml(email: string, token: string, computer: string, userCode: string, list: Workspace[]): string {
  const one = list.length === 1 ? list[0] : undefined;
  const where = one ? `<b>${esc(one.name)}</b>` : "one of your workspaces";
  const buttons = one
    ? `<button class="button" type="submit" name="team" value="${esc(one.id)}" autofocus>Allow</button>`
    : list.map((w, i) => `<button class="button" type="submit" name="team" value="${esc(w.id)}"${i === 0 ? " autofocus" : ""}>Allow in ${esc(w.name)}</button>`).join("");
  return pageHtml(
    "Sign in the command line?",
    `<p>Let the fleetd command line on <b>${esc(computer)}</b> act as you in ${where}?</p>` +
      `<p class="help">Check that your terminal shows the code <b>${esc(userCode)}</b>. Allow it only if you ran <code>fleetd login</code> yourself just now.</p>` +
      `<form method="post" action="${APPROVE_PATH}"><input type="hidden" name="token" value="${esc(token)}">${buttons}<button class="button quiet" type="submit" name="deny" value="1">Don't allow</button></form>`,
    STYLE,
    `Signed in as ${email}`,
  );
}

/** GET /login/approve?token=…: the page, the sign-in first, or why it can't be. */
export async function approvePage(asked: Asked, service: Service): Promise<Response> {
  const token = asked.url.searchParams.get("token") ?? "";
  if (!isSecret(token)) return ranOut();
  const session = await browserSession(service, asked.request);
  if (!session) {
    const site = asked.request.headers.get("sec-fetch-site");
    if (site !== "same-origin" && site !== "none" && asked.url.searchParams.get("again") === null) return hop(token);
    return go(signInPath(token));
  }
  const now = service.clock.now();
  const login = await waiting(service.db, token, now);
  if (!login) return ranOut();
  const list = await workspaces(service, session, login.team, now);
  if (list.length === 0) {
    return plainPage(403, "Not your workspace", `You're signed in as ${session.email}, who isn't in the workspace this sign-in is for. Sign in as someone in it, or run \`fleetd login\` with your own workspace's address.`);
  }
  // The one picked at sign-in, first.
  const picked = asked.url.searchParams.get("team");
  list.sort((a, b) => Number(b.id === picked) - Number(a.id === picked));
  return html(200, approveHtml(session.email, token, login.computer, login.userCode, list));
}

/** POST /login/approve: Allow in one workspace, or Don't allow. */
export async function approveAnswer(asked: Asked, service: Service): Promise<Response> {
  // Only the page's own form: a form from any other origin, a team's address included, is refused.
  if (!fromHere(asked.request, webOrigin(service.config))) {
    return plainPage(403, "Not allowed from here", "This answer didn't come from the fleetd sign-in page. Open the link `fleetd login` printed, and answer there.");
  }
  const raw = await body(asked.request, MAX_FORM);
  const form = new URLSearchParams(raw === undefined ? "" : new TextDecoder().decode(raw));
  const token = form.get("token") ?? "";
  if (!isSecret(token)) return ranOut();
  const session = await browserSession(service, asked.request);
  if (!session) return go(signInPath(token));
  const now = service.clock.now();
  if (form.get("deny") !== null) {
    if (!(await deny(service.db, token, now))) return ranOut();
    return plainPage(200, "Not allowed", "Nothing was signed in. You can close this tab.");
  }
  const login = await waiting(service.db, token, now);
  if (!login) return ranOut();
  const team = form.get("team");
  const [chosen] = team === null || (login.team !== null && login.team !== team) ? [] : await workspaces(service, session, team, now);
  if (!chosen) return plainPage(403, "Not your workspace", `You're signed in as ${session.email}, who isn't in that workspace. ${RUN_AGAIN}`);
  const computer = await allow(service.db, token, chosen.id, chosen.person, chosen.role, now);
  if (computer === undefined) return ranOut();
  return plainPage(200, `${computer} is signed in`, `The fleetd command line there now acts as you in ${chosen.name}. You can close this tab and go back to the terminal.`);
}

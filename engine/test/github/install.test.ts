// A team installs fleetd's one GitHub App, on two instances against a stand-in GitHub: the install page's state is
// begun on one and GitHub's way back lands on the other. An installation id in an address is never enough: a binding
// takes a state an owner or admin of the team opened, and GitHub's word, asked with that person's own token, that
// they reach the installation and administer its account. Two teams' tokens never cross; the webhook is signed and
// unbinds or pauses every team that bound an installation.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { GithubAppGetOutput, GithubConnectOutput } from "fleetd/contracts";
import type { Deps } from "../../src/github/app.ts";
import { installationToken, reaches } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { BASE_DOMAIN, database, instance, mcpClient, type TestDb, team } from "../harness.ts";
import { type StandIn, standIn, githubPerson, deliverWebhook } from "./standin.ts";
import { settingsPath } from "../../src/settings_path.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const sealing: Sealing = { seal, open };
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Person = { client: Client; secret: string };

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
/** An instance of a service GitHub isn't set up on. */
let bare: Instance;
let a: string;
let b: string;
let ada: Person;
let bo: Person;
let cy: Person;
let deps: Deps;

const person = (teamId: string, teamName: string, personId: string, name: string, role: "owner" | "admin" | "member", ports = [one.httpPort, two.httpPort]): Promise<Person> => githubPerson(db, ports, teamId, teamName, personId, { name, role, createdMs: now });

/** The person's own GitHub, connected through fleetd's App as `login`. */
async function connect(p: Person, login: string): Promise<void> {
  const out = await p.client.call<GithubConnectOutput>("github_connect", { code: gh.signInCode(login, VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  expect(out.me.login).toBe(login);
}

/** `POST /github/v1/install` on the team's host with the key, on instance `on`. */
async function install(teamName: string, secret: string, on: Instance = one): Promise<{ status: number; body: { url?: string; code?: string; message?: string } }> {
  const r = await fetch(`http://127.0.0.1:${on.httpPort}/github/v1/install`, { method: "POST", headers: { host: `${teamName}.${BASE_DOMAIN}`, authorization: `Bearer ${secret}` } });
  return { status: r.status, body: (await r.json()) as { url?: string } };
}

/** The state GitHub's install page was opened with. */
const stateOf = (url: string) => new URL(url).searchParams.get("state") ?? "";

/** GitHub's way back to the Setup URL, on instance `on`: the page's status and text. */
async function back(query: Record<string, string>, on: Instance = two): Promise<{ status: number; text: string }> {
  const r = await fetch(`http://127.0.0.1:${on.httpPort}/github/setup?${new URLSearchParams(query)}`, { headers: { host: `accounts.${BASE_DOMAIN}` } });
  return { status: r.status, text: await r.text() };
}

/** A webhook delivery, signed as GitHub signs it unless `signature` says otherwise. */
async function deliver(event: string, payload: unknown, signature?: string, on: Instance = one): Promise<number> {
  const r = await deliverWebhook(on.httpPort, event, payload, signature ?? gh.sign);
  await r.arrayBuffer();
  return r.status;
}

const boundTo = async (teamId: string) => (await db.admin<{ installation_id: string }[]>`select installation_id from github_installations where team_id = ${teamId} order by installation_id`).map((r) => Number(r.installation_id));
const routed = async () => (await db.admin<{ installation_id: string; team_id: string }[]>`select installation_id, team_id from github_install_teams`).map((r) => `${r.installation_id}:${r.team_id === a ? "a" : "b"}`).sort();

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app };
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas: [githubArea(deps)] });
  two = await instance(db, "two", { clock, areas: [githubArea(deps)] });
  bare = await instance(db, "bare", { clock, areas: [githubArea({ endpoints: deps.endpoints, sealing, sleep: async () => {} })] });
  ada = await person(a, "a", "P1", "Ada", "owner");
  bo = await person(a, "a", "P2", "Bo", "member");
  cy = await person(b, "b", "P1", "Cy", "owner");
  gh.installs = [
    { id: 21, account: "acme", all: false, repos: ["acme/web", "acme/api"] },
    { id: 31, account: "globex", all: true, repos: ["globex/site"] },
    { id: 41, account: "initech", all: true, repos: ["initech/tps"] },
    { id: 51, account: "eve", type: "User", accountId: 99, all: true, repos: ["eve/diary"] },
    { id: 52, account: "ada-gh", type: "User", accountId: 7, all: true, repos: ["ada-gh/notes"] },
  ];
  gh.orgs.set("acme", { admins: ["ada-gh"], members: ["bo-gh"] });
  gh.orgs.set("globex", { admins: ["cy-gh"], members: [] });
  gh.orgs.set("initech", { admins: [], members: ["ada-gh"] });
  gh.userIds.set("cy-gh", 8);
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop(), bare.stop()]);
  gh.stop();
  await db.drop();
});
beforeEach(() => {
  gh.failNext = [];
});

test("only an owner's or admin's device opens the install page, and only once their own GitHub is connected", async () => {
  expect(await install("a", bo.secret)).toMatchObject({ status: 403, body: { code: "forbidden", message: "Only the workspace's owners and admins connect its GitHub." } });
  const agent = `fld_${randomBytes(16).toString("hex")}`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind)
    values (${a}, 'K-agent', ${new Bun.CryptoHasher("sha256").update(agent).digest("hex")}, ${agent.slice(0, 8)}, 'agent', ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'agent')`;
  expect((await install("a", agent)).status).toBe(403);
  const unconnected = await install("a", ada.secret);
  expect(unconnected).toMatchObject({ status: 409, body: { code: "failed" } });
  expect(unconnected.body.message).toContain("Connect your own GitHub first");
  // The App is fleetd's, the same for every team: each person connects through it, with no App of the team's own.
  await connect(ada, "ada-gh");
  await connect(bo, "bo-gh");
  await connect(cy, "cy-gh");
  const opened = await install("a", ada.secret);
  expect(opened.status).toBe(200);
  expect(opened.body.url).toStartWith(`${gh.url}/apps/fleetd-dev/installations/new?state=${a}.`);
  expect((await db.admin`select 1 from github_install_rounds`).length).toBe(1);
});

test("a bare installation id, or a state used, made up or of another team, binds nothing", async () => {
  gh.reachable.set("ada-gh", [21]);
  // Installed from GitHub's own page (not from fleetd): an id and no state. The page says where to finish it, with a
  // way back to fleetd, and binds nothing.
  const bare = await back({ installation_id: "21", setup_action: "install" });
  expect(bare.status).toBe(200);
  expect(bare.text).toContain("Finish in fleetd");
  expect(bare.text).toContain(`${settingsPath("Connections")}`);
  expect(bare.text).not.toContain("didn't say which installation");
  expect(bare.text).toContain(`href="https://app.${BASE_DOMAIN}/"`);
  // No id, or a state of nobody's.
  expect((await back({ setup_action: "install" })).status).toBe(400);
  expect((await back({ installation_id: "21", setup_action: "install", state: `${a}.${"x".repeat(43)}` })).status).toBe(400);
  // Ada's state with team b's id in it: no round of b's has its secret.
  const secret = stateOf((await install("a", ada.secret)).body.url as string).split(".")[1] as string;
  expect((await back({ installation_id: "21", setup_action: "install", state: `${b}.${secret}` })).status).toBe(400);
  // An hour on, her own state is over.
  const late = stateOf((await install("a", ada.secret)).body.url as string);
  now += 61 * 60_000;
  expect((await back({ installation_id: "21", setup_action: "install", state: late })).text).toContain("over an hour old");
  expect([await boundTo(a), await boundTo(b), await routed()]).toEqual([[], [], []]);
});

test("GitHub's word, asked with the person's own token, decides: a stranger's installation, a member's, another user's", async () => {
  const tryBind = async (id: number) => back({ installation_id: String(id), setup_action: "install", state: stateOf((await install("a", ada.secret)).body.url as string) });
  // Globex's: Ada's token doesn't reach it.
  gh.reachable.set("ada-gh", [21, 41, 51, 52]);
  const stranger = await tryBind(31);
  expect(stranger.status).toBe(403);
  expect(stranger.text).toContain("GitHub says ada-gh can&#39;t reach that installation");
  // Initech's: she reaches it, as a member who isn't its owner.
  const member = await tryBind(41);
  expect(member.status).toBe(403);
  expect(member.text).toContain("isn&#39;t an owner of initech");
  // Eve's own account.
  expect((await tryBind(51)).text).toContain("on eve&#39;s account, not ada-gh&#39;s");
  // An id GitHub doesn't know.
  gh.reachable.set("ada-gh", [21, 41, 51, 52, 77]);
  expect((await tryBind(77)).status).toBe(403);
  expect([await boundTo(a), await routed()]).toEqual([[], []]);
  // Her own account's, then acme's, which she owns: bound, each read at once.
  expect((await tryBind(52)).status).toBe(200);
  const acme = await tryBind(21);
  expect(acme).toMatchObject({ status: 200 });
  expect(acme.text).toContain("fleetd now works on acme&#39;s repositories for your workspace.");
  expect([await boundTo(a), await routed()]).toEqual([[21, 52], ["21:a", "52:a"]]);
  // Any instance answers the same.
  const got = await ada.client.call<GithubAppGetOutput>("github_app_get");
  expect(got.app).toMatchObject({ appId: 4242, slug: "fleetd-dev", name: "fleetd's GitHub App", clientId: "Iv1.standin", htmlUrl: `${gh.url}/apps/fleetd-dev` });
  expect(got.app?.installations).toEqual([
    { installationId: 21, account: "acme", allRepositories: false, repositoryCount: 2, repositories: ["acme/web", "acme/api"] },
    { installationId: 52, account: "ada-gh", allRepositories: true, repositoryCount: 1, repositories: [] },
  ]);
  expect(JSON.stringify(got)).not.toContain(gh.app.clientSecret);
});

test("a person no longer an owner or admin when GitHub answers binds nothing", async () => {
  gh.reachable.set("cy-gh", [31]);
  const state = stateOf((await install("b", cy.secret)).body.url as string);
  await db.admin`update people set role = 'member' where team_id = ${b} and person_id = 'P1'`;
  expect((await back({ installation_id: "31", setup_action: "install", state })).status).toBe(403);
  await db.admin`update people set role = 'owner' where team_id = ${b} and person_id = 'P1'`;
  expect(await boundTo(b)).toEqual([]);
  // An install a person only asked for: nothing to bind until an owner installs it.
  const asked = await back({ setup_action: "request", state });
  expect(asked.text).toContain("An owner of the account approves");
  expect(asked.text).toContain(`href="https://app.${BASE_DOMAIN}/"`);
});

test("two teams' tokens never cross; one installation two teams bound by the same proof serves each its own", async () => {
  gh.reachable.set("cy-gh", [31]);
  expect((await back({ installation_id: "31", setup_action: "install", state: stateOf((await install("b", cy.secret, two)).body.url as string) }, one)).status).toBe(200);
  for (const svc of [one.service, two.service]) {
    expect(await svc.db.transaction(a, (tx) => reaches(tx, "acme/web"))).toBe(true);
    expect(await svc.db.transaction(a, (tx) => reaches(tx, "globex/site"))).toBe(false);
    expect(await svc.db.transaction(b, (tx) => reaches(tx, "globex/site"))).toBe(true);
    expect(await svc.db.transaction(b, (tx) => reaches(tx, "acme/web"))).toBe(false);
  }
  const minted = () => new Map([...gh.minted].map(([id, tokens]) => [id, tokens.length]));
  const before = minted();
  const aToken = await installationToken(deps, one.service, a, "acme/web");
  const bToken = await installationToken(deps, one.service, b, "globex/site");
  expect(aToken?.token).toStartWith("ghs_");
  expect(await installationToken(deps, one.service, a, "globex/site")).toBeUndefined();
  expect(await installationToken(deps, two.service, b, "acme/web")).toBeUndefined();
  // Cached per team and installation: neither team's call minted for the other's installation.
  expect(gh.minted.get(31)).toContain(bToken?.token as string);
  expect(gh.minted.get(21)).toContain(aToken?.token as string);
  expect(gh.minted.get(31)).not.toContain(aToken?.token as string);
  expect(minted().get(41)).toBe(before.get(41));

  // Cy owns acme too: team b binds installation 21 by the same proof, and each team gets its own token for it.
  gh.orgs.set("acme", { admins: ["ada-gh", "cy-gh"], members: ["bo-gh"] });
  gh.reachable.set("cy-gh", [31, 21]);
  expect((await back({ installation_id: "21", setup_action: "install", state: stateOf((await install("b", cy.secret)).body.url as string) })).status).toBe(200);
  const shared = await installationToken(deps, one.service, b, "acme/web");
  expect(shared?.token).toStartWith("ghs_");
  expect(shared?.token).not.toBe(aToken?.token as string);
  expect(await routed()).toEqual(["21:a", "21:b", "31:b", "52:a"]);
});

test("the webhook: a bad signature is refused; suspend pauses, and an uninstall unbinds, every team that bound it", async () => {
  const payload = (action: string, id: number) => ({ action, installation: { id, account: { login: "acme" } } });
  for (const bad of ["sha256=00", "", `sha256=${"0".repeat(64)}`]) expect(await deliver("installation", payload("deleted", 21), bad)).toBe(401);
  // Signed with another secret.
  const forged = JSON.stringify(payload("deleted", 21));
  const other = new Bun.CryptoHasher("sha256", "not-the-secret").update(forged).digest("hex");
  expect(await deliver("installation", payload("deleted", 21), `sha256=${other}`)).toBe(401);
  expect(await routed()).toEqual(["21:a", "21:b", "31:b", "52:a"]);

  // Suspended on GitHub: no team gets a token for it, and it reaches nothing until it is back.
  expect(await deliver("installation", payload("suspend", 21))).toBe(204);
  gh.installs = gh.installs.map((i) => (i.id === 21 ? { ...i, suspended: true } : i));
  expect(await installationToken(deps, two.service, a, "acme/web")).toBeUndefined();
  expect(await installationToken(deps, two.service, b, "acme/web")).toBeUndefined();
  expect(await one.service.db.transaction(b, (tx) => reaches(tx, "acme/web"))).toBe(false);
  expect(await installationToken(deps, two.service, b, "globex/site")).toBeDefined();
  gh.installs = gh.installs.map((i) => (i.id === 21 ? { ...i, suspended: false } : i));
  expect(await deliver("installation", payload("unsuspend", 21), undefined, two)).toBe(204);
  expect((await installationToken(deps, two.service, a, "acme/web"))?.token).toStartWith("ghs_");

  // Repositories added on GitHub: read again at the next use.
  gh.installs = gh.installs.map((i) => (i.id === 21 ? { ...i, repos: [...i.repos, "acme/new"] } : i));
  expect(await installationToken(deps, one.service, a, "acme/new")).toBeUndefined();
  expect(await deliver("installation_repositories", { action: "added", installation: { id: 21 } })).toBe(204);
  expect((await installationToken(deps, one.service, a, "acme/new"))?.token).toStartWith("ghs_");

  // Uninstalled: gone from both teams, and only it.
  expect(await deliver("installation", payload("deleted", 21))).toBe(204);
  expect([await boundTo(a), await boundTo(b), await routed()]).toEqual([[52], [31], ["31:b", "52:a"]]);
  expect(await installationToken(deps, one.service, a, "acme/web")).toBeUndefined();
  // Another installation's events, or another event: answered, nothing changes.
  expect(await deliver("installation", payload("deleted", 999))).toBe(204);
  expect(await deliver("push", { ref: "refs/heads/main" })).toBe(204);
  expect(await routed()).toEqual(["31:b", "52:a"]);
});

test("Remove takes the team's installations off it, and only its; people's connections stay", async () => {
  const out = await ada.client.call<{ settingsUrl: string }>("github_app_remove");
  expect(out.settingsUrl).toBe(`${gh.url}/settings/installations/52`);
  expect([await boundTo(a), await routed()]).toEqual([[], ["31:b"]]);
  expect((await ada.client.call<GithubAppGetOutput>("github_app_get")).me?.login).toBe("ada-gh");
  expect((await cy.client.call<GithubAppGetOutput>("github_app_get")).app?.installations?.map((i) => i.installationId)).toEqual([31]);
  expect((await ada.client.call<{ refused: { code: string; message: string } }>("github_app_remove")).refused).toMatchObject({ code: "not_found", message: "fleetd's GitHub App isn't installed for this workspace yet." });
  // A change saved on GitHub's own pages comes back with no state: a plain page, and nothing bound.
  const saved = await back({ installation_id: "52", setup_action: "update" });
  expect(saved.status).toBe(200);
  expect(saved.text).toContain("Saved on GitHub");
  expect(await boundTo(a)).toEqual([]);
  // Installed again from fleetd on the account the App is still on: GitHub says update, with the state, and it binds.
  const again = await back({ installation_id: "52", setup_action: "update", state: stateOf((await install("a", ada.secret)).body.url as string) });
  expect(again.status).toBe(200);
  expect(again.text).toContain("GitHub is connected");
  expect([await boundTo(a), await routed()]).toEqual([[52], ["31:b", "52:a"]]);
  // Deleting a team takes its routing rows with it.
  await db.admin`delete from teams where team_id = ${b}`;
  expect(await routed()).toEqual(["52:a"]);
});

/** The accounts host's page an address of it names, on instance `on`: its status, text and the links it offers. */
async function accountsPage(url: string, on: Instance = two): Promise<{ status: number; text: string; location: string | null; links: Map<string, string> }> {
  const at = new URL(url);
  const r = await fetch(`http://127.0.0.1:${on.httpPort}${at.pathname}${at.search}`, { headers: { host: at.host }, redirect: "manual" });
  const text = await r.text();
  const unescape = (t: string) => t.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
  const links = new Map([...text.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map((m) => [unescape(m[2] as string), unescape(m[1] as string)]));
  return { status: r.status, text, location: r.headers.get("location"), links };
}

test("an installation the person already has, for another workspace, binds to this one in one click; never one they don't administer", async () => {
  // Fay installed fleetd's App on her own account and on umbrella (which she owns) for workspace e; she is only a
  // member of hooli, whose installation her token reaches too. Now she connects GitHub in workspace d.
  const [d, e] = [await team(db, "d"), await team(db, "e")];
  const fay = await person(d, "d", "P1", "Fay", "owner");
  await person(e, "e", "P1", "Fay", "owner");
  gh.installs = [
    ...gh.installs,
    { id: 71, account: "fay-gh", type: "User", accountId: 11, all: true, repos: ["fay-gh/blog"] },
    { id: 72, account: "umbrella", all: false, repos: ["umbrella/core"] },
    { id: 73, account: "hooli", all: true, repos: ["hooli/nucleus"] },
  ];
  gh.userIds.set("fay-gh", 11);
  gh.orgs.set("umbrella", { admins: ["fay-gh"], members: [] });
  gh.orgs.set("hooli", { admins: [], members: ["fay-gh"] });
  gh.reachable.set("fay-gh", [71, 72, 73]);
  await db.admin`insert into github_installations (team_id, installation_id, account, account_type, all_repos, repos, repository_count, suspended, bound_by, bound_ms)
    values (${e}, 71, 'fay-gh', 'User', true, '[]'::jsonb, 1, false, 'P1', 0), (${e}, 72, 'umbrella', 'Organization', false, '[]'::jsonb, 1, false, 'P1', 0)`;
  await connect(fay, "fay-gh");

  // Install opens on a page of fleetd's own first, not GitHub's install page (which, with the App on her account
  // already, only offers to configure it and comes back with no state).
  const opened = await install("d", fay.secret);
  expect(opened.status).toBe(200);
  expect(opened.body.url).toStartWith(`https://accounts.${BASE_DOMAIN}/github/existing?state=${d}.`);
  const offer = await accountsPage(opened.body.url as string);
  expect(offer.status).toBe(200);
  expect([...offer.links.keys()]).toEqual(["Use fay-gh", "Use umbrella", "Another account", "Open fleetd"]);
  expect(offer.links.get("Open fleetd")).toBe(`https://app.${BASE_DOMAIN}/`);
  // Hooli's isn't offered: she only reaches it as a member.
  expect(offer.text).not.toContain("hooli");
  expect(offer.links.get("Another account")).toBe(`${gh.url}/apps/fleetd-dev/installations/new?state=${encodeURIComponent(stateOf(opened.body.url as string))}`);
  // Looking doesn't use the round up; one click binds hers, by the same proof as GitHub's way back.
  expect((await accountsPage(opened.body.url as string)).status).toBe(200);
  const use = offer.links.get("Use fay-gh") as string;
  expect(use).toStartWith("/github/setup?");
  const bound = await back(Object.fromEntries(new URL(use, "https://x").searchParams));
  expect(bound.status).toBe(200);
  expect(bound.text).toContain("fleetd now works on fay-gh&#39;s repositories for your workspace.");
  expect(await boundTo(d)).toEqual([71]);
  expect(await boundTo(e)).toEqual([71, 72]);
  // The round is used: the page and its links are spent.
  expect((await accountsPage(opened.body.url as string)).status).toBe(400);
  expect((await back(Object.fromEntries(new URL(offer.links.get("Use umbrella") as string, "https://x").searchParams))).status).toBe(400);

  // Next time only umbrella's is offered; a link made up for hooli's, with a round of hers, binds nothing.
  const next = await install("d", fay.secret);
  expect([...(await accountsPage(next.body.url as string)).links.keys()]).toEqual(["Use umbrella", "Another account", "Open fleetd"]);
  const hooli = await back({ installation_id: "73", setup_action: "install", state: stateOf(next.body.url as string) });
  expect(hooli.status).toBe(403);
  expect(hooli.text).toContain("isn&#39;t an owner of hooli");
  expect(await boundTo(d)).toEqual([71]);
  const umbrella = await accountsPage((await install("d", fay.secret)).body.url as string);
  expect((await back(Object.fromEntries(new URL(umbrella.links.get("Use umbrella") as string, "https://x").searchParams))).status).toBe(200);
  expect(await boundTo(d)).toEqual([71, 72]);

  // With every one of hers bound here, install goes straight to GitHub's page, as a first install does; so does a
  // page opened once the installation it would offer is out of her reach.
  expect((await install("d", fay.secret)).body.url).toStartWith(`${gh.url}/apps/fleetd-dev/installations/new?state=${d}.`);
  gh.reachable.set("fay-gh", [71, 72, 73, 74]);
  gh.installs = [...gh.installs, { id: 74, account: "fay-side", type: "Organization", all: true, repos: [] }];
  gh.orgs.set("fay-side", { admins: ["fay-gh"], members: [] });
  const late = await install("d", fay.secret);
  expect(late.body.url).toStartWith(`https://accounts.${BASE_DOMAIN}/github/existing?`);
  gh.reachable.set("fay-gh", [71, 72, 73]);
  const straight = await accountsPage(late.body.url as string);
  expect(straight.status).toBe(302);
  expect(straight.location).toStartWith(`${gh.url}/apps/fleetd-dev/installations/new?state=${d}.`);
  // A state of nobody's is no page.
  expect((await accountsPage(`https://accounts.${BASE_DOMAIN}/github/existing?state=${d}.${"x".repeat(43)}`)).status).toBe(400);
});

test("a member, or someone whose token reaches only installations they don't administer, gets GitHub's install page as before", async () => {
  // Bo reaches acme's as a member: nothing to offer, and Install isn't his anyway.
  gh.reachable.set("bo-gh", [21]);
  expect((await install("a", bo.secret)).status).toBe(403);
  // Fay, an owner of d, reaching only hooli's (a member there): straight to GitHub's install page.
  const f = await db.admin<{ team_id: string }[]>`select team_id from teams where name = 'd'`;
  const d = f[0]?.team_id as string;
  await db.admin`delete from github_installations where team_id = ${d}`;
  gh.reachable.set("fay-gh", [73]);
  const fay = await person(d, "d", "P1", "Fay", "owner");
  expect((await install("d", fay.secret)).body.url).toStartWith(`${gh.url}/apps/fleetd-dev/installations/new?state=${d}.`);
});

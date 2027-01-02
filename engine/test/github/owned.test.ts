// An installation stays a workspace's while one of its people administers the installation's account on GitHub: who
// does is asked again at every read, as the installation itself, against a stand-in GitHub. The person who connected
// it leaving changes nothing while another of the workspace's people administers the account; with nobody, the
// workspace is told in Settings and in its bots' chats (fleetd's own line, flagged for the people's look, with the
// page where the one click is; no bot works on the account's repositories: in the chat an owner last wrote in), keeps the account for 14 days, and connects it again in the same steps as the first
// time. An answer that doesn't say (a refusal, a rate limit, a list cut off, the permission not
// granted) never starts or ends anything.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { GithubAppGetOutput, GithubAppTestOutput, GithubConnectOutput } from "fleetd/contracts";
import type { Deps } from "../../src/github/app.ts";
import { installationToken, reaches, teamRepos } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { createRepo } from "../../src/github/create.ts";
import { record } from "../../src/github/handed.ts";
import { add } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { webOrigin } from "../../src/web/origin.ts";
import { BASE_DOMAIN, database, instance, limitBot, mcpClient, type TestDb, team, stopWith } from "../harness.ts";
import { GRANTED, type StandIn, standIn, githubPerson } from "./standin.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";
const DAY = 24 * 60 * 60_000;
/** What fleetd's App holds on an organization: its repositories' permissions, and members: read. */
const WITH_MEMBERS = { ...GRANTED, members: "read" };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Person = { client: Client; secret: string };

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let ada: Person;
let bo: Person;
let di: Person;
let cy: Person;
let deps: Deps;

const person = (teamId: string, teamName: string, personId: string, name: string, role: "owner" | "admin" | "member"): Promise<Person> => githubPerson(db, [one.httpPort, two.httpPort], teamId, teamName, personId, { name, role, createdMs: now });

/** The person's own GitHub, connected through fleetd's App as `login`: Settings › Account › GitHub's one click. */
const connect = (p: Person, login: string) => p.client.call<GithubConnectOutput>("github_connect", { code: gh.signInCode(login, VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });

/** Connect in Settings › Workspace › Connections and GitHub's way back, as the person: the page's status and text. */
async function bind(teamName: string, p: Person, installation: number): Promise<{ status: number; text: string }> {
  const opened = await fetch(`http://127.0.0.1:${one.httpPort}/github/v1/install`, { method: "POST", headers: { host: `${teamName}.${BASE_DOMAIN}`, authorization: `Bearer ${p.secret}` } });
  const state = new URL(((await opened.json()) as { url: string }).url).searchParams.get("state") ?? "";
  const r = await fetch(`http://127.0.0.1:${two.httpPort}/github/setup?${new URLSearchParams({ installation_id: String(installation), setup_action: "install", state })}`, { headers: { host: `accounts.${BASE_DOMAIN}` } });
  return { status: r.status, text: await r.text() };
}

/** The next read of team A's installations (they are read again once the last read is over 10 minutes old), through a
 * token for `repo` on either instance: whether fleetd still works on it. */
async function works(repo: string, on: Instance = one): Promise<boolean> {
  now += 11 * 60_000;
  return (await installationToken(deps, on.service, a, repo))?.token.startsWith("ghs_") === true;
}

const rowsOf = async (teamId: string) =>
  (await db.admin<{ installation_id: string; unowned_ms: string | null }[]>`select installation_id, unowned_ms from github_installations where team_id = ${teamId} order by installation_id`).map(
    (r) => `${r.installation_id}:${r.unowned_ms === null ? "administered" : new Date(Number(r.unowned_ms)).toISOString()}`,
  );
/** What team A's bots were told and not yet read, each with its row's number: a line told again would have a new one. */
const told = async () =>
  (await db.admin<{ n: string; project_id: string; line: string; text: string }[]>`
    select n, project_id, trigger ->> 'line' as line, trigger ->> 'text' as text from lead_triggers where team_id = ${a} order by n`).map((r) => ({ n: Number(r.n), bot: r.project_id, line: r.line, text: r.text }));
/** What fleetd itself said in team A's bots' chats, oldest first: the bot, the line, and what it was flagged with for the people's look. */
const said = async () =>
  (await db.admin<{ project_id: string; data: { author: string; by?: string; text: string; nudge?: { reason: string } } }[]>`
    select project_id, data from chat_messages where team_id = ${a} order by n`).map((r) => ({ bot: r.project_id, by: `${r.data.author}:${r.data.by}`, text: r.data.text, flag: r.data.nudge?.reason }));
/** The flags waiting in the bot's chat as the apps were last told (`chat.waiting`). */
const flagsTold = async (bot: string) =>
  (
    await db.admin<{ nudges: { reason: string }[] | null }[]>`
      select data #> '{data,nudges}' as nudges from events where team_id = ${a} and type = 'chat.waiting' and data ->> 'projectId' = ${bot} order by seq desc limit 1`
  )[0]?.nudges?.map((n) => n.reason);
/** The web app's page where a person connects their own GitHub, and the one where the workspace's is connected. */
const page = (hash: string) => `${webOrigin(one.service.config)}/?team=${a}#/settings/${hash}`;
/** Forgets what team A's bots were told and what fleetd said in their chats. */
const forget = async () => {
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await db.admin`delete from chat_messages where team_id = ${a}`;
};
const settings = async (p: Person = ada) => (await p.client.call<GithubAppGetOutput>("github_app_get")).app;
/** The requests for an organization's owners so far. */
const ownersAsked = () => gh.asked.filter((r) => /^\/orgs\/[^/]+\/members\?/.test(r.path));
/** The tokens narrowed from people's own that team A's agents still hold, by the account they are for. */
const narrowedHeld = async () =>
  (await db.admin<{ account: string }[]>`select account from github_handed_tokens where team_id = ${a} and kind = 'scoped' and cut_ms is null order by account`).map((r) => r.account);
/** The repositories team A's picker lists now: a read of its own once the last is over 10 minutes old. */
async function listed(on: Instance = one): Promise<string[]> {
  now += 11 * 60_000;
  return ((await teamRepos(deps, on.service, a))?.repos ?? []).map((r) => r.fullName).sort();
}
const projectRepos = async () => (await db.admin<{ project_id: string; repo_key: string }[]>`select project_id, repo_key from repos where team_id = ${a} order by n`).map((r) => `${r.project_id}:${r.repo_key}`);

/** A day as people read it: "20 May 2031". */
const dayOf = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const SAID = "fleetd said so in this chat, with the page to open, and flagged it for the people's look: don't repeat it, answer what they ask.";
const ONE_CLICK = "One click keeps it: an owner of acme on GitHub who is in this workspace connects their GitHub in Settings › Account › GitHub.";

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, app: gh.app };
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas: [githubArea(deps)] });
  two = await instance(db, "two", { clock, areas: [githubArea(deps)] });
  ada = await person(a, "a", "P1", "Ada", "owner");
  bo = await person(a, "a", "P2", "Bo", "admin");
  di = await person(a, "a", "P3", "Di", "member");
  cy = await person(b, "b", "P1", "Cy", "owner");
  for (const [login, id] of [["ada-gh", 7], ["bo-gh", 8], ["di-gh", 9], ["cy-gh", 10], ["zed-gh", 50]] as const) gh.userIds.set(login, id);
  gh.installs = [
    { id: 21, account: "acme", all: false, repos: ["acme/web", "acme/api"], permissions: WITH_MEMBERS },
    // An organization that never granted the App members: read.
    { id: 31, account: "globex", all: true, repos: ["globex/site"] },
    { id: 52, account: "ada-gh", type: "User", accountId: 7, all: true, repos: ["ada-gh/notes"] },
  ];
  gh.orgs.set("acme", { admins: ["ada-gh", "zed-gh"], members: ["bo-gh", "di-gh"] });
  gh.orgs.set("globex", { admins: ["ada-gh"], members: [] });
  gh.reachable.set("ada-gh", [21, 31, 52]);
  gh.reachable.set("bo-gh", [21]);
  await connect(ada, "ada-gh");
  await connect(bo, "bo-gh");
  // Another workspace's person, connected there.
  await connect(cy, "cy-gh");
  // Two bots of team A: one works on acme's repositories, one on someone else's.
  await one.service.db.transaction(
    a,
    (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values
      ('m1', 'shop', 'web', 'm1', 'shop', 'github.com/Acme/web'), ('m1', 'blog', 'notes', 'm1', 'blog', 'github.com/ada-gh/notes'), ('m1', 'else', 'x', 'm1', 'else', 'github.com/acme-labs/x')`,
  );
});
afterAll(() => stopWith(() => gh.stop(), db, one, two));
beforeEach(() => {
  gh.failNext = [];
  gh.membersAnswer = undefined;
  gh.membersOneAnswer = undefined;
  gh.publicOnly = false;
});

test("the person who connected it leaves the organization: another of the workspace's people who owns it keeps it, and nothing is said", async () => {
  // Ada connects acme and her own account, in the steps the install takes.
  expect((await bind("a", ada, 21)).status).toBe(200);
  expect((await bind("a", ada, 52)).status).toBe(200);
  expect(await works("acme/web")).toBe(true);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  // GitHub is asked as the installation, with its own token: never with a person's.
  const asks = ownersAsked();
  expect([...new Set(asks.map((r) => r.path))]).toEqual(["/orgs/acme/members?role=admin&per_page=100&page=1"]);
  expect(asks.every((r) => r.authorization?.startsWith("Bearer ghs_") === true)).toBe(true);
  // Bo, an admin of the workspace, owns acme on GitHub too; then Ada leaves acme there.
  gh.orgs.set("acme", { admins: ["zed-gh", "bo-gh"], members: ["di-gh"] });
  for (let day = 0; day < 20; day++) {
    now += DAY;
    expect(await works("acme/web", day % 2 === 0 ? one : two)).toBe(true);
  }
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  expect((await settings())?.lastTest).toBeUndefined();
  expect(await told()).toEqual([]);
  // A Test says what it always said.
  expect((await ada.client.call<GithubAppTestOutput>("github_app_test")).app.lastTest).toMatchObject({ ok: true, said: "fleetd's GitHub App is installed on acme (2 repositories), ada-gh (all 1 repositories), and its tokens work." });
});

test("an answer that doesn't say who owns it starts nothing: a refusal, a rate limit, another shape, no owner at all, a list cut off, no permission", async () => {
  // Nobody of the workspace owns acme now; GitHub just doesn't say so clearly.
  gh.orgs.set("acme", { admins: ["zed-gh"], members: ["bo-gh", "di-gh"] });
  const unclear: NonNullable<StandIn["membersAnswer"]>[] = [
    { status: 503 },
    { status: 500 },
    { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1000) + 60) }, body: { message: "API rate limit exceeded for installation." } },
    { status: 429, headers: { "retry-after": "1" }, body: { message: "You have exceeded a secondary rate limit." } },
    { status: 403, body: { message: "Resource not accessible by integration" } },
    { status: 404, body: { message: "Not Found" } },
    { status: 200, body: { message: "moved" } },
    { status: 200, body: [] },
    { status: 200, body: [{ login: "zed-gh" }] },
  ];
  for (const answer of unclear) {
    gh.membersAnswer = answer;
    const before = ownersAsked().length;
    expect(await works("acme/web")).toBe(true);
    expect(ownersAsked().length).toBeGreaterThan(before);
    expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  }
  gh.membersAnswer = undefined;
  // More owners than are read, none of them the workspace's: the list is cut off, and no "nobody" comes of it.
  gh.orgs.set("acme", { admins: Array.from({ length: 1001 }, (_, i) => `owner-${i}`), members: [] });
  for (let i = 0; i <= 1000; i++) gh.userIds.set(`owner-${i}`, 5000 + i);
  expect(await works("acme/web")).toBe(true);
  expect(ownersAsked().at(-1)?.path).toBe("/orgs/acme/members?role=admin&per_page=100&page=10");
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  // An installation without members: read would be shown the organization's public members only: it isn't asked.
  gh.orgs.set("acme", { admins: ["zed-gh"], members: [] });
  const acme = gh.installs.find((i) => i.id === 21);
  if (acme) acme.permissions = GRANTED;
  const before = ownersAsked().length;
  expect(await works("acme/web")).toBe(true);
  expect(ownersAsked().length).toBe(before);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  if (acme) acme.permissions = WITH_MEMBERS;
  expect((await settings())?.lastTest).toBeUndefined();
  expect(await told()).toEqual([]);
});

test("a list of public members alone says nothing: with an owner's membership concealed from it, nothing starts however long; an organization whose memberships are all public starts its 14 days", async () => {
  // Ada owns acme with her membership concealed, as GitHub makes a new member's; Zed's is public. GitHub shows the
  // installation the public members only.
  gh.orgs.set("acme", { admins: ["zed-gh", "ada-gh"], members: ["bo-gh"], open: ["zed-gh"] });
  gh.publicOnly = true;
  for (const days of [0, 1, 14, 30]) {
    now += days * DAY;
    expect(await works("acme/web", days % 2 === 0 ? one : two)).toBe(true);
    // Asked for the owners, the public members and every member: none of the lists shows a concealed one. Asked
    // for the listed owner's own membership, GitHub sends it on to the public members, as it does anyone.
    expect(gh.asked.filter((r) => r.path.startsWith("/orgs/acme/")).slice(-4).map((r) => r.path)).toEqual([
      "/orgs/acme/members?role=admin&per_page=100&page=1",
      "/orgs/acme/public_members?per_page=100&page=1",
      "/orgs/acme/members?per_page=100&page=1",
      "/orgs/acme/members/zed-gh",
    ]);
    expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  }
  expect((await settings())?.lastTest).toBeUndefined();
  expect(await told()).toEqual([]);
  // Every member's membership public, and none of the owners the workspace's. GitHub not answering on the owner's
  // own membership says nothing.
  gh.publicOnly = false;
  gh.orgs.set("acme", { admins: ["zed-gh"], members: ["bo-gh"], open: ["zed-gh", "bo-gh"] });
  now += 20 * DAY;
  gh.membersOneAnswer = { status: 503 };
  expect(await works("acme/web")).toBe(true);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  // It answers 204, as to a requester it shows concealed members to: the lists are the whole organization, its
  // owners are nobody's here, and the 14 days start.
  gh.membersOneAnswer = undefined;
  expect(await works("acme/web")).toBe(true);
  expect(gh.asked.filter((r) => r.path.startsWith("/orgs/acme/")).at(-1)?.path).toBe("/orgs/acme/members/zed-gh");
  const since = now;
  expect(await rowsOf(a)).toEqual([`21:${new Date(since).toISOString()}`, "52:administered"]);
  expect((await settings())?.lastTest?.said).toContain(`fleetd works on its repositories until ${dayOf(since + 14 * DAY)}`);
  // One member's concealed, no owner: the lists themselves say it, and the days run on from where they began.
  gh.orgs.set("acme", { admins: ["zed-gh"], members: ["bo-gh"], open: ["zed-gh"] });
  expect(await works("acme/web")).toBe(true);
  expect(gh.asked.filter((r) => r.path.startsWith("/orgs/acme/")).at(-1)?.path).toBe("/orgs/acme/members?per_page=100&page=1");
  expect(await rowsOf(a)).toEqual([`21:${new Date(since).toISOString()}`, "52:administered"]);
  // All public again, and the 14 days over: acme is taken off the workspace.
  gh.orgs.set("acme", { admins: ["zed-gh"], members: ["bo-gh"], open: ["zed-gh", "bo-gh"] });
  now = since + 13 * DAY;
  expect(await works("acme/web")).toBe(true);
  now = since + 14 * DAY;
  expect(await works("acme/web")).toBe(false);
  expect(await rowsOf(a)).toEqual(["52:administered"]);
  // Ada, an owner of acme again, connects it as the first time.
  gh.orgs.set("acme", { admins: ["zed-gh", "ada-gh"], members: ["bo-gh"], open: ["zed-gh"] });
  expect((await bind("a", ada, 21)).status).toBe(200);
  expect(await works("acme/web")).toBe(true);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  await forget();
});

test("nobody of the workspace owns it any more: Settings and the bot say so once, it works for 14 days, then ends; connecting again brings the repositories back", async () => {
  // Ada has left acme; its owners now are a stranger and Cy, who is another workspace's person.
  gh.orgs.set("acme", { admins: ["zed-gh", "cy-gh"], members: ["bo-gh", "di-gh"] });
  const projects = await projectRepos();
  expect(await works("acme/web")).toBe(true);
  const since = now;
  const until = dayOf(since + 14 * DAY);
  expect(await rowsOf(a)).toEqual([`21:${new Date(since).toISOString()}`, "52:administered"]);
  // Settings › Workspace › Connections shows it on the App's row, to everyone who reads it; a lead reads the same.
  const notice = `Nobody in this workspace administers acme on GitHub any more. fleetd works on its repositories until ${until}, then acme is taken off this workspace. ${ONE_CLICK}`;
  for (const p of [ada, bo, di]) expect((await settings(p))?.lastTest).toEqual({ at: new Date(since).toISOString(), ok: false, said: notice });
  // The bot working on acme's repositories is told once, and only that one.
  const first = await told();
  expect(first).toEqual([
    {
      n: first[0]?.n ?? 0,
      bot: "shop",
      line: "train",
      text: `GitHub: nobody in this workspace administers acme there any more, so on ${until} acme is taken off this workspace and fleetd stops working on its repositories. Nothing has changed yet. ${SAID} ${ONE_CLICK}`,
    },
  ]);
  // The people read it where they work: fleetd's own line in that bot's chat, one sentence with the page of the one
  // click, flagged for their look.
  const sinceSaid = {
    bot: "shop",
    by: "agent:fleetd",
    text: `Nobody in this workspace administers acme on GitHub any more, so fleetd stops working on acme's repositories on ${until} unless an owner of acme on GitHub who is in this workspace connects their GitHub: [Connect GitHub](${page("accounts")})`,
    flag: `GitHub: acme ends on ${until}`,
  };
  expect(await said()).toEqual([sinceSaid]);
  // The apps hear the chat's state with the flag in it, with no lead running to tell them.
  expect(await flagsTold("shop")).toEqual([`GitHub: acme ends on ${until}`]);
  // Eleven days of reads on both instances, GitHub failing some: it works, and nothing more is said.
  for (let day = 1; day <= 11; day++) {
    now = since + day * DAY;
    if (day % 3 === 0) gh.membersAnswer = { status: 503 };
    expect(await works("acme/web", day % 2 === 0 ? one : two)).toBe(true);
    gh.membersAnswer = undefined;
  }
  expect(await told()).toEqual(first);
  expect(await said()).toEqual([sinceSaid]);
  expect((await settings())?.lastTest?.said).toBe(notice);
  // Two days before the end the bot is told once more.
  now = since + 12 * DAY;
  expect(await works("acme/web")).toBe(true);
  expect(await works("acme/web", two)).toBe(true);
  const reminded = await told();
  expect(reminded.map((t) => [t.bot, t.text])).toEqual([
    ["shop", `GitHub: still nobody in this workspace administers acme there: on ${until} acme is taken off this workspace and fleetd stops working on its repositories. ${SAID} ${ONE_CLICK}`],
  ]);
  const remindSaid = {
    bot: "shop",
    by: "agent:fleetd",
    text: `Still nobody in this workspace administers acme on GitHub, so in two days, on ${until}, fleetd stops working on acme's repositories unless an owner of acme on GitHub who is in this workspace connects their GitHub: [Connect GitHub](${page("accounts")})`,
    flag: `GitHub: acme ends on ${until}`,
  };
  expect(await said()).toEqual([sinceSaid, remindSaid]);
  now = since + 13 * DAY;
  expect(await works("acme/api")).toBe(true);
  expect(await told()).toEqual(reminded);
  expect(await said()).toEqual([sinceSaid, remindSaid]);
  // The 14 days are over, and GitHub doesn't answer: nothing ends.
  now = since + 14 * DAY;
  gh.membersAnswer = { status: 503 };
  expect(await works("acme/web")).toBe(true);
  gh.failNext = [{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }];
  await works("acme/web");
  gh.failNext = [];
  expect(await rowsOf(a)).toEqual([`21:${new Date(since).toISOString()}`, "52:administered"]);
  // Bo, a member of acme and no owner, has an order on acme/web that works with his own GitHub, narrowed to it; Ada's
  // works on her own account's.
  for (const [person, account, repo] of [["P2", "Acme", "acme/web"], ["P1", "ada-gh", "ada-gh/notes"]] as const) {
    expect(await record(deps.sealing, one.service, a, { kind: "scoped", person, account, scope: `["${repo}"]`, source: `ghu_whole_${person}`, token: `ghu_narrowed_${person}`, expiresMs: now + 8 * 60 * 60_000 })).toBe(true);
  }
  expect(await narrowedHeld()).toEqual(["Acme", "ada-gh"]);
  // GitHub says again that nobody of the workspace owns it: acme is taken off the workspace, as Remove takes it, and
  // what was narrowed for its repositories is cut off with it, since fleetd's App is still installed there.
  gh.membersAnswer = undefined;
  expect(await works("acme/web")).toBe(false);
  expect(await narrowedHeld()).toEqual(["ada-gh"]);
  // One GitHub narrowed for acme's repositories while that happened isn't kept, though the workspace still has
  // another account: its maker revokes it and hands nothing.
  expect(await record(deps.sealing, one.service, a, { kind: "scoped", person: "P2", account: "Acme", scope: '["acme/api"]', source: "ghu_whole_P2", token: "ghu_narrowed_late", expiresMs: now + 8 * 60 * 60_000 })).toBe(false);
  expect(await narrowedHeld()).toEqual(["ada-gh"]);
  await db.admin`delete from github_handed_tokens where team_id = ${a} and kind = 'scoped'`;
  expect(await works("acme/web", two)).toBe(false);
  expect(await rowsOf(a)).toEqual(["52:administered"]);
  expect(await db.admin`select 1 from github_install_teams where installation_id = 21`).toHaveLength(0);
  expect(await works("ada-gh/notes")).toBe(true);
  const after = await settings();
  expect(after?.installations?.map((i) => i.account)).toEqual(["ada-gh"]);
  expect(after?.lastTest).toBeUndefined();
  expect((await told()).map((t) => [t.bot, t.text])).toEqual([
    [
      "shop",
      `GitHub: acme was taken off this workspace: for 14 days nobody in it administered acme on GitHub. fleetd can't reach its repositories now. ${SAID} An owner or admin of the workspace who administers acme on GitHub connects it again in Settings › Workspace › Connections, and its repositories are back as they were.`,
    ],
  ]);
  expect(await said()).toEqual([
    sinceSaid,
    remindSaid,
    {
      bot: "shop",
      by: "agent:fleetd",
      text: `acme was taken off this workspace, as nobody in it administered acme on GitHub for 14 days, so fleetd can't reach its repositories until an owner or admin of the workspace who administers acme on GitHub connects it again, which brings them back as they were: [Connect acme again](${page("hub/github")})`,
      flag: "GitHub: acme was taken off this workspace",
    },
  ]);
  // The projects kept their repositories: Bo, made an owner of acme on GitHub, connects it again as the first time.
  expect(await projectRepos()).toEqual(projects);
  expect((await bind("a", bo, 21)).status).toBe(403);
  gh.orgs.set("acme", { admins: ["zed-gh", "bo-gh"], members: ["di-gh"] });
  const again = await bind("a", bo, 21);
  expect(again.status).toBe(200);
  expect(again.text).toContain("fleetd now works on acme&#39;s repositories for your workspace.");
  expect(await works("acme/web")).toBe(true);
  expect(await works("acme/api", two)).toBe(true);
  expect(await one.service.db.transaction(a, (tx) => reaches(tx, "acme/web"))).toBe(true);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  expect(await projectRepos()).toEqual(projects);
  expect((await settings())?.lastTest).toBeUndefined();
  await forget();
});

test("someone of the workspace who owns it connects their GitHub within the 14 days: the date is gone; a person removed from the workspace counts no more", async () => {
  // Bo leaves acme too; Di, a member of the workspace, owns it on GitHub but never connected her GitHub in fleetd.
  gh.orgs.set("acme", { admins: ["zed-gh", "di-gh"], members: [] });
  expect(await works("acme/web")).toBe(true);
  const since = now;
  expect(await rowsOf(a)).toEqual([`21:${new Date(since).toISOString()}`, "52:administered"]);
  expect((await settings())?.lastTest?.ok).toBe(false);
  now = since + 5 * DAY;
  expect(await works("acme/web")).toBe(true);
  // The one click.
  expect((await connect(di, "di-gh")).me.login).toBe("di-gh");
  expect(await works("acme/web")).toBe(true);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  expect((await settings())?.lastTest).toBeUndefined();
  expect((await told()).map((t) => [t.bot, t.text])).toEqual([["shop", "GitHub: someone in this workspace administers acme there again, so it stays connected. fleetd said so in this chat. Nothing is left to do."]]);
  // In the chat: the day it would have ended, flagged, and then that it stays, which needs nobody's look.
  expect((await said()).map((m) => [m.bot, m.text, m.flag])).toEqual([
    ["shop", `Nobody in this workspace administers acme on GitHub any more, so fleetd stops working on acme's repositories on ${dayOf(since + 14 * DAY)} unless an owner of acme on GitHub who is in this workspace connects their GitHub: [Connect GitHub](${page("accounts")})`, `GitHub: acme ends on ${dayOf(since + 14 * DAY)}`],
    ["shop", "acme stays connected: someone in this workspace administers it on GitHub again.", undefined],
  ]);
  // Long past the old date nothing ends.
  now = since + 40 * DAY;
  expect(await works("acme/web")).toBe(true);
  expect(await rowsOf(a)).toEqual(["21:administered", "52:administered"]);
  // Di is removed from the workspace: her account keeps nothing here any more, and the 14 days start anew.
  await db.admin`update people set removed_ms = ${now} where team_id = ${a} and person_id = 'P3'`;
  expect(await works("acme/web")).toBe(true);
  expect(await rowsOf(a)).toEqual([`21:${new Date(now).toISOString()}`, "52:administered"]);
  // A Test at the end says why it is gone.
  now += 14 * DAY;
  const tested = await ada.client.call<GithubAppTestOutput>("github_app_test");
  expect(tested.app.lastTest?.ok).toBe(false);
  expect(tested.app.lastTest?.said).toEndWith("GitHub refused its installation on acme (nobody in this workspace administered it there for 14 days: it was taken off this workspace).");
  expect(await rowsOf(a)).toEqual(["52:administered"]);
  await forget();
});

test("a personal account stays while its own user is one of the workspace's people with their GitHub connected", async () => {
  expect(await works("ada-gh/notes")).toBe(true);
  expect(await rowsOf(a)).toEqual(["52:administered"]);
  // Ada disconnects her GitHub in fleetd: nobody of the workspace is ada-gh any more.
  await ada.client.call("github_disconnect", {});
  expect(await works("ada-gh/notes")).toBe(true);
  const since = now;
  expect(await rowsOf(a)).toEqual([`52:${new Date(since).toISOString()}`]);
  const until = dayOf(since + 14 * DAY);
  expect((await settings())?.lastTest).toEqual({
    at: new Date(since).toISOString(),
    ok: false,
    said: `Nobody in this workspace administers ada-gh on GitHub any more. fleetd works on its repositories until ${until}, then ada-gh is taken off this workspace. One click keeps it: ada-gh's owner who is in this workspace connects their GitHub in Settings › Account › GitHub.`,
  });
  expect((await told()).map((t) => t.bot)).toEqual(["blog"]);
  // Someone else of the workspace connecting their own GitHub changes nothing; Ada connecting hers ends the matter.
  now = since + 13 * DAY;
  expect(await works("ada-gh/notes")).toBe(true);
  expect(await rowsOf(a)).toEqual([`52:${new Date(since).toISOString()}`]);
  await connect(ada, "ada-gh");
  now = since + 15 * DAY;
  expect(await works("ada-gh/notes")).toBe(true);
  expect(await rowsOf(a)).toEqual(["52:administered"]);
  expect((await settings())?.lastTest).toBeUndefined();
});

test("an organization that never granted members: read is never asked and never ends, whoever leaves", async () => {
  expect((await bind("a", ada, 31)).status).toBe(200);
  gh.orgs.set("globex", { admins: ["zed-gh"], members: [] });
  const before = ownersAsked().length;
  for (const days of [1, 13, 14, 30, 400]) {
    now += days * DAY;
    expect(await works("globex/site")).toBe(true);
  }
  expect(ownersAsked().length).toBe(before);
  expect(await rowsOf(a)).toEqual(["31:administered", "52:administered"]);
  expect((await settings())?.lastTest).toBeUndefined();
  // The other workspace has nothing of this one's.
  expect(await rowsOf(b)).toEqual([]);
});

test("the repository list and a new repository go by the same read: the list starts the 14 days, and after them neither lists nor creates there", async () => {
  // Ada owns acme again and connects it, with the permission that creates repositories; then she leaves it.
  const acme = gh.installs.find((i) => i.id === 21);
  if (!acme) throw new Error("no acme");
  acme.permissions = { ...WITH_MEMBERS, administration: "write" };
  gh.appPermissions = { ...GRANTED, administration: "write" };
  gh.orgs.set("acme", { admins: ["zed-gh", "ada-gh"], members: [] });
  expect((await bind("a", ada, 21)).status).toBe(200);
  expect(await listed()).toEqual(["acme/api", "acme/web", "ada-gh/notes", "globex/site"]);
  expect(await rowsOf(a)).toEqual(["21:administered", "31:administered", "52:administered"]);
  gh.orgs.set("acme", { admins: ["zed-gh"], members: [] });
  // Nothing asks for a token: the picker's list alone finds it, and the 14 days start.
  expect(await listed(two)).toEqual(["acme/api", "acme/web", "ada-gh/notes", "globex/site"]);
  const since = now;
  expect(await rowsOf(a)).toEqual([`21:${new Date(since).toISOString()}`, "31:administered", "52:administered"]);
  now = since + 13 * DAY;
  expect(await listed()).toContain("acme/web");
  // Over, and GitHub doesn't say who owns it: it is listed still.
  now = since + 14 * DAY;
  gh.membersAnswer = { status: 503 };
  expect(await listed(two)).toContain("acme/web");
  // GitHub says nobody does: acme's repositories aren't listed, and acme is off the workspace.
  gh.membersAnswer = undefined;
  expect(await listed()).toEqual(["ada-gh/notes", "globex/site"]);
  expect(await rowsOf(a)).toEqual(["31:administered", "52:administered"]);

  // Connected again by an owner who then leaves; 14 days on, the first thing asked is a new repository there.
  gh.orgs.set("acme", { admins: ["zed-gh", "ada-gh"], members: [] });
  expect((await bind("a", ada, 21)).status).toBe(200);
  gh.orgs.set("acme", { admins: ["zed-gh"], members: [] });
  expect(await works("acme/web")).toBe(true);
  now += 14 * DAY;
  const made = gh.made.length;
  const refused = await createRepo(deps, two.service, a, { name: "fresh", private: true, owner: "acme" }).then(
    () => undefined,
    (e: { message: string }) => e.message,
  );
  expect(refused).toBe("fleetd's GitHub App isn't installed on acme.");
  expect(gh.made.length).toBe(made);
  expect(await rowsOf(a)).toEqual(["31:administered", "52:administered"]);
  await forget();
});

test("no bot works on the account's repositories, or only an archived one: it is said in the chat of the bot an owner of the workspace last wrote to, and nowhere while there is none", async () => {
  // initech is connected by Ada, its owner; the one bot with a repository of it is archived since. Then she leaves it.
  gh.installs.push({ id: 41, account: "initech", all: true, repos: ["initech/app"], permissions: WITH_MEMBERS });
  gh.orgs.set("initech", { admins: ["ada-gh", "zed-gh"], members: [] });
  gh.reachable.set("ada-gh", [21, 31, 41, 52]);
  expect((await bind("a", ada, 41)).status).toBe(200);
  expect(await works("initech/app")).toBe(true);
  gh.orgs.set("initech", { admins: ["zed-gh"], members: [] });
  /** A message the person sends from an app in a bot's chat. */
  const writes = (personId: string, name: string, bot: string) =>
    one.service.db.transaction(a, (tx) => add(tx, clock, { machineId: "m1", projectId: bot }, { author: "human", person: { personId, name }, client: "app", text: "Hello", delivery: "turn", request: `device:${bot}:${now}` }));
  const fleetdSaid = async () => (await said()).filter((m) => m.by === "agent:fleetd");
  // So far Ada has only written to that bot, and Bo, an admin and no owner, to another.
  await writes("P1", "Ada", "old");
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'old', 'app', 'm1', 'old', 'github.com/initech/app')`;
    await tx`insert into project_settings (machine_id, project_id, archived_ms) values ('m1', 'old', ${now})`;
  });
  await writes("P2", "Bo", "else");
  expect(await works("initech/app")).toBe(true);
  const since = now;
  const until = dayOf(since + 14 * DAY);
  expect(await rowsOf(a)).toEqual(["31:administered", `41:${new Date(since).toISOString()}`, "52:administered"]);
  expect((await settings())?.lastTest?.said).toContain(`Nobody in this workspace administers initech on GitHub any more. fleetd works on its repositories until ${until}`);
  expect(await fleetdSaid()).toEqual([]);
  expect(await told()).toEqual([]);
  // Ada writes to the blog bot, and Bo to another after her; two days before the end it is said where Ada wrote.
  now = since + 3 * DAY;
  await writes("P1", "Ada", "blog");
  now = since + 4 * DAY;
  await writes("P2", "Bo", "else");
  now = since + 12 * DAY;
  expect(await works("initech/app")).toBe(true);
  expect(await works("initech/app", two)).toBe(true);
  expect(await fleetdSaid()).toEqual([
    {
      bot: "blog",
      by: "agent:fleetd",
      text: `Still nobody in this workspace administers initech on GitHub, so in two days, on ${until}, fleetd stops working on initech's repositories unless an owner of initech on GitHub who is in this workspace connects their GitHub: [Connect GitHub](${page("accounts")})`,
      flag: `GitHub: initech ends on ${until}`,
    },
  ]);
  expect((await told()).map((t) => t.bot)).toEqual(["blog"]);
  // The end is said there too, with the page where it is connected again.
  now = since + 14 * DAY;
  expect(await works("initech/app")).toBe(false);
  expect(await rowsOf(a)).toEqual(["31:administered", "52:administered"]);
  expect((await fleetdSaid()).map((m) => [m.bot, m.flag, m.text.endsWith(`[Connect initech again](${page("hub/github")})`)])).toEqual([
    ["blog", `GitHub: initech ends on ${until}`, false],
    ["blog", "GitHub: initech was taken off this workspace", true],
  ]);
  // The reminder's flag, two days old, waits no more (a flag waits a day).
  expect(await flagsTold("blog")).toEqual(["GitHub: initech was taken off this workspace"]);
  await one.service.db.transaction(a, (tx) => tx`delete from repos where project_id = 'old'`);
  await forget();
});

test("a limited bot working on the account's repositories is told too, when whoever's look finds it out isn't on that bot", async () => {
  await connect(ada, "ada-gh");
  gh.installs.push({ id: 61, account: "hooli", all: true, repos: ["hooli/pay"], permissions: WITH_MEMBERS });
  gh.orgs.set("hooli", { admins: ["ada-gh", "zed-gh"], members: [] });
  gh.reachable.set("ada-gh", [21, 31, 52, 61]);
  expect((await bind("a", ada, 61)).status).toBe(200);
  const hr = { machineId: "m1", projectId: "hr" };
  await one.service.db.transaction(a, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'hr', 'pay', 'm1', 'hr', 'github.com/hooli/pay')`);
  await limitBot(db, a, hr, []);
  await forget();
  gh.orgs.set("hooli", { admins: ["zed-gh"], members: [] });
  now += 11 * 60_000;
  await bo.client.call<GithubAppTestOutput>("github_app_test");
  expect(await rowsOf(a)).toContain(`61:${new Date(now).toISOString()}`);
  const day = dayOf(now + 14 * DAY);
  expect((await told()).filter((l) => l.text.includes("hooli")).map((l) => [l.bot, l.line])).toEqual([["hr", "train"]]);
  expect((await said()).filter((l) => l.text.includes("hooli")).map((l) => [l.bot, l.flag])).toEqual([["hr", `GitHub: hooli ends on ${day}`]]);
});

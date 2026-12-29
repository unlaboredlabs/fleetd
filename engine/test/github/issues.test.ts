// Issues as orders on the cloud (src/github/issues.ts), against the stand-in GitHub: fleetd's App's signed `issues`
// webhook opens one order in the bot that watches the repo when a person with write access labels an issue `fleetd`,
// and the issue hears once that it started; a delivery twice, a labeller without write access, a bot, another team's
// repo or a bot whose switch is off opens nothing. The issue's text reaches the order fenced as untrusted, never as
// the person's words. Its PR gets `Fixes #N`, its landing one comment, and a close before anything landed tells the lead.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { githubArea } from "../../src/github/area.ts";
import { unlinkedComment } from "../../src/github/issues.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import type { Instance } from "../../src/instance.ts";
import { area as orders } from "../../src/orders/area.ts";
import { area as people } from "../../src/people/area.ts";
import { area as projects } from "../../src/projects/area.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { BASE_DOMAIN, database, instance, jobsUntil, mcpClient, project, type TestDb, team, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn, deliverWebhook } from "./standin.ts";

const now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const sealing: Sealing = { seal, open };

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let gh: StandIn;
let one: Instance;
let a: string;
let b: string;

/** What the stand-in's repositories answer: each login's permission, and every comment and PR edit made. */
const permissions = new Map<string, string>([["ada", "write"], ["bo", "read"], ["cy", "write"], ["zed", "write"]]);
let comments: { repo: string; n: number; body: string }[] = [];
let pullBodies = new Map<string, string>();
/** The PRs merged on GitHub, by number: their merge commits. */
const mergedPulls = new Map<string, string>();
let commentFails = 0;

async function client(teamId: string, teamName: string, personId: string | undefined): Promise<Client> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = new Bun.CryptoHasher("sha256").update(secret).digest("hex");
  if (personId) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${personId}, ${personId}, 'owner', ${now}) on conflict do nothing`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${teamId}, ${`K-${randomBytes(3).toString("hex")}`}, ${hash}, ${secret.slice(0, 8)}, 'k', ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, ${personId ? "human" : "agent"}, ${personId ?? null})`;
  return mcpClient([one.httpPort], teamName, secret);
}

/**
 * A repo of the team's bot m1/`bot`, as the projects area keeps it (its number is the team's counter): its own checkout,
 * or `checkout`, another project's directory it holds.
 */
async function repo(teamId: string, name: string, key: string, bot = "p1", checkout = bot): Promise<void> {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', ${bot}, ${name}, 'm1', ${checkout}, ${key})`;
  });
}

/** Each login's GitHub user id, as a delivery's `sender.id` carries it. */
const IDS: Record<string, number> = { ada: 101, bo: 102, cy: 103, nobody: 104, eve: 105, zed: 106, "renovate[bot]": 107 };

/**
 * `login`'s GitHub account, connected to fleetd by a person of the team (Settings › Account › GitHub), who joined the
 * team at `joined`; `as` is the login it had when it connected.
 */
async function connect(teamId: string, personId: string, login: string, joined = now, as = login): Promise<void> {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${personId}, ${login}, 'member', ${joined})
    on conflict (team_id, person_id) do update set created_ms = excluded.created_ms`;
  await db.admin`insert into github_accounts (team_id, person_id, data, sealed_access, access_expires_ms)
    values (${teamId}, ${personId}, ${{ connectedAt: new Date(now).toISOString(), login: as, userId: IDS[login] }}::jsonb, ${new Uint8Array([1])}, ${now + 3_600_000})`;
}

/** GitHub's `issues` delivery, signed as GitHub signs it unless `signature` says otherwise. */
async function deliver(payload: unknown, signature?: string): Promise<number> {
  const r = await deliverWebhook(one.httpPort, "issues", payload, signature ?? gh.sign);
  await r.arrayBuffer();
  return r.status;
}

let updated = 0;
/** An issue's `labeled` (or `closed`) delivery, by `login`, at a new update time each. */
const issueEvent = (action: "labeled" | "closed", n: number, login: string, o: { repo?: string; type?: string; body?: string; state?: "open" | "closed" } = {}) => ({
  action,
  installation: { id: 11 },
  repository: { full_name: o.repo ?? "acme/web" },
  sender: { login, type: o.type ?? "User", id: IDS[login] ?? 999 },
  label: { name: "fleetd" },
  issue: {
    number: n,
    title: `Fix the thing ${n}`,
    body: o.body ?? "The button does nothing.",
    html_url: `https://github.com/${o.repo ?? "acme/web"}/issues/${n}`,
    user: { login: "someone" },
    state: o.state ?? (action === "closed" ? "closed" : "open"),
    labels: [{ name: "fleetd" }],
    updated_at: new Date(Date.UTC(2031, 4, 6, 8, 0, updated++)).toISOString(),
  },
});

/** The issue jobs run until none is left but one GitHub refused: one that found its issue's key held waits 2 s for it. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await jobsUntil(db, one, ["github.issue%"]);
    const waiting = await db.admin`select 1 from jobs where kind like 'github.issue%' and error_kind is null limit 1`;
    if (waiting.length === 0) return;
    await Bun.sleep(2100);
  }
}

beforeAll(async () => {
  db = await database();
  gh = standIn();
  gh.extra = async (request, url) => {
    // The stand-in read the body already: it is the request it recorded last.
    const sent = () => JSON.parse(gh.asked.at(-1)?.body ?? "{}") as { body: string };
    const perm = /^\/repos\/acme\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
    if (perm) {
      const p = permissions.get(perm[1] as string);
      return p ? Response.json({ permission: p, role_name: p }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    const said = /^\/repos\/(acme\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (said && request.method === "POST") {
      if (commentFails > 0) {
        commentFails--;
        return Response.json({ message: "Server Error" }, { status: 500 });
      }
      comments.push({ repo: said[1] as string, n: Number(said[2]), body: sent().body });
      return Response.json({ id: comments.length }, { status: 201 });
    }
    const pull = /^\/repos\/acme\/web\/pulls\/(\d+)$/.exec(url.pathname);
    if (pull && request.method === "GET") {
      const sha = mergedPulls.get(pull[1] as string);
      return Response.json({ number: Number(pull[1]), body: pullBodies.get(pull[1] as string) ?? "Does the thing.", merged: sha !== undefined, merge_commit_sha: sha ?? null });
    }
    if (pull && request.method === "PATCH") {
      pullBodies.set(pull[1] as string, sent().body);
      return Response.json({ number: Number(pull[1]) });
    }
    return undefined;
  };
  const areas = [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), orders, people, projects];
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas });
  await client(a, "a", "p_aaaaaaaa");
  await client(a, "a", undefined);
  await project(db, a, "m1", "p1", "Ship the web");
  // The bot's own repo is acme/web on GitHub; team b has a bot on acme/other only.
  await repo(a, "web", "github.com/acme/web");
  await project(db, b, "m1", "p1");
  await repo(b, "other", "github.com/acme/other");
  // ada and bo connected their GitHub to team a, cy to team b; nobody and zed to no team.
  await connect(a, "p_aaaaaaaa", "ada");
  await connect(a, "p_bbbbbbbb", "bo");
  await connect(b, "p_cccccccc", "cy");
  // fleetd's App, installed on all of acme and bound to both teams.
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web", "acme/other", "acme/site"] }];
  await bound(db.admin, a, { id: 11, account: "acme" });
  await bound(db.admin, b, { id: 11, account: "acme" });
});
afterAll(() => stopWith(() => gh.stop(), db, one));
beforeEach(() => {
  comments = [];
  pullBodies = new Map();
});

async function issueOrders(): Promise<unknown[]> {
  return await db.admin`select data from workstreams where team_id = ${a} and data -> 'source' ->> 'channel' = 'issue'`;
}

test("a labeller without write access, one no team has, a bot and another team's repo open nothing", async () => {
  const before = (await issueOrders()).length;
  await deliver(issueEvent("labeled", 3, "bo"));
  const unlinked = issueEvent("labeled", 4, "nobody");
  await deliver(unlinked);
  await deliver(issueEvent("labeled", 5, "ada", { type: "Bot" }));
  await deliver(issueEvent("labeled", 6, "renovate[bot]"));
  await settle();
  expect(await issueOrders()).toHaveLength(before);
  // None of them is told anything: nobody, who no team has and who can't push either, hears nothing.
  expect(comments).toEqual([]);
  await deliver(unlinked);
  await settle();
  expect(comments).toEqual([]);
  // acme/other is team b's bot's: team a queues nothing for it, and team b, which hasn't ada, tells the issue how to
  // connect GitHub.
  await deliver(issueEvent("labeled", 7, "ada", { repo: "acme/other" }));
  expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = 'github.issue' and data -> 'issue' ->> 'repo' = 'acme/other'`).toHaveLength(0);
  expect(await db.admin`select 1 from jobs where team_id = ${b} and kind = 'github.issue'`).toHaveLength(1);
  await db.admin`delete from jobs where team_id = ${b}`;
});

test("two teams on one installation and one repo: a labelling opens one order, in the labeller's own team", async () => {
  // Team b has a bot on acme/web too.
  await project(db, b, "m1", "p2");
  await repo(b, "web", "github.com/acme/web", "p2");
  const ordersOf = async (teamId: string) =>
    (await db.admin<{ text: string }[]>`select data -> 'source' ->> 'text' as text from workstreams where team_id = ${teamId} and data -> 'source' ->> 'channel' = 'issue'`).map((r) => r.text);
  const before = { a: (await ordersOf(a)).length, b: (await ordersOf(b)).length };
  // ada is team a's: only team a opens it.
  await deliver(issueEvent("labeled", 12, "ada"));
  await settle();
  expect((await ordersOf(a)).filter((t) => t.includes("acme/web#12"))).toHaveLength(1);
  expect((await ordersOf(b)).filter((t) => t.includes("acme/web#12"))).toHaveLength(0);
  // cy is team b's: only team b opens it.
  await deliver(issueEvent("labeled", 13, "cy"));
  await settle();
  expect((await ordersOf(a)).filter((t) => t.includes("acme/web#13"))).toHaveLength(0);
  expect((await ordersOf(b)).filter((t) => t.includes("acme/web#13"))).toHaveLength(1);
  // zed can push but is no team's: no order anywhere, and one comment, not one per team, though GitHub delivers the
  // labelling twice; on a closed issue, nothing.
  comments = [];
  const zed = issueEvent("labeled", 14, "zed");
  await deliver(zed);
  await settle();
  await deliver(zed);
  await settle();
  await deliver(issueEvent("labeled", 15, "zed", { state: "closed" }));
  await settle();
  expect((await ordersOf(a)).length + (await ordersOf(b)).length).toBe(before.a + before.b + 2);
  expect(comments).toEqual([{ repo: "acme/web", n: 14, body: unlinkedComment("zed") }]);
  // eve is in both teams, b first, and connected to a as "eve-old" before a rename: one order, in team b.
  await connect(a, "p_eeeeeeee", "eve", now, "eve-old");
  await connect(b, "p_eeeeeeee", "eve", now - 86_400_000);
  permissions.set("eve", "write");
  await deliver(issueEvent("labeled", 16, "eve"));
  await settle();
  expect((await ordersOf(a)).filter((t) => t.includes("acme/web#16"))).toHaveLength(0);
  expect((await ordersOf(b)).filter((t) => t.includes("acme/web#16"))).toHaveLength(1);
  // Joined a first instead: team a.
  await db.admin`update people set created_ms = ${now - 2 * 86_400_000} where team_id = ${a} and person_id = 'p_eeeeeeee'`;
  await deliver(issueEvent("labeled", 17, "eve"));
  await settle();
  expect((await ordersOf(a)).filter((t) => t.includes("acme/web#17"))).toHaveLength(1);
  expect((await ordersOf(b)).filter((t) => t.includes("acme/web#17"))).toHaveLength(0);
});

test("a deleted bot's issues stay taken: their labelling, delivered again, opens no order in another bot that holds the repo; the rows go with their team", async () => {
  // Team c's bots p1 and p2 both hold acme/site; dee is team c's and may push.
  const c = await team(db, "c");
  const gone = { machineId: "m1", projectId: "p1" };
  await project(db, c, "m1", "p1");
  await project(db, c, "m1", "p2");
  await repo(c, "site", "github.com/acme/site", "p1");
  await repo(c, "site", "github.com/acme/site", "p2");
  await bound(db.admin, c, { id: 11, account: "acme" });
  IDS.dee = 108;
  permissions.set("dee", "write");
  await connect(c, "p_dddddddd", "dee");
  const ordersOf = async () =>
    (await db.admin<{ project: string }[]>`select project_id as project from workstreams where team_id = ${c} and data -> 'source' ->> 'channel' = 'issue'`).map((r) => r.project);
  const labelled = issueEvent("labeled", 31, "dee", { repo: "acme/site" });
  await deliver(labelled);
  await settle();
  expect(await ordersOf()).toEqual(["p1"]);
  expect(comments).toHaveLength(1);
  // An issue the bot left, with who labelled it and why.
  const left = { state: "left", labellingId: "webhook:32:2031-05-06T08:00:00.000Z", labelledAt: "2031-05-06T08:00:00.000Z", labelledBy: "bo", why: "bo has no write access to acme/site" };
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${c}, true)`;
    await tx`insert into issue_orders (repo, number, machine_id, project_id, data) values ('acme/site', 32, 'm1', 'p1', ${left}::jsonb)`;
  });

  await one.service.db.transaction(c, async (tx) => {
    await erase(tx, STAND_INS.erasing, gone);
    await projectForget(tx, gone);
  });
  // What recognises each labelling stays; who labelled it and why it was left are gone.
  const rows = await db.admin<{ number: string; data: Record<string, unknown> }[]>`select number, data from issue_orders where team_id = ${c} order by number`;
  expect(rows.map((r) => [Number(r.number), r.data.labellingId, r.data.labelledAt, r.data.labelledBy, r.data.why])).toEqual([
    [31, `webhook:31:${labelled.issue.updated_at}`, labelled.issue.updated_at, "", undefined],
    [32, left.labellingId, left.labelledAt, "", undefined],
  ]);
  await deliver(labelled);
  await settle();
  expect(await ordersOf()).toEqual([]);
  expect(comments).toHaveLength(1);

  // A later labelling the other bot leaves, by fay who may not push, is filed under that bot: its labeller and reason
  // go with it in turn.
  IDS.fay = 109;
  permissions.set("fay", "read");
  await connect(c, "p_ffffffff", "fay");
  await deliver(issueEvent("labeled", 31, "fay", { repo: "acme/site" }));
  await settle();
  const row31 = async () =>
    (await db.admin<{ project_id: string; data: Record<string, unknown> }[]>`select project_id, data from issue_orders where team_id = ${c} and number = 31`).map((r) => [r.project_id, r.data.labelledBy, r.data.why]);
  expect(await row31()).toEqual([["p2", "fay", "fay has no write access to acme/site"]]);
  expect(await ordersOf()).toEqual([]);
  await one.service.db.transaction(c, async (tx) => {
    await erase(tx, STAND_INS.erasing, { machineId: "m1", projectId: "p2" });
    await projectForget(tx, { machineId: "m1", projectId: "p2" });
  });
  expect(await row31()).toEqual([["p2", "", undefined]]);

  // The rows go with their team.
  await db.admin`delete from teams where team_id = ${c}`;
  expect(await db.admin`select 1 from issue_orders where team_id = ${c}`).toHaveLength(0);
});

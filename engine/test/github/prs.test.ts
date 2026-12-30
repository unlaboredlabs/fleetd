import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ownNumber } from "fleetd/shared/git_host";
import type { Change, PrFilesOutput, PrListOutput } from "fleetd/contracts";
import { area as app } from "../../src/app/area.ts";
import * as dbs from "../../src/db.ts";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { PrReads } from "../../src/github/prs.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import type { Instance } from "../../src/instance.ts";
import { area as people } from "../../src/people/area.ts";
import { area as tasks } from "../../src/tasks/area.ts";
import { area as train } from "../../src/train/area.ts";
import { database, instance, key, mcpClient, project, streaming, type TestDb, team, stopWith } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { bound, type StandIn, standIn, githubPerson } from "./standin.ts";

const now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
/** The vault's own sealing under the team's key. */
const sealing: Sealing = { seal, open };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let other: Client;
let m1: Awaited<ReturnType<typeof project>>;
const HEAD = "a".repeat(40);
const PR = "https://github.com/acme/web/pull/5";

const person = async (teamId: string, teamName: string, personId: string): Promise<Client> => (await githubPerson(db, [one.httpPort, two.httpPort], teamId, teamName, personId, { createdMs: now })).client;

/** What was started behind an answer (`apart`: a list's reads ahead, and what is stored of it) and hasn't ended yet. */
const running = new Set<Promise<unknown>>();
const { apart } = dbs;
const watched = spyOn(dbs, "apart").mockImplementation((work) => {
  const started = apart(work);
  if (started instanceof Promise) {
    const ended = started.then(() => {}, () => {}).finally(() => running.delete(ended));
    running.add(ended);
  }
  return started;
});
/** Once all of that has ended, and what it started in turn. */
const quiet = async () => {
  while (running.size > 0) await Promise.all(running);
};

/** Rows as the train keeps them, written as the team. */
async function asTeam(teamId: string, work: (tx: Bun.TransactionSQL) => Promise<unknown>) {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await work(tx);
  });
}

beforeAll(async () => {
  db = await database();
  gh = standIn();
  const areas = [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), people, tasks, train];
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  other = await person(b, "b", "p_aaaaaaaa");
  m1 = await project(db, a, "m1", "p1", "Ship the web");
  // fleetd's App, installed on all of acme and bound to team a.
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web"] }];
  await bound(db.admin, a, { id: 11, account: "acme" });
  const change: Change = {
    changeId: "X1",
    repo: "acme/web",
    prNumber: 5,
    prUrl: PR,
    branch: "fleetd/T1-ship",
    headSha: HEAD,
    projectRef: m1.projectRef,
    workstreamId: m1.workstreamId,
    state: "queued",
    reviews: [],
    createdAt: "2031-05-01T00:00:00.000Z",
    updatedAt: "2031-05-03T00:00:00.000Z",
  };
  await asTeam(a, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/web', 'm1', 'p1', 0)`;
    await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values ('acme/web', 5, 'queued', 'm1', 'p1', 1, ${change}::jsonb)`;
  });
});
afterAll(() => {
  watched.mockRestore();
  return stopWith(() => gh.stop(), db, one, two);
});

test("another team reaches none of it: its PRs, its project, its files", async () => {
  expect((await other.call<Refused>("pr_get", { repo: "acme/web", number: 5 })).refused).toMatchObject({ code: "not_found", message: "No bot of this fleet lands PRs on acme/web." });
  expect((await other.call<Refused>("pr_files", { repo: "acme/web", number: 5 })).refused.code).toBe("not_found");
  expect((await other.call<Refused>("pr_list", { projectRef: m1.projectRef })).refused).toMatchObject({ code: "not_found", message: "No bot p1 on m1." });
});

const appDeps = (): Deps => ({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app });

test("concurrent page reads on an unread installation both succeed, on one instance or across two", async () => {
  const installReads = () => gh.asked.filter((r) => r.method === "GET" && r.path === "/app/installations/11").length;
  // Same instance: two parallel page reads (open + closed) right after bind() (`read_ms` is NULL).
  const c = await team(db, "c");
  await bound(db.admin, c, { id: 11, account: "acme" });
  const beforeSame = installReads();
  const sameReads = new PrReads(appDeps(), one.service, c);
  const [openSame, closedSame] = await Promise.all([sameReads.page("acme/web", false), sameReads.page("acme/web", true)]);
  expect(openSame.error).toBeUndefined();
  expect(closedSame.error).toBeUndefined();
  expect(openSame.value?.pulls).toHaveLength(1);
  expect(closedSame.value?.pulls).toHaveLength(1);
  expect(installReads() - beforeSame).toBe(1);

  // Across two instances: both arrive while `read_ms` is NULL; the loser waits for the winner's read.
  const d = await team(db, "d");
  await bound(db.admin, d, { id: 11, account: "acme" });
  const beforeCross = installReads();
  const [openCross, closedCross] = await Promise.all([
    new PrReads(appDeps(), one.service, d).page("acme/web", false),
    new PrReads(appDeps(), two.service, d).page("acme/web", true),
  ]);
  expect(openCross.error).toBeUndefined();
  expect(closedCross.error).toBeUndefined();
  expect(openCross.value?.pulls).toHaveLength(1);
  expect(closedCross.value?.pulls).toHaveLength(1);
  expect(installReads() - beforeCross).toBe(1);
});

test("a lost read lease on an unread installation is never reported as not installed and never cached", async () => {
  const e = await team(db, "e");
  await bound(db.admin, e, { id: 11, account: "acme" });
  await asTeam(e, (tx) => tx`insert into leases (name, holder, expires_at) values ('github.read', 'other-instance', now() + interval '60 seconds')`);
  const reads = new PrReads(appDeps(), one.service, e);
  const blocked = await reads.page("acme/web", false);
  expect(blocked.error).toBeDefined();
  expect(blocked.error).not.toContain("isn't installed");
  // Once the lease clears, the very next call at the same timestamp succeeds (nothing was cached).
  await asTeam(e, (tx) => tx`delete from leases where name = 'github.read'`);
  const ok = await reads.page("acme/web", false);
  expect(ok.error).toBeUndefined();
  expect(ok.value?.pulls).toHaveLength(1);
  // A repository the read installation genuinely doesn't reach still says so.
  const missing = await reads.page("other/nope", false);
  expect(missing.error).toContain("isn't installed on other/nope");
});

test("an app's list doesn't wait for GitHub while one of the last day is kept, its own or another instance's, and hears when the read behind it brought news", async () => {
  let at = now;
  const live = await instance(db, "live", { clock: { now: () => at }, areas: [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), app, people, tasks, train] });
  const { ws } = await streaming(live.httpPort, "a", await key(db, a, "app", { human: true, role: "admin" }));
  const lead = await mcpClient([live.httpPort], "a", await key(db, a, "lead", { role: "read" }));
  let title = "First";
  let held: Promise<void> | undefined;
  const { graphql, installs } = gh;
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web", "acme/listed"] }];
  // The repo's pages as this test says them, given once `held` ends.
  let answered = 0;
  gh.graphql = async (query) => {
    const said = title;
    await held;
    answered += 1;
    const pull = { number: 5, title: said, state: "OPEN", isDraft: false, author: { login: "ada" }, headRefName: "fleetd/T1-ship", headRefOid: HEAD, createdAt: "2031-05-01T00:00:00Z", updatedAt: "2031-05-02T00:00:00Z", mergedAt: null, closedAt: null, reviewDecision: "REVIEW_REQUIRED", url: "https://github.com/acme/listed/pull/5", commits: { nodes: [] } };
    return { data: { repository: { pullRequests: { nodes: query.includes("[OPEN]") ? [pull] : [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
  };
  await asTeam(a, (tx) => tx`update changes set repo = 'acme/listed', data = jsonb_set(jsonb_set(data, '{repo}', '"acme/listed"'), '{prUrl}', '"https://github.com/acme/listed/pull/5"')`);
  await asTeam(a, (tx) => tx`update trains set repo = 'acme/listed'`);
  let id = 0;
  const titles = async () => {
    const n = String(++id);
    await ws.send({ t: "call", id: n, tool: "pr_list", input: { projectRef: m1.projectRef } });
    const answer = (await ws.next((f) => f.id === n)) as unknown as { output: PrListOutput };
    return answer.output.prs.map((p) => p.title);
  };
  try {
    expect(await titles()).toEqual(["First"]);
    const perRead = answered;
    // Within a minute it is the one kept, and GitHub isn't asked.
    title = "Second";
    expect(await titles()).toEqual(["First"]);
    // Past it, the app has the last one at once, with GitHub not answering yet.
    at += 61_000;
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    expect(await titles()).toEqual(["First"]);
    gate.resolve();
    const told = await ws.next((f) => f.t === "event" && f.type === "pr.listed");
    expect(told).toMatchObject({ machineId: "m1", projectId: "p1" });
    expect(await titles()).toEqual(["Second"]);
    // Nothing new: nothing is told, and nothing is waited for.
    at += 61_000;
    const before = answered;
    expect(await titles()).toEqual(["Second"]);
    await until(() => answered === before + perRead, "the read behind it");
    title = "Third";
    // A caller that hears no events waits for GitHub, as does an app whose list is too old.
    at += 61_000;
    expect((await lead.call<PrListOutput>("pr_list", { projectRef: m1.projectRef })).prs.map((p) => p.title)).toEqual(["Third"]);
    title = "Fourth";
    at += 25 * 3600_000;
    expect(await titles()).toEqual(["Fourth"]);
    expect((await db.admin`select 1 from events where team_id = ${a} and type = 'pr.listed'`).length).toBe(1);

    // An instance just started shows the last one another read, hours old, with GitHub not answering yet, and tells what is new.
    title = "Fifth";
    at += 9 * 3600_000;
    const started = await instance(db, "started", { clock: { now: () => at }, areas: [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), app, people, tasks, train] });
    const fresh = await streaming(started.httpPort, "a", await key(db, a, "app", { human: true, role: "admin" }));
    const there = async (session = fresh.ws, r = m1.projectRef) => {
      const n = String(++id);
      await session.send({ t: "call", id: n, tool: "pr_list", input: { projectRef: r } });
      return ((await session.next((f) => f.id === n)) as unknown as { output: PrListOutput }).output;
    };
    try {
      const slow = Promise.withResolvers<void>();
      held = slow.promise;
      expect((await there()).prs.map((p) => p.title)).toEqual(["Fourth"]);
      // Another team with the same repo isn't shown it: it waits for its own.
      const c = await team(db, "listed2");
      await bound(db.admin, c, { id: 11, account: "acme" });
      const own = await project(db, c, "m1", "p1", "Ship the web");
      await asTeam(c, (tx) => tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/listed', 'm1', 'p1', 0)`);
      const theirs = await streaming(started.httpPort, "listed2", await key(db, c, "app", { human: true, role: "admin" }));
      const waits = there(theirs.ws, own.projectRef);
      expect(await Promise.race([waits, Bun.sleep(150).then(() => "waiting")])).toBe("waiting");
      slow.resolve();
      expect((await waits).prs.map((p) => p.title)).toEqual(["Fifth"]);
      theirs.ws.close();
      await fresh.ws.next((f) => f.t === "event" && f.type === "pr.listed");
      expect((await there()).prs.map((p) => p.title)).toEqual(["Fifth"]);

      // Once GitHub says the App is no longer on the repo, nothing of it is left for another instance to show.
      gh.installs = [{ id: 11, account: "acme", all: false, repos: ["acme/web"] }];
      await db.admin`update github_installations set read_ms = null where team_id = ${a}`;
      at += 61_000;
      await there();
      await until(async () => (await db.admin`select 1 from github_reads where team_id = ${a} and repo = 'acme/listed' and subject like 'shown:%'`).length === 0, "what was stored goes");
    } finally {
      fresh.ws.close();
      await started.stop();
    }
  } finally {
    Object.assign(gh, { graphql, installs });
    ws.close();
    await live.stop();
  }
});

test("a read behind the answer that isn't kept brings no news, as each app told of it would ask, fail and be told again", async () => {
  let at = now;
  const live = await instance(db, "behind", { clock: { now: () => at }, areas: [people, tasks, train] });
  try {
    const f = await team(db, "f");
    await bound(db.admin, f, { id: 11, account: "acme" });
    const first = await new PrReads(appDeps(), live.service, f).page("acme/web", false);
    expect(first.value?.pulls).toHaveLength(1);
    // The installation is due again, and another instance holds the lease to read it: no token meanwhile.
    at += 61_000;
    await asTeam(f, async (tx) => {
      await tx`update github_installations set read_ms = null`;
      await tx`insert into leases (name, holder, expires_at) values ('github.read', 'other-instance', now() + interval '60 seconds')`;
    });
    expect((await new PrReads(appDeps(), live.service, f).page("acme/web", false)).error).toBeDefined();
    const behind: Promise<boolean>[] = [];
    for (let i = 0; i < 2; i++) expect(await new PrReads(appDeps(), live.service, f, behind).page("acme/web", false)).toEqual(first);
    expect(await Promise.all(behind)).toEqual([false, false]);
  } finally {
    await live.stop();
  }
});

test("going on down a long list doesn't wait for GitHub, and gives what a list read anew from its first page gives", async () => {
  let at = now;
  const areas = () => [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), app, people, tasks, train];
  const live = await instance(db, "deep", { clock: { now: () => at }, areas: areas() });
  const t = await team(db, "deep");
  await bound(db.admin, t, { id: 11, account: "acme" });
  const bot = await project(db, t, "m1", "p1", "Ship the web");
  await asTeam(t, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/long', 'm1', 'p1', 0)`;
    // One the train landed, far down, which GitHub shows closed.
    const landed = { changeId: "X1", repo: "acme/long", prNumber: 40, prUrl: "https://github.com/acme/long/pull/40", branch: "b40", headSha: "40".padStart(40, "0"), projectRef: { machineId: "m1", projectId: "gone" }, workstreamId: "W1", state: "merged", reviews: [], createdAt: "2031-01-01T00:00:00.000Z", updatedAt: "2031-01-02T00:00:00.000Z" };
    await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values ('acme/long', 40, 'merged', 'm1', 'gone', 1, ${landed}::jsonb)`;
  });
  const { graphql, installs } = gh;
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web", "acme/long"] }];
  const iso = (minutes: number) => new Date(Date.UTC(2031, 0, 1) + minutes * 60_000).toISOString();
  const pr = (number: number) => ({ number, title: `PR ${number}`, state: "CLOSED", isDraft: false, author: { login: "ada" }, headRefName: `b${number}`, headRefOid: String(number).padStart(40, "0"), createdAt: iso(0), updatedAt: iso(number), mergedAt: null, closedAt: iso(number) as string | null, reviewDecision: null, url: `https://github.com/acme/long/pull/${number}` });
  const pulls = Array.from({ length: 400 }, (_, i) => pr(i + 1));
  // GitHub's pages, by update, as long as asked for; a cursor says how old the last of the page before it is.
  let asked: string[] = [];
  let held: Promise<void> | undefined;
  gh.graphql = async (query, { after, first }) => {
    const open = query.includes("[OPEN]");
    asked.push(`${open ? "open" : "closed"} ${after ?? "first"}`);
    await held;
    const past = pulls.filter((p) => (p.state === "OPEN") === open && (after === undefined || p.updatedAt < (after as string))).sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1));
    const nodes = past.slice(0, first as number).map((p) => ({ ...p, commits: { nodes: [] } }));
    return { data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: past.length > (first as number), endCursor: nodes.at(-1)?.updatedAt ?? null } } } } };
  };
  const { ws } = await streaming(live.httpPort, "deep", await key(db, t, "app", { human: true, role: "admin" }));
  const lead = await key(db, t, "lead", { role: "read" });
  let id = 0;
  const list = async (cursor?: string) => {
    const n = String(++id);
    await ws.send({ t: "call", id: n, tool: "pr_list", input: { projectRef: bot.projectRef, ...(cursor ? { cursor } : {}) } });
    return ((await ws.next((f) => f.id === n)) as unknown as { output: PrListOutput }).output;
  };
  const shown = ({ prs, nextCursor, truncated }: PrListOutput) => ({ prs, nextCursor, truncated });
  /** The page as an instance that has read nothing yet gives it: from GitHub's first page on, one after another. */
  const anew = async (cursor?: string) => {
    await quiet();
    const mine = asked;
    asked = [];
    const stored = await db.admin`delete from github_reads where team_id = ${t} and subject like 'shown:%' returning repo, subject, read_ms, data::text as data`;
    const other = await instance(db, `anew-${++id}`, { clock: { now: () => at }, areas: areas() });
    try {
      return shown(await (await mcpClient([other.httpPort], "deep", lead)).call<PrListOutput>("pr_list", { projectRef: bot.projectRef, ...(cursor ? { cursor } : {}) }));
    } finally {
      await other.stop();
      await db.admin`delete from github_reads where team_id = ${t} and subject like 'shown:%'`;
      for (const r of stored) await db.admin`insert into github_reads (team_id, repo, subject, read_ms, data) values (${t}, ${r.repo}, ${r.subject}, ${r.read_ms}, ${r.data}::text::jsonb)`;
      asked = mine;
    }
  };
  /** Page `cursor`, given with GitHub not answering. */
  const atOnce = async (cursor?: string) => {
    await quiet();
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    try {
      return shown(await list(cursor));
    } finally {
      held = undefined;
      gate.resolve();
    }
  };
  try {
    const cursors: (string | undefined)[] = [undefined];
    const numbers: number[] = [];
    for (let page = shown(await list()); ; page = await atOnce(cursors.at(-1))) {
      expect(page).toEqual(await anew(cursors.at(-1)));
      numbers.push(...page.prs.map((row) => row.number));
      const landed = page.prs.find((row) => row.number === 40);
      if (landed) expect(landed.state).toBe("merged");
      if (!page.nextCursor) break;
      cursors.push(page.nextCursor);
    }
    expect(numbers).toEqual(Array.from({ length: 400 }, (_, i) => 400 - i));
    // Each of GitHub's pages was asked for once, however far down the list went.
    expect(asked.sort()).toEqual([...new Set(asked)]);
    expect(asked).toHaveLength(6);

    // Some change meanwhile: one far down gets a new title, one is opened again. Both move, and nothing else is lost.
    const change = (number: number, minutes: number, to: Partial<(typeof pulls)[number]>) => Object.assign(pulls.find((p) => p.number === number)!, { updatedAt: iso(minutes), ...to });
    change(150, 1000, { title: "Another title" });
    change(151, 1001, { state: "OPEN", closedAt: null });
    at += 61_000;
    await list();
    await quiet();
    asked = [];
    for (const cursor of cursors) expect(await atOnce(cursor)).toEqual(await anew(cursor));
    await quiet();
    expect(asked).toEqual([]);

    // More changed than GitHub's first page holds: what was read before joins further down, where GitHub's pages reach it.
    for (let n = 1; n <= 60; n++) change(n, 2000 + n, { title: "Touched" });
    at += 11 * 60_000;
    await list();
    await quiet();
    for (const cursor of cursors.slice(1)) expect(shown(await list(cursor))).toEqual(await anew(cursor));

    // An instance just started has read nothing itself: it gives each page with GitHub not answering, from what the others stored.
    await quiet();
    await until(async () => (await db.admin`select data->'pulls'->0->>'title' as title from github_reads where team_id = ${t} and subject = 'shown:walk'`)[0]?.title === "Touched", "the newer list stored");
    const started = await instance(db, "started-deep", { clock: { now: () => at }, areas: areas() });
    const fresh = await streaming(started.httpPort, "deep", await key(db, t, "app2", { human: true, role: "admin" }));
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    const far: ReturnType<typeof shown>[] = [];
    try {
      for (const cursor of [cursors[3], ...cursors]) {
        const n = String(++id);
        await fresh.ws.send({ t: "call", id: n, tool: "pr_list", input: { projectRef: bot.projectRef, ...(cursor ? { cursor } : {}) } });
        far.push(shown(((await fresh.ws.next((f) => f.id === n)) as unknown as { output: PrListOutput }).output));
      }
    } finally {
      held = undefined;
      gate.resolve();
      fresh.ws.close();
      await started.stop();
    }
    for (const [i, cursor] of [cursors[3], ...cursors].entries()) expect(far[i]).toEqual(await anew(cursor));

    // Another team's list of the same repo is read for that team.
    const u = await team(db, "deep2");
    await bound(db.admin, u, { id: 11, account: "acme" });
    const own = await project(db, u, "m1", "p1", "Ship the web");
    await asTeam(u, (tx) => tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/long', 'm1', 'p1', 0)`);
    await quiet();
    asked = [];
    await (await mcpClient([live.httpPort], "deep2", await key(db, u, "lead", { role: "read" }))).call<PrListOutput>("pr_list", { projectRef: own.projectRef, cursor: cursors[3] });
    expect(asked.filter((a) => a.startsWith("closed")).length).toBeGreaterThan(2);
  } finally {
    Object.assign(gh, { graphql, installs });
    ws.close();
    await live.stop();
  }
});

test("one who goes down a list faster than GitHub gives its pages finds the next five read ahead, and no more", async () => {
  const live = await instance(db, "quick", { clock, areas: [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), app, people, tasks, train] });
  const t = await team(db, "quick");
  await bound(db.admin, t, { id: 11, account: "acme" });
  const bot = await project(db, t, "m1", "p1", "Ship the web");
  await asTeam(t, (tx) => tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/many', 'm1', 'p1', 0)`);
  const { graphql, installs } = gh;
  gh.installs = [{ id: 11, account: "acme", all: true, repos: ["acme/web", "acme/many"] }];
  // 1,000 closed ones, given a page at a time; a cursor says how many came before it.
  const asked: number[] = [];
  let on = 0;
  let most = 0;
  let held: Promise<void> | undefined;
  gh.graphql = async (query, { after, first }) => {
    if (query.includes("[OPEN]")) return { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
    const from = Number(after ?? 0);
    asked.push(from);
    most = Math.max(most, ++on);
    await held;
    await Bun.sleep(5);
    on--;
    const nodes = Array.from({ length: Math.min(first as number, 1000 - from) }, (_, i) => {
      const number = 1000 - from - i;
      const time = new Date(Date.UTC(2031, 0, 1) + number * 60_000).toISOString();
      return { number, title: `PR ${number}`, state: "CLOSED", isDraft: false, author: { login: "ada" }, headRefName: `b${number}`, headRefOid: HEAD, createdAt: time, updatedAt: time, mergedAt: null, closedAt: time, reviewDecision: null, url: `https://github.com/acme/many/pull/${number}`, commits: { nodes: [] } };
    });
    return { data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: from + nodes.length < 1000, endCursor: String(from + nodes.length) } } } } };
  };
  const { ws } = await streaming(live.httpPort, "quick", await key(db, t, "app", { human: true, role: "admin" }));
  let id = 0;
  const list = async (cursor?: string) => {
    const n = String(++id);
    await ws.send({ t: "call", id: n, tool: "pr_list", input: { projectRef: bot.projectRef, ...(cursor ? { cursor } : {}) } });
    return ((await ws.next((f) => f.id === n)) as unknown as { output: PrListOutput }).output;
  };
  try {
    const numbers: number[] = [];
    // Open apps read the first page again and again: one page after it is read, once.
    let page = await list();
    numbers.push(...page.prs.map((row) => row.number));
    await quiet();
    await list();
    await quiet();
    expect(asked).toEqual([0, 50]);
    page = await list(page.nextCursor);
    numbers.push(...page.prs.map((row) => row.number));
    await quiet();
    const ahead = [...asked];
    expect(ahead).toEqual([0, 50, 150, 250, 350]);
    // GitHub gives nothing more meanwhile.
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    for (let i = 0; i < 5; i++) {
      page = await list(page.nextCursor);
      numbers.push(...page.prs.map((row) => row.number));
    }
    expect(numbers.length).toBeGreaterThan(350);
    expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, i) => 1000 - i));
    held = undefined;
    gate.resolve();
    await quiet();
    // Each of GitHub's pages once, one at a time.
    expect(asked).toEqual([0, 50, 150, 250, 350, 450, 550, 650, 750].slice(0, asked.length));
    expect(asked.length).toBeGreaterThan(ahead.length);
    expect(most).toBe(1);
  } finally {
    Object.assign(gh, { graphql, installs });
    ws.close();
    await live.stop();
  }
});

test("the list shows a change once and either number pages the checked commit's files after landing", async () => {
  const t = await team(db, "direct");
  const { projectRef } = await project(db, t, "m1", "shop");
  await bound(db.admin, t, { id: 11, account: "acme" });
  const repo = "acme/web";
  const number = ownNumber(1);
  const base = "b".repeat(40);
  const tip = "c".repeat(40);
  await asTeam(t, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${repo}, 'm1', 'shop', 0)`;
    await tx`insert into own_changes (repo, number, branch, base, title, created_ms, closed_ms, tip, landing_base, landing_sha, landed_sha, host_pr, host_closed)
      values (${repo}, ${number}, 'work', 'main', 'Cart', ${now - 100}, ${now}, ${tip}, ${base}, ${HEAD}, ${HEAD}, 5, true)`;
  });
  const was = gh.extra;
  const path = `/repos/${repo}/compare/${base}...${HEAD}`;
  const files = Array.from({ length: 101 }, (_, i) => ({ filename: `${i}.ts`, status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+a\n+b" }));
  gh.extra = (request, url) => url.pathname === path ? Response.json({ files }) : was?.(request, url);
  try {
    const reader = await mcpClient([one.httpPort], "direct", await key(db, t, "reader", { role: "read" }));
    const list = await reader.call<PrListOutput>("pr_list", { projectRef });
    expect(list.prs).toMatchObject([{ title: "Cart", state: "merged", number, hostPr: { number: 5, url: PR } }]);
    expect(await reader.call("pr_get", { repo, number: 5 })).toMatchObject({
      headSha: HEAD, changedFiles: 101, additions: 202, deletions: 0, pr: { number, title: "Cart", state: "merged" },
    });
    const first = await reader.call<PrFilesOutput>("pr_files", { repo, number });
    expect(first).toMatchObject({ headSha: HEAD, total: 101, nextOffset: 100 });
    expect(first.files).toHaveLength(100);
    expect(await reader.call("pr_files", { repo, number: 5, offset: first.nextOffset })).toMatchObject({ files: [{ path: "100.ts" }] });
    expect(await reader.call("pr_diff", { repo, number, path: "100.ts", limit: 1 })).toMatchObject({ headSha: HEAD, nextOffset: 1, total: 3 });
    // An outside merge of a newer writer revision clears the prepared commit. The linked PR retains its files.
    await asTeam(t, (tx) => tx`update own_changes set landing_sha = null, landing_base = null, tip = ${tip} where number = ${number}`);
    expect(await reader.call("pr_get", { repo, number })).toMatchObject({ headSha: tip, changedFiles: 1, additions: 3, deletions: 1 });
    expect(await reader.call("pr_files", { repo, number })).toMatchObject({ files: [{ path: "a.ts" }], total: 1 });
    expect(await reader.call("pr_diff", { repo, number, path: "a.ts" })).toMatchObject({ total: 3 });
    expect(gh.asked.filter((a) => a.path === path)).toHaveLength(1);
    expect(gh.asked.some((a) => a.path.includes(`/pulls/${number}`))).toBe(false);
  } finally {
    gh.extra = was;
  }
});

test("an entire host page of drafts still leads to the older outside PR", async () => {
  const t = await team(db, "drafts");
  const { projectRef } = await project(db, t, "m1", "shop");
  const repo = "acme/shop";
  await asTeam(t, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${repo}, 'm1', 'shop', 0)`;
    await tx`insert into own_changes (repo, number, branch, base, title, created_ms, host_pr)
      select ${repo}, ${ownNumber(0)}::bigint + n, n::text, 'main', 'Work', ${now}::bigint + n, n from generate_series(2, 51) n`;
  });
  const row = (number: number) => ({
    number, title: "Work", state: "OPEN", isDraft: true, headRefName: "work", headRefOid: HEAD, statusCheckRollup: [],
    createdAt: new Date(now + number).toISOString(), updatedAt: new Date(now + number).toISOString(),
  });
  const page = spyOn(PrReads.prototype, "page").mockImplementation(async (_repo, closed, after) => ({
    value: closed ? { pulls: [] } : after ? { pulls: [row(1)] } : { pulls: Array.from({ length: 50 }, (_, i) => row(51 - i)), next: "more" },
  }));
  try {
    const reader = await mcpClient([one.httpPort], "drafts", await key(db, t, "reader", { role: "read" }));
    const first = await reader.call<PrListOutput>("pr_list", { projectRef });
    expect(first.prs).toHaveLength(50);
    expect(first.nextCursor).toBeDefined();
    const last = await reader.call<PrListOutput>("pr_list", { projectRef, cursor: first.nextCursor });
    expect(last.prs.map((p) => p.number)).toEqual([1]);
    expect(last.nextCursor).toBeUndefined();
  } finally {
    page.mockRestore();
  }
});

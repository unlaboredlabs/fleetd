// What people see of a repo on GitCafe or Origin, through `/mcp` of two instances over each host's stand-in
// (./standin.ts): its pull request pages, the metrics read of it, and the list of repos to add with the add itself.
// GitHub is asked nothing of such a repo, and a host that isn't connected is named.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Change, PrDiffOutput, PrFilesOutput, PrGetOutput, PrListOutput, ProjectAddOutput, ProjectDiscoverOutput, ProjectInspect } from "fleetd/contracts";
import { gitcafe } from "fleetd/hosts/gitcafe";
import { origin } from "fleetd/hosts/origin";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { HostError } from "fleetd/hub/metrics/source";
import type { GhDetail, GhFile, GhPull } from "fleetd/hub/prs/shapes";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { commitUrl, prUrl, repoKeyOf } from "fleetd/shared/git_host";
import { CAP_GIT_HOSTS } from "fleetd/shared/node_link";
import type { RepoFacts, SessionCall, SessionOutput } from "fleetd/shared/sessions";
import { access, type HostAccess } from "../../src/hosts/index.ts";
import type { Instance } from "../../src/instance.ts";
import * as plugs from "../../src/plugs/machines.ts";
import { projectsArea } from "../../src/projects/area.ts";
import { leadCalls } from "../../src/projects/calls.ts";
import { NODE_KEEPS_THEM, type Seams } from "../../src/projects/seams.ts";
import { FOLD_KIND } from "../../src/status/metrics/reviews.ts";
import { STEP_KIND, sweeps } from "../../src/status/metrics/sweep.ts";
import { PassLimit, read } from "../../src/tasks/ci_wait.ts";
import { AREAS, database, instance, key, mcpClient, noExtraBot, project, stopCluster, team, type TestDb } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { HOST_IDS, StandIn } from "./standin.ts";

const START = Date.UTC(2031, 4, 6, 7, 8, 9);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let now = START;
const clock = { now: () => now };
const iso = (ms: number) => new Date(ms).toISOString();
const HEAD = "a".repeat(40);
const sha = (c: string) => c.repeat(40);

type Refused = { refused?: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
const made: StandIn[] = [];
/** The hosts each team has connected. */
const connected: Record<string, StandIn[]> = {};
/** Each machine's folders, all teams alike; what the machine was asked. */
const folders = new Map<string, RepoFacts>();
const sent: string[] = [];
/** The clones machines were asked for; each fails, unless `cloneMade`. */
const clones: Extract<SessionCall, { op: "repo_clone" }>[] = [];
let cloneMade: RepoFacts | undefined;
/** What gives each team its token for git, where it has one. */
const gitTokens: Record<string, HostAccess["gitToken"]> = {};
/** What GitHub was asked about. */
const github: string[] = [];
/** The landed log a machine's git gives. */
let log: unknown[] = [];

function answer(call: SessionCall): SessionOutput {
  if (call.op === "repo_scan") return { kind: "repos", cloneRoot: "/src", repos: [...folders].filter(([, f]) => f.isGit).map(([path, f]) => ({ path, ...(f.remote ? { remote: f.remote } : {}) })) } as SessionOutput;
  if (call.op === "repo_inspect") return { kind: "repo_facts", ...(folders.get(call.path) ?? { exists: false, isGit: false }) } as SessionOutput;
  if (call.op === "landed_log") return { kind: "landed_log", read: "x", commits: log } as SessionOutput;
  return { kind: "done" };
}

const seams: Seams = {
  machines: {
    list: async (tx) => (await tx<{ machine_id: string }[]>`select machine_id from machines order by machine_id`).map((r) => ({ machineId: r.machine_id })),
    link: async () => ({ linked: true, ready: true, capabilities: ["repos", "folder_make", "project_settings"] }),
    running: async () => new Map(),
    request: async (_service, _team, m, call) => {
      if (call.op === "repo_clone") {
        clones.push(call);
        if (cloneMade) return { result: { ok: { kind: "repo_facts", ...cloneMade } as SessionOutput } };
        throw new NodeCommandError(m, "offline", `${m} clones nothing here`);
      }
      sent.push(`${m} ${call.op}`);
      return { result: { ok: answer(call) } };
    },
  },
  github: {
    inspectRepo: async (_s, _t, repo) => {
      github.push(repo);
      return { kind: "no_access" };
    },
    repoList: async () => ({ owners: ["acme"], repos: [{ nameWithOwner: "acme/shop", url: "https://github.com/acme/shop", isPrivate: true }] }),
  },
  erasing: { erased: async () => {} },
  claude: { models: async () => undefined },
  vault: NODE_KEEPS_THEM,
};

beforeAll(async () => {
  db = await database();
  await noExtraBot(db);
  const areas = AREAS.map((area) => (area.name === "projects" ? projectsArea(seams) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  for (const { service } of [one, two]) {
    access(service).hosts = {
      open: async (_s, team, id) => connected[team]?.find((h) => h.id === id)?.client,
      gitToken: async (s, team, repo, m) => await gitTokens[team]?.(s, team, repo, m),
    };
    sweeps(service).hosts = {
      github: async (_s, _t, repo) => void github.push(repo),
      can: async () => true,
      read: async (_s, _t, m, call) => {
        sent.push(`${m} ${call.op}`);
        return answer(call);
      },
    };
  }
});
beforeEach(() => {
  now = START;
  folders.clear();
  sent.length = 0;
  clones.length = 0;
  cloneMade = undefined;
  github.length = 0;
  log = [];
});
afterAll(async () => {
  await stopCluster(db, one, two);
  for (const h of made) h.done();
});

let teams = 0;
/** A team of its own with the stand-in `h` connected, a person's key and a bot with that repo. */
async function kit(id: (typeof HOST_IDS)[number]) {
  const name = `pages-${++teams}`;
  const t = await team(db, name);
  const h = new StandIn(id, clock.now);
  made.push(h);
  connected[t] = [h];
  const bot = await project(db, t, "m1", "p1", "Ship the web");
  const person: Client = await mcpClient([one.httpPort, two.httpPort], name, await key(db, t, "desk", { role: "admin", human: true }));
  await db.admin`insert into machines (team_id, machine_id, data) values (${t}, 'm1', ${{ machineId: "m1", status: "online" }}::jsonb)`;
  const pr = {
    get: (number: number) => person.call<PrGetOutput & Refused>("pr_get", { repo: h.repo, number }),
    files: (number: number) => person.call<PrFilesOutput & Refused>("pr_files", { repo: h.repo, number }),
    diff: (number: number, path: string) => person.call<PrDiffOutput & Refused>("pr_diff", { repo: h.repo, number, path }),
  };
  const asTeam = (work: (tx: typeof db.admin) => Promise<unknown>) =>
    db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${t}, true)`;
      await work(tx as unknown as typeof db.admin);
    });
  await asTeam((tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', 'web', 'm1', 'p1', ${repoKeyOf(h.repo)})`);
  /** PR `n` as the train keeps it. */
  const enqueued = (n: number, more: Partial<Change> = {}) => {
    const change: Change = {
      changeId: `X${n}`, repo: h.repo, prNumber: n, prUrl: h.url(n), branch: `fleetd/T${n}-ship`, headSha: HEAD, projectRef: bot.projectRef, workstreamId: bot.workstreamId, state: "queued",
      reviews: [], createdAt: iso(now - 2 * DAY), updatedAt: iso(now - DAY), ...more,
    };
    return asTeam(async (tx) => {
      await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${h.repo}, 'm1', 'p1', 0) on conflict do nothing`;
      await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${h.repo}, ${n}, ${change.state}, 'm1', 'p1', ${n}, ${change}::jsonb)`;
    });
  };
  return { t, h, person, bot, pr, enqueued, name: h.name };
}
const each = (what: string, body: (k: Awaited<ReturnType<typeof kit>>) => Promise<void>) => {
  for (const id of HOST_IDS) test(`${id}: ${what}`, async () => body(await kit(id)), 30_000);
};

const pull = (n: number, more: Partial<GhPull> = {}): GhPull => ({
  number: n, title: `PR ${n}`, state: "OPEN", isDraft: false, author: { login: "dana" }, headRefName: `fleetd/T${n}-ship`, headRefOid: HEAD, createdAt: iso(START - 2 * DAY), updatedAt: iso(START - DAY),
  statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], ...more,
});
const detail = (n: number): GhDetail => ({ pull: pull(n), body: "Adds the shop.", baseRefName: "main", additions: 3, deletions: 1, changedFiles: 2, reviews: [] });

each("its pull request pages come from its own host, and a burst of them asks once", async ({ h, person, bot, pr, enqueued }) => {
  await enqueued(5);
  const files: GhFile[] = [
    { filename: "a.ts", status: "added", additions: 3, deletions: 0, patch: "@@ -0,0 +1 @@\n+a" },
    { filename: "big.ts", status: "modified", additions: 1, deletions: 1, patch: "x".repeat(600 * 1024) },
  ];
  h.more.page = async (_repo: string, closed: boolean) => ({ value: { pulls: closed ? [] : [pull(5), pull(6)] } });
  h.more.detail = async (_repo: string, n: number) => ({ value: detail(n) });
  h.more.files = async () => ({ value: files });
  const list = await person.call<PrListOutput & Refused>("pr_list", { projectRef: bot.projectRef });
  expect(list.refused).toBeUndefined();
  expect(JSON.stringify(list)).toContain('"title":"PR 6"');
  expect(JSON.stringify(list)).toContain(h.url(5));
  const got = await pr.get(5);
  expect(got).toMatchObject({ body: "Adds the shop.", baseBranch: "main", headSha: HEAD, checks: [{ name: "ci" }] });
  // Only GitHub has a page of its own for the files and the checks.
  expect(got.links).toEqual({ files: h.url(5), checks: h.url(5), pr: h.url(5) });
  expect((await pr.files(5)).files.map((f) => f.path)).toEqual(["a.ts", "big.ts"]);
  expect((await pr.diff(5, "a.ts")).lines).toContainEqual({ kind: "add", text: "a", new: 1 });
  // Asked again within its keep: at most once more, by the instance that hadn't it yet.
  const asks = () => h.asked.filter((x) => x === "detail").length;
  const before = asks();
  await Promise.all([1, 2, 3, 4, 5, 6].map(() => pr.get(5)));
  expect(asks() - before).toBeLessThanOrEqual(1);
  expect(github).toEqual([]);
});

each("what its host can't answer is said in its name, beside what fleetd keeps", async ({ t, h, person, bot, pr, enqueued, name }) => {
  await enqueued(5);
  h.more.page = async () => ({ error: "HTTP 503" });
  h.more.detail = async () => ({ error: "HTTP 503" });
  const got = await pr.get(5);
  expect(got.githubError).toBe(`${name} couldn't be read: HTTP 503`);
  expect(JSON.stringify(got)).toContain('"X5"');
  expect((await pr.files(5)).refused?.message).toBe(`${name} couldn't be read: HTTP 503`);
  // Disconnected: said so, and nothing kept from before is shown as the host's.
  h.more.detail = async (_repo: string, n: number) => ({ value: detail(n) });
  now += 2 * 60_000;
  expect((await pr.get(5)).body).toBe("Adds the shop.");
  expect((await pr.get(5)).body).toBe("Adds the shop.");
  connected[t] = [];
  now += 2 * 60_000;
  for (let i = 0; i < 2; i++) {
    const gone = await pr.get(5);
    expect(gone.githubError).toContain(`fleetd isn't connected to ${name}`);
    expect(gone.body).toBe("");
  }
  expect(JSON.stringify(await person.call("pr_list", { projectRef: bot.projectRef }))).toContain(`fleetd isn't connected to ${name}`);
  expect(github).toEqual([]);
});

each("a wait for its CI ends with the checks that ran on its head and its base", async ({ t, h, name }) => {
  h.open(31);
  // Checks this old have had their time for another one to start after them.
  const at = h.now() - 60 * 60_000;
  const now = () => read(one.service, t, { kind: "pr", repo: h.repo, number: 31 }, new PassLimit(name));
  h.checks = (head) => [h.check(head, "ci", "success", at)];
  expect(await now()).toMatchObject({ kind: "finished", failing: [], total: 1 });
  h.checks = (head) => [h.check(head, "ci", "failure", at)];
  expect(await now()).toMatchObject({ kind: "finished", failing: ["ci"] });
  h.checks = (head) => [h.check(head, "ci", undefined, at)];
  expect((await now()).kind).toBe("running");
});

/** Runs a sweep of the team's metrics out, on both instances. */
async function sweep(t: string): Promise<void> {
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${t}, ${STEP_KIND}, ${{ repos: 0, origins: 0, calls: 0 }}::jsonb, now())`;
  for (let i = 0; i < 100; i++) {
    await Promise.all([one.jobs(), two.jobs()]);
    if ((await db.admin`select 1 from jobs where team_id = ${t} and kind = ${STEP_KIND}`).length === 0) return;
  }
  throw new Error("the sweep's chain didn't end");
}
const merges = (t: string) => db.admin<{ unit_key: string; route: string; src: string; url: string | null }[]>`select unit_key, route, src, url from metric_merges where team_id = ${t} order by unit_key`;
const repoRow = async (t: string) => (await db.admin<{ repo: string; host: string; last_error: string | null; last_ok_ms: string | null }[]>`select repo, host, last_error, last_ok_ms from metric_repos where team_id = ${t}`)[0];

each("its metrics are git's until its host is connected, then the host's own from as far back as a new repo's", async ({ t, h, enqueued, name }) => {
  const remote = repoKeyOf(h.repo)!;
  folders.set("/work/p1", { exists: true, isGit: true, remote: `https://${h.repo}.git`, defaultBranch: "main" } as RepoFacts);
  await db.admin`update projects set data = data || '{"workspaceRoot":"/work/p1"}'::jsonb where team_id = ${t}`;
  connected[t] = [];
  log = [];
  await sweep(t);
  expect(await repoRow(t)).toMatchObject({ repo: remote, host: "git", last_error: null });
  expect(sent).toContain("m1 landed_log");
  expect(h.asked).toEqual([]);

  // Connected: a PR its train merged, fleetd's own a person merged, a person's, another app's, and a commit pushed
  // straight to main. No trailer names any of them. What fleetd opened there has its app, a bot, as its author.
  connected[t] = [h];
  await enqueued(21, { state: "merged", mergedSha: sha("c") });
  await enqueued(23, { state: "merged", mergedSha: sha("e"), byHand: true });
  const since: number[] = [];
  const merged = (n: number, oid: string, title: string) => ({
    number: n, title, url: h.url(n), base: "main", head: n % 2 === 1 ? `fleetd/T${n}-ship` : "feature", headIsDefault: false, author: n === 22 ? "human" : "bot", mergedBy: n === 21 ? "bot" : "human", ...(n === 21 ? {} : { mergedByLogin: "dana" }),
    createdMs: START - 12 * DAY, updatedMs: START - 10 * DAY, mergedMs: START - 10 * DAY, mergeSha: oid, additions: 4, deletions: 1, batchMembers: [],
  });
  h.more.repoInfo = async () => ({ defaultBranch: "main" });
  h.more.mergedSince = async (_ref: unknown, from: number) => {
    since.push(from);
    return { pulls: [merged(21, sha("c"), "Add the shop"), merged(22, sha("d"), "Fix the till"), merged(23, sha("e"), "Add the till"), merged(24, sha("f"), "Bump a library")] };
  };
  h.more.defaultCommits = async () => [sha("f"), sha("e"), sha("d"), sha("c"), sha("b")].map((s, i, all) => ({ sha: s, atMs: START - 10 * DAY - i, title: `c${i}`, ...(all[i + 1] ? { firstParent: all[i + 1] } : {}), bot: false }));
  h.more.prsOfCommit = async (_ref: unknown, s: string) => (s === sha("b") ? [] : [21 + "cdef".indexOf(s[0]!)]);
  h.more.acts = () => {
    throw new Error("acts is answered at once");
  };
  // `acts` is a plain method, as in the client: the stand-in's answers are all promises.
  const client = h.client;
  const acts = { actsSince: async () => [{ kind: "review", id: "7", prNumber: 22, atMs: START - 10 * DAY, login: "dana", bot: false, head: "feature", lines: 5 }] };
  (h as { client: unknown }).client = new Proxy(client, { get: (c, k: string) => (k === "acts" ? () => acts : Reflect.get(c, k)) });
  now += DAY;
  await sweep(t);
  expect(await repoRow(t)).toMatchObject({ repo: remote, host: h.id, last_error: null, last_ok_ms: String(now) });
  expect(since[0]).toBeLessThan(START - 30 * DAY);
  expect(await merges(t)).toEqual([
    { unit_key: `commit:${sha("b")}`, route: "direct", src: "host", url: commitUrl(h.repo, sha("b")) },
    { unit_key: "pr:21", route: "train", src: "host", url: prUrl(h.repo, 21) },
    { unit_key: "pr:22", route: "outside", src: "host", url: prUrl(h.repo, 22) },
    { unit_key: "pr:23", route: "fleetd_by_hand", src: "host", url: prUrl(h.repo, 23) },
    { unit_key: "pr:24", route: "skipped", src: "host", url: prUrl(h.repo, 24) },
  ]);
  expect(await db.admin`select kind, key_id from metric_touches where team_id = ${t} order by kind`).toEqual([
    { kind: "host.review", key_id: "dana" },
    { kind: "merge.by_hand", key_id: "dana" },
    { kind: "merge.by_hand", key_id: "dana" },
  ]);
  // Each merged PR's text and files, for its review's figures, are read there too.
  h.more.pull = async (_repo: string, n: number) => ({ number: n, title: `PR ${n} there`, body: "Why.", state: "closed" });
  h.more.pullFiles = async () => [{ path: "till.ts" }];
  // An instance takes a team's two oldest jobs at a time, and there are three to read.
  for (let i = 0; i < 2; i++) {
    await db.admin`update jobs set due_at = now() where team_id = ${t} and kind = ${FOLD_KIND}`;
    await Promise.all([one.jobs(), two.jobs()]);
  }
  const texts = await db.admin<{ pr_number: string; files: string }[]>`select pr_number, files from metric_pr_texts where team_id = ${t} order by pr_number`;
  expect(texts.map((x) => [Number(x.pr_number), JSON.parse(x.files)])).toEqual([21, 22, 23].map((n) => [n, ["till.ts"]]));
  // A read that fails keeps the rows and says why.
  h.more.repoInfo = async () => {
    throw new HostError(`${name} answered HTTP 503`);
  };
  now += DAY;
  await sweep(t);
  expect((await repoRow(t))?.last_error).toBe(`${name} answered HTTP 503`);
  expect(await merges(t)).toHaveLength(5);
  expect(github).toEqual([]);
});

const discover = (person: Client) => person.call<ProjectDiscoverOutput>("project_discover", {});
const add = (person: Client, input: Record<string, unknown>) => person.call<ProjectAddOutput & Refused>("project_add", { intro: false, machineId: "m1", ...input });

each("the repos to add list its host's beside GitHub's, each with its checkouts; one it can't list is named", async ({ t, h, person, name }) => {
  folders.set("/src/web", { exists: true, isGit: true, remote: `https://${h.repo}.git`, defaultBranch: "main" } as RepoFacts);
  h.listed = { owners: ["acme", "acme-labs"], repos: [{ nameWithOwner: h.repo, url: `https://${h.repo}`, isPrivate: true }] };
  const { github: list, machines } = await discover(person);
  expect(list.owners).toEqual(["acme", "acme-labs"]);
  expect(list.repos.map((r) => [r.repo, r.checkouts.map((c) => c.path)])).toEqual([["acme/shop", []], [h.repo, ["/src/web"]]]);
  expect(list.problem).toBeUndefined();
  expect(machines[0]?.repos[0]?.repo).toBe(h.repo);
  h.listed = { owners: [], repos: [], problem: "HTTP 503" };
  const unread = (await discover(person)).github;
  expect(unread.repos.map((r) => r.repo)).toEqual(["acme/shop"]);
  expect(unread.problem?.message).toBe(`Your repos on ${name} can't be listed: HTTP 503`);
  // Not connected: GitHub's list as it always was, and the checkout is a plain folder of git.
  connected[t] = [];
  const without = await discover(person);
  expect(without.github.repos.map((r) => r.repo)).toEqual(["acme/shop"]);
  expect(without.github.problem).toBeUndefined();
  expect(without.machines[0]?.repos[0]?.repo).toBeUndefined();
});

each("a repo there is added as its host shows it; one it doesn't show, or a host not connected, is refused before a clone", async ({ t, h, person, name }) => {
  await db.admin`insert into machines (team_id, machine_id, data) values (${t}, ${RUNNER_ID}, ${{ machineId: RUNNER_ID, status: "online" }}::jsonb)`;
  const url = `https://${h.repo}`;
  const hidden = (await add(person, { url })).refused;
  expect(hidden).toMatchObject({ code: "not_found", message: `${name} doesn't show ${h.repo} to fleetd, or there's no such repository` });
  h.inspected = native(h.repo);
  expect((await add(person, { url, dryRun: true })).refused).toBeUndefined();
  // fleetd's own computers clone from there too: nothing is refused before the clone.
  const box = await add(person, { url, machineId: RUNNER_ID, dryRun: true });
  expect(box.refused).toBeUndefined();
  expect(box.clone).toMatchObject({ machineId: RUNNER_ID, exists: false });
  // One they can't fetch is refused in the service's words before a computer starts; a machine's own git isn't asked about it.
  const message = `${name} didn't answer fleetd about ${h.repo} just now`;
  using _ = standIn(plugs, "computerCantFetch", async (_service, team, repo) => (team === t && repo === h.repo ? { code: "git", message, fix: "Add it again in a minute" } : undefined));
  expect((await add(person, { url, machineId: RUNNER_ID, dryRun: true })).refused?.message).toBe(message);
  expect((await add(person, { url, dryRun: true })).refused).toBeUndefined();
  connected[t] = [];
  expect((await add(person, { url })).refused?.message).toBe(`fleetd isn't connected to ${name}, so it can't reach ${h.repo}`);
  expect(sent.filter((x) => x.includes("clone"))).toEqual([]);
  // A checkout of it is still a bot's folder, told what the train can't do.
  folders.set("/src/web", { exists: true, isGit: true, remote: `https://${h.repo}.git`, defaultBranch: "main" } as RepoFacts);
  const local = await add(person, { path: "/src/web" });
  expect(local.refused).toBeUndefined();
  expect(local.inspect?.leadNeeds).toContain(`fleetd isn't connected to ${name}`);
  expect(github).toEqual([]);
});

/** What a host says of a repo that is its own. */
const native = (repo: string): ProjectInspect => ({
  repo,
  defaultBranch: "main",
  ci: { workflows: [], requiredChecks: [] },
  merge: { protected: false, requiredReviews: 0, rulesets: [], squashAllowed: true, strict: false },
  notes: [],
  leadNeeds: "ready",
});

/** Links m1 to the team with these `capabilities`, or has it offline without a `connection`. */
const linkM1 = (t: string, capabilities: string[], connection = true) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    await tx`delete from machine_links where machine_id = 'm1'`;
    const [c] = connection ? await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id` : [];
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values ('m1', ${c?.connection_id ?? null}, 1, 0, '{}', ${capabilities})`;
  });

/** How the clone `addId` ended, once it did. */
async function cloneEnd(t: string, addId: string) {
  for (let i = 0; i < 500; i++) {
    const [end] = await db.admin<{ data: { type: string } }[]>`select data from events where team_id = ${t} and data ->> 'type' in ('project.add_failed', 'project.added') and data #>> '{data,addId}' = ${addId}`;
    if (end) return { type: end.data.type, text: JSON.stringify(end.data) };
    await Bun.sleep(10);
  }
  throw new Error("the clone never ended");
}

/** What each host's own API answers of a repo that mirrors one on GitHub. */
const MIRROR: Record<string, unknown> = {
  "/api/repos/acme/web/": { id: "r1", owner: "acme", name: "web", defaultBranch: "main" },
  "/api/repos/acme/web/github/mode": { mirror: { direction: "pull", policy: "auto" } },
  "/v1/origin/repos/acme/web": { fullName: "acme/web", defaultBranch: "main", allowMergeCommit: true, allowSquashMerge: true, mirror: { sourceId: "R_1" } },
};

each("a GitHub repo's mirror there is refused, by its address and as a checkout, for a new bot and for one there is", async ({ t, h, person }) => {
  const { projectRef } = await project(db, t, "m1", "p2", "Another");
  // fleetd's own client for the host, over what the host answers.
  const call = async (_method: string, path: string) => ({ status: path in MIRROR ? 200 : 404, body: MIRROR[path] });
  const real = h.id === "gitcafe" ? gitcafe(call) : origin(Object.assign(call, { appId: "app" }) as never);
  h.more.inspectRepo = async (repo: string, local: RepoFacts | undefined) => await real.inspectRepo(repo, local);
  for (const at of [{ url: `https://${h.repo}` }, { path: "/src/web" }]) {
    if (at.path) folders.set(at.path, { exists: true, isGit: true, remote: `https://${h.repo}.git`, defaultBranch: "main" } as RepoFacts);
    for (const got of [await add(person, at), await add(person, { ...at, dryRun: true }), await person.call<Refused>("project_repo_add", { ...projectRef, ...at })]) {
      expect(got.refused?.message).toBe("This repo lives on GitHub. Add it from there.");
    }
  }
  expect(clones).toEqual([]);
});

each("a repo there isn't added while its host can't say it is its own, before a clone or after one", async ({ t, h, person, name }) => {
  const { projectRef } = await project(db, t, "m1", "p2", "Another");
  const url = `https://${h.repo}`;
  const facts = { exists: true, isGit: true, remote: `${url}.git`, defaultBranch: "main" } as RepoFacts;
  const bots = async () => (await db.admin<{ n: number }[]>`select count(*)::int as n from projects where team_id = ${t}`)[0]!.n;
  const before = await bots();
  folders.set("/src/web", facts);
  // The read that says whether it is a mirror fails: nothing tells it from one.
  h.inspected = new Error(`${name} returned HTTP 503`);
  for (const at of [{ url, dest: "/src/a" }, { path: "/src/web" }]) {
    for (const got of [await add(person, at), await person.call<Refused>("project_repo_add", { ...projectRef, ...at })]) {
      expect(got.refused?.message).toBe(`${name} didn't say enough about ${h.repo} to add it: ${name} returned HTTP 503`);
      expect(got.refused?.fix).toContain("Try again in a few minutes");
    }
  }
  expect(clones).toEqual([]);
  // It said so before the clone, and after it that the repo is a mirror, or nothing.
  cloneMade = facts;
  await linkM1(t, [CAP_GIT_HOSTS]);
  let looks: (ProjectInspect | Error)[] = [];
  h.more.inspectRepo = async () => {
    const look = looks.shift();
    if (look === undefined || look instanceof Error) throw look ?? new Error("asked once too often");
    return look;
  };
  for (const [then, fix] of [["This repo lives on GitHub. Add it from there.", "Give the repo's address on GitHub instead"], [`${name} returned HTTP 503`, "Add the checkout at /src/b on m1"]] as const) {
    looks = [native(h.repo), new Error(then)];
    const { addId } = await add(person, { url, dest: "/src/b" });
    const end = await cloneEnd(t, addId as string);
    expect(end.type).toBe("project.add_failed");
    expect(end.text).toContain(then);
    expect(end.text).toContain(fix);
  }
  expect(await bots()).toBe(before);
  looks = [native(h.repo), native(h.repo)];
  const { addId } = await add(person, { url, dest: "/src/c" });
  expect((await cloneEnd(t, addId as string)).type).toBe("project.added");
  expect(await bots()).toBe(before + 1);
});

each("a private repo there is cloned on a linked machine with the workspace's own token, sealed to it; a machine too old for one is told before", async ({ t, h, person, name }) => {
  h.inspected = native(h.repo);
  const url = `https://${h.repo}`;
  const link = (capabilities: string[], connection = true) => linkM1(t, capabilities, connection);
  const asks: string[] = [];
  const cloned = async (dest: string) => {
    const before = clones.length;
    const out = await add(person, { url, dest });
    expect(out.refused).toBeUndefined();
    const end = await cloneEnd(t, out.addId as string);
    expect(end.type).toBe("project.add_failed");
    return { call: clones[before], failed: end.text };
  };
  gitTokens[t] = async (_s, _t, repo, m) => `sealed-${asks.push(`${repo} for ${m}`)}`;
  await link([CAP_GIT_HOSTS]);
  expect((await cloned("/src/a")).call).toMatchObject({ url, dest: "/src/a", token: "sealed-1" });
  expect(asks).toEqual([`${h.repo} for m1`]);
  // Its node can't keep a token to one host: no token is made, and its owner is told what to do.
  await link([]);
  const old = await cloned("/src/b");
  expect(old.call).toBeUndefined();
  expect(old.failed).toContain(`fleetd on m1 is too old to work on ${name} repos`);
  await link([CAP_GIT_HOSTS], false);
  expect((await cloned("/src/c")).call).toBeUndefined();
  expect(asks).toHaveLength(1);
  // The host gives none: said, not cloned without it.
  await link([CAP_GIT_HOSTS]);
  gitTokens[t] = async () => Promise.reject(new Error("a secret detail"));
  const none = await cloned("/src/d");
  expect(none.call).toBeUndefined();
  expect(none.failed).toContain(`Couldn't prepare the ${name} token for ${h.repo} on m1`);
  expect(none.failed).not.toContain("a secret detail");
  // With nothing that gives tokens, git there uses what the machine has.
  delete gitTokens[t];
  const own = (await cloned("/src/e")).call;
  expect(own).toMatchObject({ url });
  expect(own).not.toHaveProperty("token");
});

each("creating a repo there is refused in plain words, with what to do instead; GitHub's is made as before", async ({ t, h, bot, name }) => {
  const made: string[] = [];
  const calls = leadCalls({ ...seams, github: { ...seams.github, create: async (_s, _t, input) => (made.push(input.name), Promise.reject(new Error("made on GitHub"))) } });
  const lead = { projectRef: bot.projectRef, by: "lead:m1/p1", agent: { kind: "lead" as const } };
  const create = (owner?: string) => calls.repo_create(one.service, t, lead, { op: "repo_create", name: "till", private: true, ...(owner ? { owner } : {}) } as never);
  const refused = { message: `fleetd can't create a repo on ${name} yet.`, fix: expect.stringContaining("add it with repo_add by its address") };
  // The workspace has only this host.
  await expect(create()).rejects.toMatchObject(refused);
  await db.admin`insert into github_installations (team_id, installation_id, account, account_type, all_repos, repos, repository_count, suspended, bound_by, bound_ms) values (${t}, ${7000 + teams}, 'acme', 'Organization', true, '[]', 1, false, 'K-desk', 0)`;
  await expect(create()).rejects.toThrow("made on GitHub");
  // It has GitHub too, and the person asked for the other.
  await expect(create(`${h.repo.split("/")[0]}/acme`)).rejects.toMatchObject(refused);
  expect(made).toEqual(["till"]);
  expect(h.asked).not.toContain("createRepo");
});

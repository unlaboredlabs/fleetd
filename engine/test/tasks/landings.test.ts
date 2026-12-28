// The landing scanner and the bind loop over the real machine link, against two instances: the machine's socket is on
// the first, and its git commands are answered by fleetd's own `runCmdCheck` on a real checkout, as a node
// answers them. A commit pushed outside fleetd ends its claim once, whichever instance scans; a scan whose instance
// dies part way runs again and ends nothing twice; a machine away is skipped and read again once it links; another
// team with a repo of the same name sees none of it.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Claim, ProjectAddOutput, WorkClaimOutput } from "fleetd/contracts";
import type { Frame } from "fleetd/fakes/node";
import type { MergedPull } from "fleetd/hub/work/landing_rules";
import { isoMs } from "fleetd/hub/store/time";
import { CAP_GIT_HOSTS, CAP_REPOS, type CmdCheck } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { RepoFacts, SessionCall } from "fleetd/shared/sessions";
import { runCmdCheck } from "../../../fleetd/src/node/cmd/index.ts";
import { inspect as inspectFolder } from "../../../fleetd/src/node/repos/index.ts";
import type { Deps } from "../../src/github/app.ts";
import { appBase, NO_COMMIT, type Push } from "../../src/github/base_reads.ts";
import type { Instance } from "../../src/instance.ts";
import { access, type HostClient } from "../../src/hosts/index.ts";
import { repos, scopeOf } from "../../src/projects/store.ts";
import { check } from "../../src/tasks/work/follow.ts";
import { queueBind, scanJob } from "../../src/tasks/work/landings.ts";
import { LINKED, type WorkNode } from "../../src/tasks/work/seams.ts";
import { lockScope, queueScan } from "../../src/tasks/work/store.ts";
import { bound as installed, standIn } from "../github/standin.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { instance, key, mcpClient, project, type TestDb, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { testEnv } from "../env.ts";
import { type Answer, type Machine, online } from "./machine.ts";

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: TestTeam;
let b: TestTeam;
let agent: Client;
let ada: Client;
let bea: Client;
let machine: Machine;
let dir: string;
/** The bare repo every checkout's origin is, the project's checkout, and a person's own clone that pushes. */
let origin: string;
let checkout: string;
let mine: string;
let scope: { repoKey: string; base: string };

const git = (cwd: string, ...args: string[]): string => gitAt(undefined, cwd, ...args);

/** git run at a time, for the commit it dates. */
function gitAt(ms: number | undefined, cwd: string, ...args: string[]): string {
  const date = ms === undefined ? {} : { GIT_COMMITTER_DATE: `@${Math.floor(ms / 1000)} +0000` };
  const run = Bun.spawnSync(["git", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: { ...testEnv(), GIT_CONFIG_GLOBAL: "/dev/null", ...date },
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

/** Each push to origin's main by the tests, newest first, as GitHub's history of a branch has it. */
const pushes: Push[] = [];
/** Pushes the person's own main, over what is there with `force`. */
function pushMain(...force: ["--force"] | []): void {
  const before = git(origin, "rev-parse", "main");
  git(mine, "push", "--quiet", ...force, "origin", "main");
  pushes.unshift({ before, after: git(mine, "rev-parse", "HEAD"), timestamp: isoMs(clock.at), activity_type: force.length ? "force_push" : "push" });
}

/** A commit pushed to origin's main from the person's own clone, outside fleetd: its sha. `ms`: when it was made. */
async function push(subject: string, file: string, ms?: number): Promise<string> {
  git(mine, "pull", "--quiet", "--ff-only");
  await Bun.write(join(mine, file), subject);
  git(mine, "add", file);
  gitAt(ms, mine, "commit", "--quiet", "-m", subject);
  pushMain();
  return git(mine, "rev-parse", "HEAD");
}

/** Commits whose `git show` answer waits on the test, by sha: each holds the first `show` of it. */
const held = new Map<string, Promise<void>>();

/** Checkouts of a private repo on a machine with no login for its host: git there reaches it only with the token it is given. */
const privately = new Set<string>();

/** Each git command the machine was asked, with the token it came with. */
const asks: { cwd: string; git: string; token?: string }[] = [];

/** What the node read of each folder (`inspected`), by path. */
const facts = new Map<string, RepoFacts>();

/** The folder read by the node's own code, on a machine with no login for its private repo: git there can't ask the host. */
async function inspected(root: string): Promise<RepoFacts> {
  git(root, "config", "--unset", `url.${origin}.insteadOf`);
  git(root, "config", "protocol.https.allow", "never");
  const read = await inspectFolder(root);
  pointAt(root, read.remote!.replace(/^https:\/\/|\.git$/g, ""));
  facts.set(root, read);
  return read;
}

/** Answers what an add asks the node: a checkout's facts as the node read them, a clone as git makes it. */
function answerAdd(call: SessionCall): Answer {
  if (call.op === "repo_inspect") return { kind: "repo_facts", ...(facts.get(call.path) ?? { exists: false, isGit: false }) } as Answer;
  if (call.op === "repo_clone") {
    git(dir, "clone", "--quiet", origin, call.dest);
    pointAt(call.dest, call.url.replace(/^https:\/\/|\.git$/g, ""));
    return { kind: "repo_facts", exists: true, isGit: true, remote: call.url, defaultBranch: "main" };
  }
  if (call.op === "repo_scan") return { kind: "repos", cloneRoot: dir, repos: [] };
  return call.op === "project_upsert" ? { kind: "done" } : undefined;
}

/** Answers the machine's git commands as fleetd's own node does, confined to the test's directory. */
function answerGit(m: Machine): void {
  m.node.ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    const frame = JSON.parse(e.data) as Frame;
    if (frame.t !== "cmd_check") return;
    const asked = frame as unknown as CmdCheck;
    asks.push({ cwd: asked.cwd, git: asked.argv[1]!, ...(asked.token === undefined ? {} : { token: asked.token }) });
    const sha = asked.argv[1] === "show" ? asked.argv.find((arg) => held.has(arg)) : undefined;
    const hold = sha === undefined ? undefined : held.get(sha);
    if (sha !== undefined) held.delete(sha);
    const refused = privately.has(asked.cwd) && asked.token === undefined && ["ls-remote", "fetch"].includes(asked.argv[1]!);
    const run = refused ? { ...asked, argv: ["git", "ls-remote", join(dir, "not-there")] } : asked;
    void (hold ?? Promise.resolve()).then(async () => m.node.send({ t: "cmd_result", ...(await runCmdCheck(run, [dir])) }));
  });
}

const claims = (t: TestTeam) => db.admin<{ state: string; data: Claim }[]>`select state, data from work_claims where team_id = ${t.id} order by n`;
const stateOf = async (t: TestTeam, claimId: string) => (await claims(t)).find((c) => c.data.claimId === claimId)?.state;
/** How many times the claim was announced as ended. */
const ended = async (t: TestTeam, claimId: string) =>
  (await db.admin`select 1 from events where team_id = ${t.id} and type = 'work.ended' and data -> 'data' ->> 'claimId' = ${claimId}`).length;
const landings = (t: TestTeam) =>
  db.admin<{ sha: string; route: string; data: { claimIds: string[]; headBranch: string | null } }[]>`select sha, route, data from landings where team_id = ${t.id} order by at_ms, sha`;

/** The machine's instance lives on, however long the file has run: a test's instances don't say so themselves. */
const alive = () => db.admin`update instances set seen_at = now()`;

/**
 * Runs both instances' due jobs, round after round, until none of the tasks area's is due; a bind or scan queued for
 * later (a machine's link settling) is due now.
 */
async function settle(): Promise<void> {
  await alive();
  for (let i = 0; i < 30; i++) {
    await db.admin`update jobs set due_at = now() where kind in ('tasks.bind', 'tasks.scan') and due_at > now() and leased_until is null`;
    const ran = (await Promise.all([one.jobs(), two.jobs()])).reduce((sum, n) => sum + n, 0);
    const [due] = await db.admin`select 1 from jobs where due_at <= now() and (leased_until is null or leased_until < now()) and kind like 'tasks.%' limit 1`;
    if (ran === 0 && !due) return;
  }
  throw new Error("the jobs never settled");
}

/** The scope's scan queued now, as a pass queues it. */
const scanNow = () => one.service.db.transaction(a.id, (tx) => queueScan(tx, scope));

const claim = async (client: Client, title: string, branch: string) => (await client.call<WorkClaimOutput>("work_claim", { repo: origin, title, branch })).claim as Claim;

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  dir = mkdtempSync(join(tmpdir(), "landings-"));
  origin = join(dir, "origin.git");
  checkout = join(dir, "shop");
  mine = join(dir, "mine");
  git(dir, "init", "--quiet", "--bare", origin);
  git(dir, "clone", "--quiet", origin, mine);
  await Bun.write(join(mine, "README.md"), "shop");
  git(mine, "add", "README.md");
  git(mine, "commit", "--quiet", "-m", "first");
  git(mine, "push", "--quiet", "origin", "main");
  git(dir, "clone", "--quiet", origin, checkout);

  ({ db, one, two } = await startPair({ clock }));
  // Every line that wakes a lead, kept: a wake takes its lines out of `lead_triggers`.
  await db.admin.unsafe(`create table heard (n bigint, project_id text, text text);
    create function hear() returns trigger language plpgsql security definer set search_path = public as $$ begin insert into heard values (new.n, new.project_id, new.trigger ->> 'text'); return null; end $$;
    create trigger hear after insert on lead_triggers for each row when (not new.quiet) execute function hear()`);
  const ports = [one.httpPort, two.httpPort];
  a = await fresh(db, "acme", ports, one);
  b = await fresh(db, "bravo", ports, one);
  await project(db, a.id, "devbox", "shop");
  await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${checkout}::text)) where team_id = ${a.id}`;
  agent = await mcpClient([two.httpPort, one.httpPort], "acme", await key(db, a.id, "agent", { role: "operate" }));
  ada = await mcpClient(ports, "acme", await key(db, a.id, "ada", { role: "admin", human: true }));
  bea = await mcpClient(ports, "bravo", await key(db, b.id, "bea", { role: "admin", human: true }));

  // The machine links to the first instance: the follower starts the team's pass, which binds the project from its
  // checkout and starts the watch of its base.
  // Its commands are answered by git itself (`answerGit`), not by the stand-in's own answer.
  machine = await online(a, 0, answerAdd, { capabilities: [CAP_GIT_HOSTS, CAP_REPOS], run: () => undefined });
  answerGit(machine);
  await check(two.service, a.id);
  await db.admin`update jobs set due_at = now() where team_id = ${a.id} and kind = 'tasks.landings'`;
  await settle();
  const [bound] = await db.admin<{ repo_key: string; base: string }[]>`select repo_key, base from work_projects where team_id = ${a.id}`;
  scope = { repoKey: bound?.repo_key ?? "", base: bound?.base ?? "" };
  expect(scope).toEqual({ repoKey: origin.toLowerCase().replace(/\.git$/, ""), base: "main" });
  expect(await db.admin`select last_sha from landing_watch where team_id = ${a.id}`).toEqual([{ last_sha: git(mine, "rev-parse", "HEAD") }]);

  // The other team has a project on a repo of the same name and base, and no machine linked.
  await project(db, b.id, "devbox", "shop");
  await db.admin`insert into work_projects (team_id, machine_id, project_id, repo_key, base, updated_ms) values (${b.id}, 'devbox', 'shop', ${scope.repoKey}, 'main', 0)`;
});
afterAll(async () => {
  machine?.node.close();
  await Promise.all([one?.stop(), two?.stop()]);
  await Promise.all([a?.stop(), b?.stop()]);
  await db?.drop();
  rmSync(dir, { recursive: true, force: true });
});

test("a commit pushed outside fleetd ends its claim once, whichever instance scans, and another team's is untouched", async () => {
  const ours = await claim(agent, "Dark mode", "feat/dark");
  const theirs = await claim(bea, "Dark mode", "feat/dark");
  const sha = await push("Merge branch 'feat/dark'", "dark.css", clock.at);
  await scanNow();
  await settle();
  expect(await stateOf(a, ours.claimId)).toBe("landed");
  expect((await claims(a)).find((c) => c.data.claimId === ours.claimId)?.data.end).toMatchObject({ reason: `${sha.slice(0, 7)} landed on main: branch feat/dark`, landing: sha });
  expect(await landings(a)).toEqual([{ sha, route: "direct_push", data: expect.objectContaining({ claimIds: [ours.claimId], headBranch: "feat/dark" }) }]);
  // Scanned again through both instances: nothing more lands or ends.
  await scanNow();
  await settle();
  expect(await ended(a, ours.claimId)).toBe(1);
  expect(await landings(a)).toHaveLength(1);
  // The other team's repo of the same name: its claim stays, and nothing of it was recorded or watched.
  expect(await stateOf(b, theirs.claimId)).toBe("active");
  expect(await landings(b)).toEqual([]);
  expect(await db.admin`select 1 from landing_watch where team_id = ${b.id}`).toEqual([]);
});

const race = "error: refs/remotes/origin/main: incorrect old value provided";
for (const { name, failures, waits, notice } of [
  { name: "another fetch moved origin/main", failures: [race], waits: [1000], notice: undefined },
  { name: "the lock persists", failures: [race, race, race], waits: [1000, 4000], notice: "kept finding a lock" },
  { name: "origin is unreachable", failures: ["fatal: Could not resolve host: example.com"], waits: [], notice: "network there is down" },
  { name: "credentials were refused", failures: ["Permission denied (publickey)."], waits: [], notice: "credential helper" },
]) {
  test(`landing fetch when ${name}`, async () => {
    clock.at += 3_600_000; // Each case starts outside the previous outage's notice window.
    const sha = await push(name, "fetch.txt");
    const slept: number[] = [];
    let fetches = 0;
    const job = scanJob({
      ...LINKED,
      async sleep(ms) {
        slept.push(ms);
      },
      async git(service, team, machine, cwd, args, repo) {
        if (args[0] === "fetch") {
          const out = failures[fetches++];
          // The other fetch won the race. The retry will find origin/main current.
          if (out === race && !notice) git(checkout, "fetch", "--quiet", "origin");
          if (out) return { code: 1, out };
        }
        return LINKED.git(service, team, machine, cwd, args, repo);
      },
    });
    const scan = () => job.outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: scope, attempts: 1 });
    const failing = async () => (await db.admin<{ scan_failing: boolean }[]>`select scan_failing from work_projects where team_id = ${a.id} and project_id = 'shop'`)[0]!.scan_failing;
    await scan();
    const lines = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers
      where team_id = ${a.id} and project_id = 'shop' and at_ms = ${clock.at} and trigger ->> 'text' like '%see what lands%'`;
    if (notice) {
      expect(lines).toHaveLength(1);
      expect(lines[0]!.text).toContain(notice);
      if (notice !== "credential helper") expect(lines[0]!.text).not.toContain("credential helper");
      expect(await failing()).toBe(true);
      expect(fetches).toBe(failures.length);
      await scan();
    } else {
      expect(lines).toEqual([]);
    }
    expect(slept).toEqual(waits);
    expect(fetches).toBe(failures.length + 1);
    expect(await failing()).toBe(false);
    expect((await landings(a)).some((row) => row.sha === sha)).toBe(true);
  });
}

test("a private GitCafe or Origin repo added to a checkout with no origin/HEAD is bound by the team's token, and its pushes land", async () => {
  for (const { service } of [one, two]) access(service).hosts = { open: async () => undefined, gitToken: async (_service, _team, repo) => `sealed for ${repo}` };
  for (const [host, name] of [["git.cafe", "cafe-new"], ["origin.cursor.com", "cursor-new"]] as const) {
    const repo = `${host}/acme/${name}`;
    const root = join(dir, name);
    git(dir, "init", "--quiet", root);
    git(root, "remote", "add", "origin", `https://${repo}.git`);
    git(root, "config", `url.${origin}.insteadOf`, `https://${repo}.git`);
    privately.add(root);
    await project(db, a.id, "devbox", name);
    await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${name}`;
    asks.length = 0;
    await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
    await settle();
    expect(asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote")[0]).toEqual({ cwd: root, git: "ls-remote", token: `sealed for ${repo}` });
    expect(await one.service.db.transaction(a.id, (tx) => scopeOf(tx, { machineId: "devbox", projectId: name }))).toEqual({ repoKey: repo, base: "main" });

    const sha = await push(`Start ${name}`, `${name}.txt`);
    await one.service.db.transaction(a.id, (tx) => queueScan(tx, { repoKey: repo, base: "main" }));
    await settle();
    expect(await db.admin`select sha from landings where team_id = ${a.id} and repo_key = ${repo}`).toEqual([{ sha }]);
  }
});

test("the base of a GitCafe or Origin repo is read with the team's token for it, one that only reads; GitHub's as before", async () => {
  const minted: unknown[] = [];
  let down = false;
  for (const { service } of [one, two])
    access(service).hosts = {
      open: async () => undefined,
      gitToken: async (_service, team, repo, machineId, reach) => {
        if (down) throw new Error("the host doesn't answer");
        minted.push({ team, repo, machineId, reach });
        return `sealed for ${repo}`;
      },
    };
  for (const [host, name] of [["git.cafe", "cafe"], ["origin.cursor.com", "cursor"], ["github.com", "hub"]] as const) {
    const repo = `${host}/acme/${name}`;
    const token = host === "github.com" ? {} : { token: `sealed for ${repo}` };
    asks.length = 0;
    // A checkout whose origin is the repo's address there; its git goes to the bare repo instead.
    const root = join(dir, name);
    git(dir, "clone", "--quiet", origin, root);
    git(root, "config", "remote.origin.url", `https://${repo}.git`);
    git(root, "config", `url.${origin}.insteadOf`, `https://${repo}.git`);
    await project(db, a.id, "devbox", name);
    await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${name}`;
    await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
    await settle();
    const at = { repoKey: repo, base: "main" };
    const scan = async () => {
      asks.length = 0;
      await one.service.db.transaction(a.id, (tx) => queueScan(tx, at));
      await settle();
      return asks.filter((ask) => ask.cwd === root);
    };
    const landed = async () => (await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repo} order by sha`).map((l) => l.sha);

    const sha = await push(`Tidy ${name}`, `${name}.txt`);
    const ran = await scan();
    // What talks to the host carries the token, and nothing else does.
    expect(ran.filter((ask) => ["ls-remote", "fetch"].includes(ask.git))).toEqual([{ cwd: root, git: "ls-remote", ...token }, { cwd: root, git: "fetch", ...token }]);
    expect(ran.filter((ask) => ask.token !== undefined && !["ls-remote", "fetch"].includes(ask.git))).toEqual([]);
    expect(await landed()).toEqual([sha]);

    // While no token can be had nothing is guessed, and nobody is told their git is broken; the next scan catches up.
    if (host === "github.com") continue;
    down = true;
    const next = await push(`Tidy ${name} again`, `${name}.txt`);
    expect(await scan()).toEqual([]);
    expect(await landed()).toEqual([sha]);
    expect(await db.admin`select 1 from landing_watch where team_id = ${a.id} and repo_key = ${repo} and last_sha = ${sha}`).toHaveLength(1);
    down = false;
    await scan();
    expect(await landed()).toEqual([sha, next].sort());
  }
  expect([...new Set(minted.map((m) => JSON.stringify(m)))]).toEqual(["git.cafe/acme/cafe", "origin.cursor.com/acme/cursor"].map((repo) => JSON.stringify({ team: a.id, repo, machineId: "devbox", reach: { read: true, background: true } })));
});

const DAY = 24 * 60 * 60_000;

/**
 * GitCafe and Origin connected, with no token left for the background's reads until `rest`, and their API answering
 * what the bare repo has unless `down`, or nothing while not `connected`: what `project_add`, the binds and the scans
 * meet. `asked`: each ask for a default branch; `reaches`: whose share of the host's tokens those took.
 */
function connected(): { rest: boolean; down: boolean; connected: boolean; asked: string[]; reaches: Set<string> } {
  const at = { rest: false, down: false, connected: true, asked: [] as string[], reaches: new Set<string>() };
  const inspected = { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [], strict: false, requiredReviews: 0, squashAllowed: true }, notes: [], leadNeeds: "" };
  const client = {
    inspectRepo: async (repo: string) => ({ repo, defaultBranch: defaultNow(), ...inspected }),
    defaultBranch: async (repo: string) => {
      at.asked.push(repo);
      if (at.down) throw new Error("the host doesn't answer");
      return defaultNow();
    },
    branchTip: async (_repo: string, branch: string) => {
      if (at.down) throw new Error("the host doesn't answer");
      return git(origin, "rev-parse", `refs/heads/${branch}`);
    },
  } as unknown as HostClient;
  for (const { service } of [one, two])
    access(service).hosts = {
      open: async (_service, _team, _host, repo, background) => {
        if (!at.connected) return undefined;
        const { defaultBranch } = client;
        return repo === undefined ? client : ({ ...client, defaultBranch: (r: string) => (at.reaches.add(background ? "background" : "foreground"), defaultBranch(r)) } as HostClient);
      },
      gitToken: async (_service, _team, _repo, _machine, reach) => {
        if (reach?.background && !at.rest) throw new Error("background reads wait for their share");
        return "sealed";
      },
    };
  return at;
}

/** The default branch of the repo at its host. */
const defaultNow = () => git(origin, "symbolic-ref", "--short", "HEAD");

/** A checkout of the repo there named `name`, whose git goes to the bare repo. */
function checkoutOf(name: string, host = "git.cafe"): { repo: string; root: string } {
  const repo = `${host}/acme/${name}`;
  const root = join(dir, name);
  git(dir, "clone", "--quiet", origin, root);
  pointAt(root, repo);
  return { repo, root };
}
function pointAt(root: string, repo: string): void {
  git(root, "config", "remote.origin.url", `https://${repo}.git`);
  git(root, "config", `url.${origin}.insteadOf`, `https://${repo}.git`);
}

/** The commits told of the repo once it was scanned, in the order they landed. */
async function told(repo: string): Promise<string[]> {
  await one.service.db.transaction(a.id, (tx) => queueScan(tx, { repoKey: repo, base: "main" }));
  await settle();
  const shas = new Set((await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repo}`).map((l) => l.sha));
  return git(origin, "rev-list", "--reverse", "main").split("\n").filter((sha) => shas.has(sha));
}

type Added = ProjectAddOutput & { refused?: unknown };
/** `project_add` by a person, and what it said the repo's lead needs. */
async function add(input: { path?: string; url?: string; dest?: string }): Promise<{ added: Added; says: string }> {
  await alive();
  if (input.path !== undefined) await inspected(input.path);
  const added = await ada.call<Added>("project_add", { machineId: "devbox", intro: false, ...input });
  expect(added.refused).toBeUndefined();
  return { added, says: added.inspect?.leadNeeds ?? "" };
}

test("a GitCafe repo added from a checkout a month old: a commit pushed before the add is never told, an older one pushed after it is", async () => {
  const host = connected();
  const { repo, root } = checkoutOf("old");
  // Made and pushed since that checkout's last fetch, right before the add.
  await push("Five minutes before", "old-before.txt", clock.now() - 5 * 60_000);
  expect((await add({ path: root })).says).not.toContain("couldn't be read");
  // Made yesterday, pushed now; an agent's fetch moves the checkout past it before the first scan.
  const after = await push("Made yesterday", "old-after.txt", clock.now() - DAY);
  git(root, "fetch", "--quiet", "origin");
  expect(await told(repo)).toEqual([]);
  host.rest = true;
  expect(await told(repo)).toEqual([after]);
  const next = await push("Made last week", "old-next.txt", clock.now() - 7 * DAY);
  expect(await told(repo)).toEqual([after, next]);
});

test("a GitCafe repo added from a checkout with a main of its own and no origin/main: what is pushed before its first scan is told", async () => {
  const host = connected();
  const { repo, root } = checkoutOf("bare-main");
  git(root, "remote", "set-head", "origin", "--delete");
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  await add({ path: root });
  const after = [await push("One", "bare-main.txt"), await push("Two", "bare-main.txt")];
  expect(await told(repo)).toEqual([]);
  host.rest = true;
  expect(await told(repo)).toEqual(after);
});

test("a GitCafe repo cloned by the add, and one added to a bot: a push its checkout fetched before its first scan is told", async () => {
  const host = connected();
  const { added } = await add({ url: "https://git.cafe/acme/cloned", dest: join(dir, "cloned") });
  const ended = async () => (await db.admin<{ data: { type: string } }[]>`select data from events where team_id = ${a.id} and data #>> '{data,addId}' = ${added.addId!} and data ->> 'type' in ('project.added', 'project.add_failed')`)[0]?.data.type;
  await until(async () => (await ended()) !== undefined, "the clone's end");
  expect(await ended()).toBe("project.added");
  const { repo, root } = checkoutOf("second");
  await inspected(root);
  expect((await ada.call<{ refused?: unknown }>("project_repo_add", { machineId: "devbox", projectId: "shop", path: root })).refused).toBeUndefined();
  const after = await push("Right after", "cloned.txt");
  for (const at of [join(dir, "cloned"), root]) git(at, "fetch", "--quiet", "origin");
  host.rest = true;
  expect(await told("git.cafe/acme/cloned")).toEqual([after]);
  expect(await told(repo)).toEqual([after]);
});

test("a bot's checkout that gets its GitCafe origin later starts where the base was when that was seen", async () => {
  const host = connected();
  const root = join(dir, "later");
  git(dir, "clone", "--quiet", origin, root);
  git(root, "remote", "remove", "origin");
  await project(db, a.id, "devbox", "later");
  await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = 'later'`;
  git(root, "remote", "add", "origin", "https://git.cafe/acme/later.git");
  pointAt(root, "git.cafe/acme/later");
  git(root, "fetch", "--quiet", "origin");
  git(root, "remote", "set-head", "origin", "main");
  await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
  await settle();
  const after = await push("After the origin", "later.txt");
  host.rest = true;
  expect(await told("git.cafe/acme/later")).toEqual([after]);
});

test("a GitCafe that doesn't say where the base is as its repo is added: the add says so, and the first scan's answer is the start", async () => {
  const host = connected();
  host.down = true;
  const { repo, root } = checkoutOf("unread");
  expect((await add({ path: root })).says).toStartWith("GitCafe couldn't be read just now: what lands is told from fleetd's first read of it on. ");
  const missed = await push("Before the first read", "unread.txt");
  host.rest = true;
  expect(await told(repo)).toEqual([]);
  const next = await push("After the first read", "unread.txt");
  expect(await told(repo)).toEqual([next]);
  expect(missed).not.toBe(next);
});

test("adding a GitHub repo asks nothing more: its first scan is its start, as before", async () => {
  connected();
  const { root } = checkoutOf("onhub");
  pointAt(root, "github.com/acme/onhub");
  asks.length = 0;
  await add({ path: root });
  expect(asks.filter((ask) => ask.cwd === root)).toEqual([]);
  expect(await db.admin`select 1 from landing_watch where team_id = ${a.id} and repo_key = 'github.com/acme/onhub'`).toEqual([]);
});

/** The repo of a bot on its own: a checkout under the machine's root whose origin is the test's, bound to its scope as a pass binds it. */
async function bot(name: string, repo = name): Promise<{ root: string; scope: { repoKey: string; base: string } }> {
  const root = join(dir, name);
  git(dir, "clone", "--quiet", origin, root);
  pointAt(root, `github.com/acme/${repo}`);
  const own = { repoKey: `github.com/acme/${repo}`, base: "main" };
  await project(db, a.id, "devbox", name);
  await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${name}`;
  await pass();
  expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: git(mine, "rev-parse", "HEAD") }]);
  return { root, scope: own };
}
/** The team's pass, run now with all it queues. */
async function pass(): Promise<void> {
  await db.admin`update jobs set due_at = now() where team_id = ${a.id} and kind = 'tasks.landings'`;
  await settle();
}
/** What the bot's lead was told of its base, oldest first, delivered since or not. */
const heard = async (name: string) =>
  (await db.admin<{ text: string }[]>`select text from heard where project_id = ${name} order by n`).map((row) => row.text);
/** The commits recorded on the repo's base so far, in the order they landed. */
async function recorded(repoKey: string): Promise<string[]> {
  const shas = new Set((await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repoKey}`).map((l) => l.sha));
  return git(origin, "rev-list", "--reverse", "main").split("\n").filter((sha) => shas.has(sha));
}
/** What the scanner wrote in the log while `work` ran. */
async function logged(work: () => Promise<void>): Promise<string[]> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await work();
    return warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("landings:"));
  } finally {
    warn.mockRestore();
  }
}
const archive = (name: string, archived: boolean, machineId = "devbox") =>
  db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a.id}, ${machineId}, ${name}, ${archived ? clock.at : null})
    on conflict (team_id, machine_id, project_id) do update set archived_ms = excluded.archived_ms`;

test("an archived bot's base isn't read; taken out of the archive, it goes on from the last commit it knew", async () => {
  const { root, scope: own } = await bot("put-away");
  await archive("put-away", true);
  asks.length = 0;
  const first = await push("Pushed while archived", "put-away.txt");
  await pass();
  expect(asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote")).toEqual([]);
  expect(await recorded(own.repoKey)).toEqual([]);

  await archive("put-away", false);
  const second = await push("Pushed after", "put-away.txt");
  await pass();
  await pass();
  expect(await recorded(own.repoKey)).toEqual([first, second]);
  expect(await heard("put-away")).toEqual([expect.stringContaining(first.slice(0, 7)), expect.stringContaining(second.slice(0, 7))]);
  await onlyShop();
});

test("a bot whose folder is gone: the log and its lead's one line say so, it is tried once an hour, and what landed meanwhile is told once it is back", async () => {
  const { root, scope: own } = await bot("deleted");
  renameSync(root, `${root}.away`);
  const lines = await logged(pass);
  expect(lines).toEqual([`landings: the base was not read project=deleted: gone`]);
  expect(await heard("deleted")).toEqual([`fleetd can't see what lands on main of github.com/acme/deleted: its folder ${root} doesn't exist on devbox any more. Merges and pushes made outside fleetd stay unseen until it is back there.`]);
  // The passes of the hour ask nothing of it, and those of the two days after say nothing more to its lead.
  asks.length = 0;
  for (let i = 0; i < 3; i++) {
    clock.at += 60_000;
    await pass();
  }
  const read = () => asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote").length;
  expect(read()).toBe(0);
  for (let i = 1; i <= 48; i += 1) {
    clock.at += 3_600_000;
    await one.service.db.transaction(a.id, (tx) => queueScan(tx, own));
    await settle();
    expect(read()).toBe(i);
  }
  expect(await heard("deleted")).toHaveLength(1);

  const shas = [await push("Away one", "away.txt"), await push("Away two", "away.txt")];
  renameSync(`${root}.away`, root);
  clock.at += 3_600_000;
  await pass();
  await pass();
  expect(await recorded(own.repoKey)).toEqual(shas);
  expect((await heard("deleted")).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
  await onlyShop();
});

test("an outage that begins soon after another failure is told once an hour has passed since the last line, and once however long it lasts", async () => {
  const { root, scope: own } = await bot("flaky");
  let out: string | undefined;
  const job = scanJob({
    ...LINKED,
    async sleep() {},
    git: async (service, team, machine, cwd, args, repo) => (out !== undefined && cwd === root && args[0] === "ls-remote" ? { code: 128, out } : await LINKED.git(service, team, machine, cwd, args, repo)),
  });
  const scan = async (minutes = 1) => {
    clock.at += minutes * 60_000;
    await job.outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
  };
  // A race that passes by itself: told, and over at the next read.
  out = "cannot lock ref 'refs/remotes/origin/main'";
  await scan();
  expect(await heard("flaky")).toHaveLength(1);
  out = undefined;
  await scan();
  // An outage ten minutes later, a try a minute: nothing for the rest of the hour, then one line, then none.
  out = "fatal: unable to access 'https://github.com/acme/flaky.git/': something https://ada:hunter22@github.com/acme new";
  const lines = await logged(async () => {
    await scan(10);
    for (let i = 0; i < 40; i++) await scan();
    expect(await heard("flaky")).toHaveLength(1);
    for (let i = 0; i < 200; i++) await scan();
  });
  expect(await heard("flaky")).toHaveLength(2);
  expect((await heard("flaky"))[1]).toContain("failed to read origin");
  // The log has git's own words, with no address, name or login in them.
  expect(new Set(lines)).toEqual(new Set(["landings: the base was not read project=flaky: other (fatal: unable to access …: something … new)"]));
  const sha = await push("During the outage", "flaky.txt");
  await scan();
  out = undefined;
  await scan();
  await scan();
  expect(await recorded(own.repoKey)).toEqual([sha]);
  expect((await heard("flaky")).slice(2)).toEqual([expect.stringContaining(sha.slice(0, 7))]);
  // Over and begun again long after the last line: told at once.
  out = "Permission denied (publickey).";
  await scan(61);
  expect((await heard("flaky")).slice(3)).toEqual([expect.stringContaining("credential helper")]);
  await onlyShop();
});

/** The repo `github.com/acme/<name>` on GitHub, read from the test's own origin as GitHub answers it, and what was asked. */
function onGitHub(names: string[]) {
  const gh = standIn();
  gh.installs = [{ id: 11, account: "acme", all: false, repos: names.map((name) => `acme/${name}`) }];
  gh.tokenEndsMs = () => clock.at + 3_600_000;
  const state = {
    down: false,
    /** What GitHub answers while it is down. */
    failure: () => Response.json({ message: "Service Unavailable" }, { status: 503 }),
    /** Done once, while the next answer of a GitHub that is down is awaited. */
    during: undefined as (() => Promise<unknown>) | undefined,
    branch: true,
    /** Whether GitHub has the history of the branch's pushes. */
    history: true,
    /** How many of its newest pushes that history still has. */
    kept: 100,
    /** The commits a PR was merged as, by rebase. */
    rebased: new Set<string>(),
    /** The PRs merged lately, as GitHub lists them. */
    pulls: [] as MergedPull[],
    unchanged: 0,
  };
  const said = (sha: string) => {
    const [parents, email, authored, committed, ...message] = git(origin, "show", "-s", "--format=%P%n%ae%n%aI%n%cI%n%B", sha).split("\n");
    return { sha, parents: parents!.split(" ").filter(Boolean).map((p) => ({ sha: p })), commit: { message: message.join("\n").trim(), author: { email, date: authored }, committer: { date: committed } } };
  };
  gh.extra = async (request, url) => {
    const m = /^\/repos\/acme\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!m || request.method !== "GET") return undefined;
    if (state.down) {
      const during = state.during;
      state.during = undefined;
      await during?.();
      return state.failure();
    }
    const path = decodeURIComponent(m[2]!);
    if (path === "git/ref/heads/main") {
      if (!state.branch) return Response.json({ message: "Not Found" }, { status: 404 });
      const sha = git(origin, "rev-parse", "main");
      const etag = `"${sha}"`;
      if (request.headers.get("if-none-match") === etag) {
        state.unchanged++;
        return new Response(null, { status: 304, headers: { etag } });
      }
      return Response.json({ object: { sha } }, { headers: { etag } });
    }
    const range = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (range) {
      if (Bun.spawnSync(["git", "cat-file", "-e", range[1]!], { cwd: origin }).exitCode !== 0) return Response.json({ message: "Not Found" }, { status: 404 });
      const all = git(origin, "rev-list", "--reverse", "--topo-order", `${range[1]}..${range[2]}`).split("\n").filter(Boolean);
      const page = Number(url.searchParams.get("page") ?? 1);
      return Response.json({ merge_base_commit: { sha: git(origin, "merge-base", range[1]!, range[2]!) }, total_commits: all.length, commits: all.slice((page - 1) * 100, page * 100).map(said) });
    }
    const one = /^commits\/([0-9a-f]{40})$/.exec(path);
    if (one) return Response.json({ ...said(one[1]!), files: git(origin, "show", "--name-only", "--format=", "-m", "--first-parent", one[1]!).split("\n").map((filename) => ({ filename })) });
    const page = Number(url.searchParams.get("page") ?? 1);
    if (path === "commits") return Response.json(git(origin, "rev-list", "--topo-order", `--since=${url.searchParams.get("since")}`, url.searchParams.get("sha")!).split("\n").filter(Boolean).slice((page - 1) * 100, page * 100).map(said));
    if (path === "activity") return Response.json(state.history && url.searchParams.get("ref") === "refs/heads/main" ? pushes.slice(0, state.kept) : []);
    if (path === "pulls" || path.endsWith("/pulls")) return Response.json([]);
    return undefined;
  };
  const deps: Deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, app: gh.app };
  const refused = "hosted sessions run no command on fleetd cloud's hosts";
  /** The scanner with GitHub as the stand-in, and fleetd's own computers answering git as the cloud does: they run none. */
  const node: WorkNode = {
    ...LINKED,
    git: async (service, team, machine, cwd, args, repo) => (machine === RUNNER_ID ? { code: null, out: refused } : await LINKED.git(service, team, machine, cwd, args, repo)),
    app: (service, team, repo) => appBase(service, team, repo, deps),
    mergedPulls: async () => state.pulls,
    mergedPullsOf: async (_service, _team, _repo, sha) => (state.rebased.has(sha) ? [{ number: 9, mergedAt: isoMs(clock.at), base: "main", head: "feat/two" }] : []),
  };
  return {
    gh,
    state,
    scan: async (own: { repoKey: string; base: string }, service = one.service) => {
      clock.at += 60_000;
      await scanJob(node).outside({ service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
    },
  };
}
/** A bot on fleetd's own computers, bound to `github.com/acme/<repo>`. */
async function hosted(name: string, repo: string): Promise<{ repoKey: string; base: string }> {
  await project(db, a.id, RUNNER_ID, name);
  await db.admin`insert into work_projects (team_id, machine_id, project_id, repo_key, base, updated_ms) values (${a.id}, ${RUNNER_ID}, ${name}, ${`github.com/acme/${repo}`}, 'main', 0)`;
  return { repoKey: `github.com/acme/${repo}`, base: "main" };
}

test("a base only bots on fleetd's own computers land on is read from GitHub: what lands outside is recorded and told once, after an outage too", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a.id}, 'p_owner000', 'Ada', 'owner', ${NOW}) on conflict do nothing`;
  await installed(db.admin, a.id, { id: 11, account: "acme" }, "p_owner000");
  const github = onGitHub(["web", "early"]);
  try {
    // GitHub down before the App's installation was ever read: that says nothing about what the App reaches.
    const early = await hosted("early", "early");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, early));
    github.gh.failNext = Array.from({ length: 20 }, () => ({ status: 503 }));
    expect(await logged(() => github.scan(early))).toEqual(["landings: the base was not read project=early: unanswered"]);
    github.gh.failNext = [];
    clock.at += 3_600_000;
    expect(await logged(() => github.scan(early))).toEqual([]);

    const own = await hosted("web", "web");
    await hosted("web-two", "web");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    expect(await heard("web")).toEqual([]);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: git(mine, "rev-parse", "HEAD") }]);
    // Nothing new: one read a pass, answered as unchanged, which GitHub doesn't count.
    github.gh.asked.length = 0;
    await github.scan(own);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/repos/acme/web/git/ref/heads/main"]);
    expect(github.state.unchanged).toBe(1);

    // A branch merged by hand and a commit pushed straight: each is one landing, the branch's own commits none.
    git(mine, "switch", "--quiet", "-c", "feat/cart");
    await Bun.write(join(mine, "cart.ts"), "cart");
    git(mine, "add", "cart.ts");
    git(mine, "commit", "--quiet", "-m", "Work on the cart");
    git(mine, "switch", "--quiet", "main");
    git(mine, "merge", "--quiet", "--no-ff", "-m", "Merge branch 'feat/cart'", "feat/cart");
    const merge = git(mine, "rev-parse", "HEAD");
    const straight = await push("Straight to main", "web.txt");
    // GitHub is down for a day: one line for each lead, whatever the number of tries.
    github.state.down = true;
    const lines = await logged(async () => {
      for (let i = 0; i < 3; i++) await github.scan(own);
      clock.at += 86_400_000;
      await github.scan(own);
    });
    expect(new Set(lines)).toEqual(new Set(["web", "web-two"].map((name) => `landings: the base was not read project=${name}: unanswered`)));
    for (const name of ["web", "web-two"]) expect(await heard(name)).toEqual(["fleetd can't see what lands on main of github.com/acme/web: GitHub doesn't answer fleetd. Merges and pushes made outside fleetd stay unseen until it does."]);
    expect(await recorded(own.repoKey)).toEqual([]);
    // Back: both recorded, with their files, and told once to each.
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([merge, straight]);
    const rows = await db.admin<{ data: { paths: string[]; subject: string; authorEmail: string; headBranch: string | null } }[]>`select data from landings where team_id = ${a.id} and sha = ${merge} and repo_key = ${own.repoKey}`;
    expect(rows[0]!.data).toMatchObject({ paths: ["cart.ts"], subject: "Merge branch 'feat/cart'", authorEmail: "ada@example.com", headBranch: "feat/cart" });
    for (const name of ["web", "web-two"]) expect((await heard(name)).slice(1)).toEqual([merge, straight].map((sha) => expect.stringContaining(sha.slice(0, 7))));
    // More commits than one page of GitHub's comparison: the landing is found past them, and the branch's own are none.
    git(mine, "switch", "--quiet", "-c", "feat/long");
    for (let i = 0; i < 120; i++) git(mine, "commit", "--quiet", "--allow-empty", "-m", `Step ${i}`);
    git(mine, "switch", "--quiet", "main");
    git(mine, "merge", "--quiet", "--no-ff", "-m", "Merge branch 'feat/long'", "feat/long");
    const long = await push("After the long branch", "web.txt");
    await github.scan(own);
    expect((await recorded(own.repoKey)).slice(2)).toEqual([git(mine, "rev-parse", "HEAD~1"), long]);
    // The base rewritten, and the commit last read gone from GitHub: only what is new since the watch began is told.
    await db.admin`update landing_watch set last_sha = ${"d".repeat(40)} where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    const after = await push("After the rewrite", "web.txt", clock.at + 86_400_000);
    await github.scan(own);
    expect((await recorded(own.repoKey)).at(-1)).toBe(after);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: after }]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub down at the first read of a hosted bot's base: what lands meanwhile is recorded and told once", async () => {
  const github = onGitHub(["web", "fresh"]);
  try {
    clock.at += 2 * 86_400_000; // Past what the tests before made; the installation is read again, with this repo in it.
    const own = await hosted("fresh", "fresh");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.down = true;
    await github.scan(own);
    expect(await heard("fresh")).toEqual([expect.stringContaining("GitHub doesn't answer fleetd")]);
    const sha = await push("Landed before the first read", "fresh.txt", clock.at + 30_000);
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect((await heard("fresh")).slice(1)).toEqual([expect.stringContaining(sha.slice(0, 7))]);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: sha }]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

/** A branch merged by hand on the person's own computer, two days before it is pushed: the merge's sha. */
function oldMerge(name: string, subject = `Merge branch '${name}'`): string {
  const made = clock.at - 2 * 86_400_000;
  git(mine, "switch", "--quiet", "-c", name);
  gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", `Work on ${name}`);
  git(mine, "switch", "--quiet", "main");
  gitAt(made, mine, "merge", "--quiet", "--no-ff", "-m", subject, name);
  pushMain();
  return git(mine, "rev-parse", "HEAD");
}

test("GitHub down at the first read: what is pushed while that read waits, a merge made days before, and each commit of a rebased PR are all recorded", async () => {
  const github = onGitHub(["web", "waits"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("waits", "waits");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const shas: string[] = [];
    github.state.down = true;
    github.state.during = async () => {
      clock.at += 5_000;
      shas.push(await push("Pushed while the read waits", "waits.txt", clock.at));
      clock.at += 5_000;
    };
    await github.scan(own);
    shas.push(oldMerge("feat/old"));
    for (const step of ["one", "two"]) shas.push(await push(`Rebased ${step}`, "waits.txt", clock.at));
    for (const sha of shas.slice(-2)) github.state.rebased.add(sha);
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual(shas);
    expect((await heard("waits")).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));

    // The same for a base rewritten since, whose commit last read is gone from GitHub.
    await db.admin`update landing_watch set last_sha = ${"d".repeat(40)} where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    shas.push(oldMerge("feat/older"));
    expect(await logged(() => github.scan(own))).toEqual([]);
    expect(await recorded(own.repoKey)).toEqual(shas);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("where a base never read was can't be told, by GitHub or by git on a machine: every lead on it hears once that a landing may be missing", async () => {
  const github = onGitHub(["web", "unsure", "both"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("unsure", "unsure");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.down = true;
    github.state.history = false;
    await github.scan(own);
    const since = isoMs(clock.at);
    oldMerge("feat/unseen");
    const sha = await push("After the unseen one", "unsure.txt", clock.at);
    github.state.down = false;
    const lines = await logged(async () => {
      for (let i = 0; i < 3; i++) await github.scan(own);
    });
    const missing = (repo: string, at: string) => `fleetd reads main of github.com/acme/${repo} again, but can't tell all that landed there since ${at}: a merge or push made outside fleetd since then may be missing from what it told you. Check the branch's history.`;
    expect(lines).toEqual([`landings: what landed since ${since} may not all be recorded project=unsure`]);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect((await heard("unsure")).slice(1)).toEqual([missing("unsure", since), expect.stringContaining(sha.slice(0, 7))]);

    // A base that a machine's checkout reads after GitHub was down for the App.
    const { root, scope: both } = await bot("both");
    await hosted("both-hosted", "both");
    await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${both.repoKey}`;
    renameSync(root, `${root}.away`);
    github.state.down = true;
    await github.scan(both);
    const began = isoMs(clock.at);
    const shas: string[] = [];
    for (const step of ["one", "two"]) shas.push(await push(`Rebased ${step}`, "both.txt", clock.at));
    for (const each of shas) github.state.rebased.add(each);
    renameSync(`${root}.away`, root);
    github.state.down = false;
    clock.at += 3_600_000;
    await github.scan(both);
    await github.scan(both);
    expect(await recorded(both.repoKey)).toEqual(shas);
    for (const name of ["both", "both-hosted"]) expect((await heard(name)).slice(1)).toEqual([missing("both", began), ...shas.map((each) => expect.stringContaining(each.slice(0, 7)))]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a force push during an outage that brings a merge older than the watch: its lead hears once that a landing may be missing", async () => {
  const github = onGitHub(["web", "forced"]);
  const was = git(mine, "rev-parse", "HEAD");
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("forced", "forced");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    const since = isoMs(clock.at);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: was }]);
    github.state.down = true;
    await github.scan(own);
    // The commit last read is off the branch, but GitHub still has it to compare with.
    git(mine, "reset", "--quiet", "--hard", "HEAD~1");
    const made = clock.at - 86_400_000 * 2;
    git(mine, "switch", "--quiet", "-c", "feat/forced");
    gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", "Work on feat/forced");
    git(mine, "switch", "--quiet", "main");
    gitAt(made, mine, "merge", "--quiet", "--no-ff", "-m", "Merge branch 'feat/forced'", "feat/forced");
    pushMain("--force");
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([]);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: git(mine, "rev-parse", "HEAD") }]);
    expect((await heard("forced")).slice(1)).toEqual([expect.stringContaining(`can't tell all that landed there since ${since}`)]);
  } finally {
    git(mine, "reset", "--quiet", "--hard", was);
    pushMain("--force");
    github.gh.stop();
    await onlyShop();
  }
});

test("a hosted bot's base whose reads all failed before a failed read began a watch: what landed since the bot was bound is recorded and told once", async () => {
  const github = onGitHub(["web", "before", "moved"]);
  try {
    clock.at += 2 * 86_400_000;
    // As the scanner before left it: it asked the bot's computer for git, was refused every time, and kept no watch.
    const refused = async (name: string, boundMs: number) => {
      const own = await hosted(name, name);
      await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
      await db.admin`update work_projects set updated_ms = ${boundMs}, scan_failing = true, scan_why = 'refused', scan_failed_ms = ${clock.at} where team_id = ${a.id} and project_id = ${name}`;
      return own;
    };
    const boundMs = clock.at;
    clock.at += 60_000;
    const shas = [oldMerge("feat/before"), await push("Before the new scanner", "before.txt", clock.at)];
    clock.at += 60_000;
    const own = await refused("before", boundMs);
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual(shas);
    expect(await heard("before")).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
    // One bound to this base only after its last failure: nothing of it was missed.
    const moved = await refused("moved", clock.at + 1);
    await github.scan(moved);
    expect(await heard("moved")).toEqual([]);
    expect(await watches(moved.repoKey)).toEqual([{ base: "main", last_sha: shas[1]! }]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a gap of more commits than one scan reads: each is recorded, and the lead hears of them in one line, with their number and the newest five", async () => {
  const github = onGitHub(["web", "gap"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("gap", "gap");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await db.admin`update work_projects set updated_ms = ${clock.at}, scan_failing = true, scan_why = 'refused', scan_failed_ms = ${clock.at + 1} where team_id = ${a.id} and project_id = 'gap'`;
    clock.at += 60_000;
    git(mine, "pull", "--quiet", "--ff-only");
    for (let i = 1; i <= 203; i++) gitAt(clock.at, mine, "commit", "--quiet", "--allow-empty", "-m", `Gap ${i}`);
    pushMain();
    await github.scan(own);
    expect(await recorded(own.repoKey)).toHaveLength(200);
    expect(await heard("gap")).toEqual([]);
    await github.scan(own);
    await github.scan(own);
    const shas = await recorded(own.repoKey);
    expect(shas).toHaveLength(203);
    const line = (sha: string, i: number) => `  ${sha.slice(0, 7)} "Gap ${199 + i}" was pushed straight to main by ada@example.com.`;
    expect(await heard("gap")).toEqual([["203 commits reached main of github.com/acme/gap outside the merge train since fleetd last told you of any. All are recorded; the newest 5:", ...shas.slice(-5).map(line)].join("\n")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge read long after it landed ends the claim it had then, not one made since on the same branch", async () => {
  const github = onGitHub(["web", "reused"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("reused", "reused");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
    await github.scan(own);
    github.state.down = true;
    const [then, reused] = [await claimed("feat/then"), await claimed("feat/reused")];
    clock.at += 60_000;
    await push("Merge branch 'feat/then'", "then.txt", clock.at);
    await push("Merge branch 'feat/reused'", "reused.txt", clock.at);
    // Its work is over, and the branch is used again.
    await db.admin`update work_claims set state = 'released' where team_id = ${a.id} and data ->> 'claimId' = ${reused.claimId}`;
    clock.at += 3 * 3_600_000;
    const since = await claimed("feat/reused");
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toHaveLength(2);
    expect(await stateOf(a, then.claimId)).toBe("landed");
    expect(await stateOf(a, since.claimId)).toBe("active");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge ends the claim its branch had when it was pushed, however new or old it is when read: on fleetd's own computers and on a machine", async () => {
  const github = onGitHub(["web", "pushed", "pushed-here"]);
  try {
    clock.at += 2 * 86_400_000;
    for (const name of ["pushed", "pushed-here"]) {
      const own = name === "pushed" ? await hosted(name, name) : (await bot(name)).scope;
      await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
      const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
      if (name === "pushed") {
        github.state.down = true;
        await github.scan(own);
      }
      // Made two days before its branch was claimed, and pushed while it was.
      const then = await claimed(`feat/${name}`);
      clock.at += 60_000;
      const old = oldMerge(`feat/${name}`);
      // Made and pushed a minute before its branch was claimed again.
      const short = await push(`Merge branch 'release/${name}'`, `${name}.txt`, clock.at);
      clock.at += 60_000;
      const since = await claimed(`release/${name}`);
      github.state.down = false;
      github.gh.asked.length = 0;
      await github.scan(own);
      await github.scan(own);
      expect(await recorded(own.repoKey)).toEqual([old, short]);
      expect([await stateOf(a, then.claimId), await stateOf(a, since.claimId)]).toEqual(["landed", "active"]);
      expect(github.gh.asked.filter((ask) => ask.path.includes("/activity"))).toHaveLength(1);
      const next = await ada.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The next work there", branch: `feat/${name}` });
      expect(next.status).toBe("claimed");
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("where nothing says when a merge was pushed, it ends the claims made before it was, to the second, and leaves those made after, also as it is being read", async () => {
  const github = onGitHub(["web", "unsaid"]);
  try {
    clock.at = Math.ceil(clock.at / 1000) * 1000 + 2 * 86_400_000;
    github.state.history = false;
    const { scope: own } = await bot("unsaid");
    const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
    // 400 ms before the merge, whose own time is in whole seconds.
    clock.at += 60_200;
    const before = await claimed("feat/unsaid");
    clock.at += 400;
    const first = await push("Merge branch 'feat/unsaid'", "unsaid.txt", clock.at);
    const recent = await push("Merge branch 'release/recent'", "unsaid.txt", clock.at);
    const old = oldMerge("release/old");
    const reading = oldMerge("release/reading");
    clock.at += 60_000;
    const since = [await claimed("release/recent"), await claimed("release/old")];
    const resume = Promise.withResolvers<void>();
    held.set(reading, resume.promise);
    const scan = github.scan(own);
    while (held.has(reading)) await Promise.race([scan, Bun.sleep(5)]);
    since.push(await claimed("release/reading"));
    resume.resolve();
    await scan;
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([first, recent, old, reading]);
    expect(await stateOf(a, before.claimId)).toBe("landed");
    expect(await Promise.all(since.map((c) => stateOf(a, c.claimId)))).toEqual(["active", "active", "active"]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a push of more commits than a machine's answer keeps: its merges end the claims there were at the push, not one made since", async () => {
  const github = onGitHub(["web", "large"]);
  try {
    clock.at += 2 * 86_400_000;
    const { scope: own } = await bot("large");
    const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
    const then = await claimed("feat/large");
    clock.at += 60_000;
    // Both merges and what follows them reach main in one push.
    const made = clock.at - 2 * 86_400_000;
    const merges = ["feat/large", "release/large"].map((branch) => {
      gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", `Merge branch '${branch}'`);
      return git(mine, "rev-parse", "HEAD");
    });
    for (let n = 0; n < 100; n++) gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", `Step ${n}`);
    pushMain();
    clock.at += 60_000;
    const since = await claimed("release/large");
    await github.scan(own);
    await github.scan(own);
    const all = await recorded(own.repoKey);
    expect([all.length, all.slice(0, 2)]).toEqual([102, merges]);
    expect([await stateOf(a, then.claimId), await stateOf(a, since.claimId)]).toEqual(["landed", "active"]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge older than GitHub's history of the pushes leaves a claim made since alone, though a later push has it too", async () => {
  const github = onGitHub(["web", "beyond"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("beyond", "beyond");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    clock.at += 60_000;
    const merge = await push("Merge branch 'release/beyond'", "beyond.txt", clock.at);
    clock.at += 7 * 86_400_000;
    const since = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The next release", branch: "release/beyond" })).claim as Claim;
    clock.at += 60_000;
    const later = await push("A later push", "beyond.txt", clock.at);
    github.state.kept = 1;
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([merge, later]);
    expect(await stateOf(a, since.claimId)).toBe("active");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a PR merged while its branch is claimed ends the claim, though its commit is older and GitHub has no history of the push", async () => {
  const github = onGitHub(["web", "merged-pr"]);
  try {
    clock.at += 2 * 86_400_000;
    github.state.history = false;
    const { scope: own } = await bot("merged-pr");
    clock.at += 3 * 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The second part", branch: "feat/two" })).claim as Claim;
    const made = clock.at - 2 * 60_000;
    clock.at += 60_000;
    github.state.rebased.add(await push("The second part", "two.txt", made));
    await github.scan(own);
    expect(await stateOf(a, claimed.claimId)).toBe("landed");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a PR whose merge names it and its branch ends the claim there was when it was merged, though its commit is older and GitHub has no history of the push", async () => {
  const github = onGitHub(["web", "named-pr"]);
  try {
    clock.at += 2 * 86_400_000;
    github.state.history = false;
    const { scope: own } = await bot("named-pr");
    clock.at += 3 * 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The named part", branch: "feat/named" })).claim as Claim;
    clock.at += 60_000;
    const sha = oldMerge("feat/named", "Merge pull request #97 from acme/feat/named");
    github.state.pulls = [{ number: 97, mergeSha: sha, mergedAt: isoMs(clock.at), base: "main", head: "feat/named" }];
    await github.scan(own);
    expect(await stateOf(a, claimed.claimId)).toBe("landed");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge whose commit is dated ahead of its push leaves a claim made after that push alone", async () => {
  const github = onGitHub(["web", "ahead"]);
  try {
    clock.at += 2 * 86_400_000;
    const { scope: own } = await bot("ahead");
    clock.at += 60_000;
    const sha = await push("Merge branch 'feat/ahead'", "ahead.txt", clock.at + 5 * 60_000);
    clock.at += 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The next part", branch: "feat/ahead" })).claim as Claim;
    clock.at += 10 * 60_000;
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect(await stateOf(a, claimed.claimId)).toBe("active");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's folder gone before the base's first read, and a merge older than that pushed last: GitHub's history has each recorded", async () => {
  const github = onGitHub(["web", "older-tip"]);
  try {
    clock.at += 2 * 86_400_000;
    const { root, scope: own } = await bot("older-tip");
    await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    renameSync(root, `${root}.away`);
    await github.scan(own);
    clock.at += 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The older part", branch: "feat/older-tip" })).claim as Claim;
    const shas = [await push("While the folder was away", "older-tip.txt", clock.at), oldMerge("feat/older-tip")];
    renameSync(`${root}.away`, root);
    clock.at += 3_600_000;
    github.gh.asked.length = 0;
    await github.scan(own);
    await github.scan(own);
    expect(await stateOf(a, claimed.claimId)).toBe("landed");
    // The one history says where the base was, and when the merge that ends the claim was pushed.
    expect(github.gh.asked.filter((ask) => ask.path.includes("/activity"))).toHaveLength(1);
    expect(await recorded(own.repoKey)).toEqual(shas);
    expect((await heard("older-tip")).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's folders back while GitHub doesn't answer: what landed waits, whatever its age, and is recorded once GitHub does, which one of them asks", async () => {
  // Each: GitHub's answer, and how often one read asks for it.
  const failures: Record<string, [answer: () => Response, asks: number]> = {
    limited: [() => Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } }), 1],
    unanswered: [() => Response.json({ message: "Service Unavailable" }, { status: 503 }), 3],
    // The connection lost in the middle of the answer.
    cut: [() => new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("[{")), void setTimeout(() => c.error(new Error("cut")), 5)) })), 1],
  };
  const github = onGitHub(["web", ...Object.keys(failures)]);
  try {
    clock.at += 2 * 86_400_000;
    for (const [name, [failure, asks]] of Object.entries(failures)) {
      const bots = [name, `${name}-two`];
      const { root, scope: own } = await bot(name);
      const roots = [root, (await bot(bots[1]!, name)).root];
      await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
      for (const each of roots) renameSync(each, `${each}.away`);
      await github.scan(own);
      clock.at += 60_000;
      const shas = [await push("While the folder was away", `${name}.txt`, clock.at), oldMerge(`feat/${name}`)];
      for (const each of roots) renameSync(`${each}.away`, each);
      github.state.down = true;
      github.state.failure = failure;
      for (let hour = 0; hour < 3; hour++) {
        clock.at += 3_600_000;
        github.gh.asked.length = 0;
        await github.scan(own);
        expect(github.gh.asked.filter((ask) => ask.path.includes("/activity"))).toHaveLength(asks);
      }
      expect(await recorded(own.repoKey)).toEqual([]);
      github.state.down = false;
      clock.at += 3_600_000;
      await github.scan(own);
      await github.scan(own);
      expect(await recorded(own.repoKey)).toEqual(shas);
      // The outage was told when the folder went.
      for (const each of bots) expect((await heard(each)).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub's history of the pushes begins after the base's watch: what it has and what is dated since are recorded, and the lead hears once that more may be missing", async () => {
  const github = onGitHub(["web", "short-history", "short-here"]);
  try {
    clock.at += 2 * 86_400_000;
    for (const name of ["short-history", "short-here"]) {
      const here = name === "short-here" ? await bot(name) : undefined;
      const own = here?.scope ?? (await hosted(name, name));
      if (here) {
        await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
        renameSync(here.root, `${here.root}.away`);
      } else await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
      github.state.down = true;
      github.state.kept = 2;
      await github.scan(own);
      const since = isoMs(clock.at);
      clock.at += 60_000;
      const shas = [await push("Before the history begins", `${name}.txt`, clock.at)];
      clock.at += 86_400_000;
      // Pushed in the outage by GitHub's word, though made before it.
      shas.push(oldMerge(`feat/${name}`));
      clock.at += 7 * 86_400_000;
      shas.push(await push("The newest push", `${name}.txt`, clock.at));
      if (here) renameSync(`${here.root}.away`, here.root);
      github.state.down = false;
      await github.scan(own);
      await github.scan(own);
      expect(await recorded(own.repoKey)).toEqual(shas);
      expect((await heard(name)).slice(1)).toEqual([expect.stringContaining(`can't tell all that landed there since ${since}`), ...shas.map((sha) => expect.stringContaining(sha.slice(0, 7)))]);
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("the base rolled back, created again or left with a gap while its first read fails: each merge pushed onto it since is recorded once, however old it is, and none that was rolled back", async () => {
  /** Pushes a commit that is rolled back later. */
  const discard = () => push("Rolled back later", "discard.txt", clock.at);
  const rollBack = () => {
    git(mine, "reset", "--quiet", "--hard", "HEAD~1");
    pushMain("--force");
  };
  // Each: before the outage, during it, how much of the history GitHub keeps, and whether more may be missing. Every
  // merge was made two days before it was pushed, so its date doesn't tell.
  const cases: Record<string, { first?: () => Promise<unknown>; during: (merge: () => string) => Promise<string[]>; kept?: number; missing: boolean }> = {
    "rollback-first": { during: async (merge) => (await discard(), rollBack(), [merge()]), kept: 2, missing: true },
    "creation-first": {
      during: async (merge) => {
        merge();
        Object.assign(pushes[0]!, { before: NO_COMMIT, activity_type: "branch_creation" });
        return [merge()];
      },
      kept: 2,
      missing: true,
    },
    "rollback-between": { during: async (merge) => [merge(), await discard(), (rollBack(), merge())].filter((_, i) => i !== 1), kept: 4, missing: true },
    "gap-between": {
      during: async (merge) => {
        const shas = [merge(), merge(), merge()];
        pushes.splice(1, 1);
        return shas;
      },
      kept: 2,
      missing: true,
    },
    "rolled-often": {
      during: async (merge) => {
        const sha = merge();
        for (let i = 0; i < 10; i++) {
          await discard();
          rollBack();
        }
        return [sha];
      },
      kept: 21,
      missing: true,
    },
    "rolled-below": { first: discard, during: async (merge) => (rollBack(), [merge(), merge()]), missing: false },
  };
  const github = onGitHub(["web", ...Object.keys(cases).flatMap((name) => [name, `${name}-here`])]);
  try {
    clock.at += 2 * 86_400_000;
    for (const [name, { first, during, kept = 100, missing }] of Object.entries(cases)) {
      for (const repo of [name, `${name}-here`]) {
        await first?.();
        clock.at += 60_000;
        const here = repo === name ? undefined : await bot(repo);
        const own = here?.scope ?? (await hosted(repo, repo));
        if (here) {
          await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
          renameSync(here.root, `${here.root}.away`);
        } else await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
        github.state.down = true;
        github.state.kept = kept;
        await github.scan(own);
        clock.at += 60_000;
        let n = 0;
        const shas = await during(() => {
          clock.at += 60_000;
          return oldMerge(`feat/${repo}-${n++}`);
        });
        if (here) renameSync(`${here.root}.away`, here.root);
        github.state.down = false;
        clock.at += 3_600_000;
        for (let i = 0; i < 3; i++) await github.scan(own);
        const told = [...(missing ? ["can't tell all that landed there since"] : []), ...shas.map((sha) => sha.slice(0, 7))];
        expect([repo, (await recorded(own.repoKey)).map((sha) => sha.slice(0, 7))]).toEqual([repo, shas.map((sha) => sha.slice(0, 7))]);
        expect([repo, ...(await heard(repo)).slice(1)]).toEqual([repo, ...told.map((words) => expect.stringContaining(words))]);
        expect(await db.admin`select 1 from landings where team_id = ${a.id} and repo_key = ${own.repoKey}`).toHaveLength(shas.length);
        await onlyShop();
      }
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub's limit spent at the first read of an installation two bots share: the other instance says it too, with no ask of its own", async () => {
  const github = onGitHub(["web", "first-app", "second-app"]);
  try {
    clock.at += 2 * 86_400_000;
    const [first, second] = [await hosted("first-app", "first-app"), await hosted("second-app", "second-app")];
    for (const own of [first, second]) await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    github.gh.asked.length = 0;
    github.gh.failNext = [{ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }];
    expect(await logged(() => github.scan(first))).toEqual(["landings: the base was not read project=first-app: rate_limited"]);
    clock.at -= 50_000;
    expect(await logged(() => github.scan(second, two.service))).toEqual(["landings: the base was not read project=second-app: rate_limited"]);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/app/installations/11"]);
    // Read once GitHub answers: nothing is left of the limit.
    clock.at += 60_000;
    expect(await logged(() => github.scan(second, two.service))).toEqual([]);
    expect(await db.admin`select 1 from github_installations where team_id = ${a.id} and limited_until_ms is not null`).toHaveLength(0);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's repo with no commit yet is asked for its branches once a scan; one with more than an answer keeps is asked for its base too", async () => {
  const { root, scope: own } = await bot("empty");
  const scan = () => scanJob(LINKED).outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
  const bare = join(dir, "empty.git");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", bare);
  git(root, "config", "--unset", `url.${origin}.insteadOf`);
  git(root, "config", `url.${bare}.insteadOf`, "https://github.com/acme/empty.git");
  await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
  asks.length = 0;
  const asked = () => asks.filter((ask) => ask.cwd === root).map((ask) => ask.git);
  expect(await logged(async () => {
    for (let n = 0; n < 3; n++) {
      clock.at += 60_000;
      await scan();
    }
  })).toEqual([]);
  expect(asked()).toEqual(["ls-remote", "ls-remote", "ls-remote"]);

  const head = git(mine, "rev-parse", "HEAD");
  git(mine, "push", "--quiet", bare, "main", ...Array.from({ length: 40 }, (_, n) => `main:refs/heads/z${n}`));
  asks.length = 0;
  await scan();
  expect(asked()).toEqual(["ls-remote", "ls-remote"]);
  expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: head }]);
  await onlyShop();
});

test("GitHub's limit spent at the first read of the App's installation: that is the reason said, at the next tries too", async () => {
  const github = onGitHub(["web", "unread-app"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("unread-app", "unread-app");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    github.gh.asked.length = 0;
    github.gh.failNext = [{ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }];
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=unread-app: rate_limited"]);
    clock.at -= 60_000;
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=unread-app: rate_limited"]);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/app/installations/11"]);
    expect(await heard("unread-app")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's first read of a base that gets no answer, or finds no such branch: what lands from then on is recorded and told", async () => {
  for (const why of ["dropped", "no-branch"]) {
    const { scope: own } = await bot(why);
    await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    let dropped = why === "dropped";
    const job = scanJob({ ...LINKED, git: async (...ask) => (dropped ? undefined : await LINKED.git(...ask)) });
    const scan = () => job.outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
    if (!dropped) git(origin, "branch", "-m", "main", "other");
    const since = isoMs(clock.at);
    const lines = await logged(scan);
    if (!dropped) git(origin, "branch", "-m", "other", "main");
    dropped = false;
    expect(lines).toEqual(why === "dropped" ? [] : ["landings: the base was not read project=no-branch: no_branch"]);
    const sha = await push(`After ${why}`, "first-read.txt", clock.at);
    clock.at += 3_600_000;
    await scan();
    await scan();
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect(await heard(why)).toEqual([
      ...(why === "dropped" ? [] : [expect.stringContaining("the repo has no branch main now")]),
      expect.stringContaining(`can't tell all that landed there since ${since}`),
      expect.stringContaining(sha.slice(0, 7)),
    ]);
    await onlyShop();
  }
});

test("a hosted bot's branch that isn't there at the first read: its lead hears so once, and what lands as it is back is recorded and told", async () => {
  const github = onGitHub(["web", "absent"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("absent", "absent");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.branch = false;
    const lines = await logged(async () => {
      for (let i = 0; i < 3; i++) await github.scan(own);
    });
    expect(lines).toEqual(["landings: the base was not read project=absent: no_branch"]);
    const sha = await push("As the branch is back", "absent.txt", clock.at);
    github.state.branch = true;
    clock.at += 3_600_000;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect(await heard("absent")).toEqual([expect.stringContaining("the repo has no branch main now"), expect.stringContaining(sha.slice(0, 7))]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's folder gone before the base's first read: what lands until it is back is recorded, and its lead hears once that more may be missing", async () => {
  const { root, scope: own } = await bot("late");
  await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
  renameSync(root, `${root}.away`);
  await pass();
  const since = isoMs(clock.at);
  const sha = await push("While the folder was away", "late.txt", clock.at);
  renameSync(`${root}.away`, root);
  clock.at += 3_600_000;
  await pass();
  await pass();
  expect(await recorded(own.repoKey)).toEqual([sha]);
  expect(await heard("late")).toEqual([expect.stringContaining("doesn't exist on devbox any more"), expect.stringContaining(`can't tell all that landed there since ${since}`), expect.stringContaining(sha.slice(0, 7))]);
  await onlyShop();
});

test("GitHub's limit spent as the App asks for its token: that is the reason said, not that GitHub doesn't answer", async () => {
  const github = onGitHub(["web", "mint"]);
  try {
    clock.at += 2 * 86_400_000;
    // The installation read, so the token is all that is asked for next.
    const web = await hosted("web", "web");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, web));
    await github.scan(web);
    const own = await hosted("mint", "mint");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.gh.asked.length = 0;
    github.gh.failNext = [{ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }];
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=mint: rate_limited"]);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/app/installations/11/access_tokens"]);
    expect(await heard("mint")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub's limit spent, then its refusal of the App: the refusal is told too, once", async () => {
  const github = onGitHub(["web", "spent"]);
  try {
    clock.at += 3_600_000;
    const own = await hosted("spent", "spent");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.down = true;
    github.state.failure = () => Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } });
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=spent: rate_limited"]);
    github.state.failure = () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    clock.at += 2 * 3_600_000;
    await github.scan(own);
    clock.at += 86_400_000;
    await github.scan(own);
    expect(await heard("spent")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now"), expect.stringContaining("Resource not accessible by integration")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a hosted bot's reason that changes is told too, once: GitHub down, then the branch gone, then the App", async () => {
  const github = onGitHub(["web", "turns"]);
  try {
    clock.at += 3_600_000;
    const own = await hosted("turns", "turns");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    expect(await watches(own.repoKey)).toHaveLength(1);
    expect(await heard("turns")).toEqual([]);
    const day = async () => {
      for (let i = 0; i < 24; i++) {
        clock.at += 3_600_000;
        await github.scan(own);
      }
    };
    github.state.down = true;
    await github.scan(own);
    github.state.down = false;
    github.state.branch = false;
    // Within the hour of the last line it waits; then it is told, and not again, GitHub down in between or not.
    await github.scan(own);
    expect(await heard("turns")).toHaveLength(1);
    await day();
    github.state.down = true;
    await day();
    github.state.down = false;
    await day();
    const gone = "fleetd can't see what lands on main of github.com/acme/turns: the repo has no branch main now. Merges and pushes made outside fleetd stay unseen until it is back.";
    expect((await heard("turns")).slice(1)).toEqual([gone]);
    github.gh.installs = [{ id: 11, account: "acme", all: false, repos: ["acme/web"] }];
    await day();
    await day();
    expect((await heard("turns")).slice(2)).toEqual([expect.stringContaining("fleetd's GitHub App doesn't reach the repo")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

/** Has the bot hold the project's folder as a repo it added. */
const holds = (machineId: string, name: string, folder: string) =>
  one.service.db.transaction(a.id, (tx) => repos.attach(tx, { machineId, projectId: name }, folder, { machineId, projectId: folder }));

test("a repo bots added whose base can't be read: each bot is told once what to do, not the folder, whose own lead takes no turn", async () => {
  const github = onGitHub(["web"]);
  const line = expect.stringContaining("fleetd's GitHub App doesn't reach the repo. Merges and pushes made outside fleetd stay unseen until it does: add the repo to the App's installation on GitHub.");
  try {
    const own = await hosted("added", "added");
    await hosted("added-two", "added");
    for (const name of ["holder", "holder-two", "holder-late"]) await project(db, a.id, RUNNER_ID, name);
    for (const name of ["holder", "holder-two"]) await holds(RUNNER_ID, name, "added");
    await holds(RUNNER_ID, "holder", "added-two");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const hours = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await github.scan(own);
        clock.at += 3_600_000;
      }
    };
    await hours(24);
    expect([await heard("holder"), await heard("holder-two"), await heard("added"), await heard("added-two")]).toEqual([[line], [line], [], []]);
    // One that adds it while it fails is told too, and it alone.
    await holds(RUNNER_ID, "holder-late", "added");
    await hours(24);
    expect([await heard("holder-late"), await heard("holder"), await heard("holder-two"), await heard("added")]).toEqual([[line], [line], [line], []]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a repo whose line went to its folder alone, from before its bots were told, is told to them, though GitHub limits fleetd all along", async () => {
  const github = onGitHub(["web", "limited-on"]);
  try {
    const own = await hosted("limited-on", "limited-on");
    await project(db, a.id, RUNNER_ID, "limited-holder");
    await holds(RUNNER_ID, "limited-holder", "limited-on");
    await db.admin`update work_projects set scan_failing = true, scan_why = 'rate_limited', scan_failed_ms = ${clock.at}, scan_told = null where team_id = ${a.id} and project_id = 'limited-on'`;
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    for (let i = 0; i < 3; i++) {
      clock.at += 2 * 3_600_000;
      await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
      github.gh.failNext = Array.from({ length: 20 }, () => ({ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }));
      await github.scan(own);
    }
    expect(await heard("limited-holder")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now")]);
    expect(await heard("limited-on")).toEqual([]);
  } finally {
    github.gh.failNext = [];
    github.gh.stop();
    await onlyShop();
  }
});

/** Why GitHub gives no base, as `onGitHub`'s state has it, by the scanner's kind of it; what a lead hears of it, and what one hears after a passing trouble that hides it. */
const FAILS: Record<string, { says: string; earlier?: string; down?: boolean; branch?: boolean; status?: number }> = {
  no_branch: { says: "the repo has no branch main now. Merges and pushes made outside fleetd stay unseen until it is back.", earlier: " When it was last checked, the repo had no branch main.", branch: false },
  refused: { says: "GitHub refused (403): Not now. Merges and pushes made outside fleetd stay unseen until it lets fleetd's GitHub App read the repo.", earlier: " When it was last checked, GitHub refused fleetd's GitHub App.", down: true, status: 403 },
  unanswered: { says: "GitHub doesn't answer fleetd. Merges and pushes made outside fleetd stay unseen until it does.", down: true, status: 503 },
  rate_limited: { says: "fleetd has spent the requests GitHub allows it for now. Merges and pushes made outside fleetd stay unseen until GitHub allows more.", down: true, status: 429 },
};
for (const first of Object.keys(FAILS)) {
  for (const later of Object.keys(FAILS)) for (const end of ["back to the first", "read again"]) {
    test(`a bot takes over a repo failing as ${first}, then as ${later}, then ${end}: each bot is told once per outage, of the reason it has then, and of one that lasts as it was`, async () => {
      const name = `${first}-${later}-${end.length}`.replaceAll("_", "-");
      const [was, is] = [FAILS[first]!, FAILS[later]!];
      const github = onGitHub(["web", name]);
      const fails = (kind?: string) => {
        const { down = false, branch = true, status = 0 } = FAILS[kind ?? ""] ?? {};
        Object.assign(github.state, { down, branch, failure: () => Response.json({ message: "Not now" }, { status, headers: status === 429 ? { "retry-after": "3600" } : {} }) });
      };
      const told = async () => ({ one: await heard(`${name}-one`), two: await heard(`${name}-two`) });
      const line = (kind: string, after = "") => `fleetd can't see what lands on main of github.com/acme/${name}: ${FAILS[kind]!.says}${after}`;
      try {
        const own = await hosted(name, name);
        await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
        for (const bot of ["one", "two"]) await project(db, a.id, RUNNER_ID, `${name}-${bot}`);
        await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
        clock.at += 86_400_000;
        const hours = async (n: number) => {
          for (let i = 0; i < n; i++) {
            clock.at += 3_600_000;
            await github.scan(own);
          }
        };
        await holds(RUNNER_ID, `${name}-one`, name);
        await hours(1);
        fails(first);
        await hours(2);
        const holder = [line(first)];
        expect(await told()).toEqual({ one: holder, two: [] });
        await holds(RUNNER_ID, `${name}-two`, name);
        await archive(`${name}-one`, true, RUNNER_ID);
        fails(later);
        await hours(4);
        const taker = [line(later, is.earlier ? "" : was.earlier)];
        expect(await told()).toEqual({ one: holder, two: taker });
        if (end === "back to the first") {
          fails(first);
          await hours(5);
          // Another reason that lasts than the one told is an outage of its own.
          if (was.earlier && is.earlier && first !== later) taker.push(line(first));
          expect(await told()).toEqual({ one: holder, two: taker });
        }
        // Read once, and failing again: another outage.
        fails();
        await hours(1);
        expect(await told()).toEqual({ one: holder, two: taker });
        fails(first);
        await hours(3);
        expect(await told()).toEqual({ one: holder, two: [...taker, line(first)] });
      } finally {
        github.gh.stop();
        await onlyShop();
      }
    });
  }
}

test("GitHub down as a new bot is told of a branch that isn't there: the branch is still asked for once an hour", async () => {
  const github = onGitHub(["web", "gone-head"]);
  try {
    const own = await hosted("gone-head", "gone-head");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await project(db, a.id, RUNNER_ID, "gone-holder");
    await holds(RUNNER_ID, "gone-holder", "gone-head");
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    github.state.branch = false;
    clock.at += 86_400_000;
    await db.admin`update work_projects set scan_failing = true, scan_why = 'no_branch', scan_failed_ms = ${clock.at - 3_600_000}, scan_told = null where team_id = ${a.id} and project_id = 'gone-head'`;
    github.state.down = true;
    await github.scan(own);
    github.state.down = false;
    github.gh.asked.length = 0;
    for (let i = 0; i < 59; i++) await github.scan(own);
    expect(github.gh.asked.filter((q) => q.path.includes("git/ref/heads"))).toHaveLength(1);
    expect(await heard("gone-holder")).toEqual([
      "fleetd can't see what lands on main of github.com/acme/gone-head: GitHub doesn't answer fleetd. Merges and pushes made outside fleetd stay unseen until it does. When it was last checked, the repo had no branch main.",
    ]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a bot takes over a repo whose branch is back, and GitHub's limit is spent right after it says so: that is the reason told, the branch only as it was", async () => {
  const github = onGitHub(["web", "back-head"]);
  try {
    const own = await hosted("back-head", "back-head");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    for (const name of ["back-one", "back-two"]) await project(db, a.id, RUNNER_ID, name);
    await holds(RUNNER_ID, "back-one", "back-head");
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    await github.scan(own);
    github.state.branch = false;
    await github.scan(own);
    await holds(RUNNER_ID, "back-two", "back-head");
    await archive("back-one", true, RUNNER_ID);
    github.state.branch = true;
    const sha = await push("The branch is back", "back.txt");
    const answers = github.gh.extra!;
    let compared = 0;
    github.gh.extra = async (request, url) => {
      if (!url.pathname.includes("/compare/") || !url.pathname.endsWith(sha)) return await answers(request, url);
      compared++;
      return Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } });
    };
    clock.at += 3_600_000;
    await github.scan(own);
    expect(compared).toBe(1);
    expect(await heard("back-two")).toEqual([
      "fleetd can't see what lands on main of github.com/acme/back-head: fleetd has spent the requests GitHub allows it for now. Merges and pushes made outside fleetd stay unseen until GitHub allows more. When it was last checked, the repo had no branch main.",
    ]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a bot that takes over an archived bot's folder already failing is told why within the hour, and what lands is read as soon as it can be", async () => {
  const { root, scope: own } = await bot("no-login");
  privately.add(root);
  await pass();
  expect(await heard("no-login")).toEqual([expect.stringContaining("origin doesn't show the repo to git on devbox")]);
  await archive("no-login", true);
  await project(db, a.id, "devbox", "heir");
  await holds("devbox", "heir", "no-login");
  for (let i = 0; i < 3; i++) {
    clock.at += 3_600_000;
    await pass();
  }
  expect(await heard("heir")).toEqual([expect.stringContaining("origin doesn't show the repo to git on devbox")]);
  expect(await heard("no-login")).toHaveLength(1);
  // Back a minute after its last failed try: no hour to wait.
  privately.delete(root);
  const sha = await push("Pushed for the heir", "no-login.txt");
  clock.at += 60_000;
  await pass();
  expect(await recorded(own.repoKey)).toEqual([sha]);
  await onlyShop();
});

test("an archived bot's folder that another bot added as its repo is read for as long as a bot that holds it isn't archived", async () => {
  const { root, scope: own } = await bot("taken-over");
  await project(db, a.id, "devbox", "taker");
  await archive("taken-over", true);
  await holds("devbox", "taker", "taken-over");
  const first = await push("Pushed for the taker", "taken-over.txt");
  await pass();
  expect(await recorded(own.repoKey)).toEqual([first]);
  expect(await heard("taker")).toEqual([expect.stringContaining(first.slice(0, 7))]);

  await archive("taken-over", false);
  await archive("taker", true);
  asks.length = 0;
  await push("Pushed for nobody", "taken-over.txt");
  await pass();
  expect(asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote")).toEqual([]);
  expect(await recorded(own.repoKey)).toEqual([first]);
  await onlyShop();
});

test("a repo on fleetd's own computers that fleetd's GitHub App doesn't reach: said once, and tried once an hour; so is that one on another host isn't read", async () => {
  const github = onGitHub(["web"]);
  try {
    const own = await hosted("apart", "apart");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const lines = await logged(async () => {
      for (let i = 0; i < 5; i++) await github.scan(own);
    });
    expect(lines).toEqual(["landings: the base was not read project=apart: no_app"]);
    expect(await heard("apart")).toEqual(["fleetd can't see what lands on main of github.com/acme/apart: fleetd's GitHub App doesn't reach the repo. Merges and pushes made outside fleetd stay unseen until it does: add the repo to the App's installation on GitHub."]);
    clock.at += 3_600_000;
    expect(await logged(() => github.scan(own))).toHaveLength(1);
    expect(await heard("apart")).toHaveLength(1);

    for (const [name, host] of [["cafe-hosted", "git.cafe"], ["cursor-hosted", "origin.cursor.com"]] as const) {
      await hosted(name, name);
      const other = { repoKey: `${host}/acme/${name}`, base: "main" };
      await db.admin`update work_projects set repo_key = ${other.repoKey} where team_id = ${a.id} and project_id = ${name}`;
      await one.service.db.transaction(a.id, (tx) => lockScope(tx, other));
      const said = await logged(async () => {
        for (let i = 0; i < 5; i++) await github.scan(other);
      });
      expect(said).toEqual([`landings: the base was not read project=${name}: not_read`]);
      clock.at += 3_600_000;
      expect(await logged(() => github.scan(other))).toHaveLength(1);
      expect(await heard(name)).toEqual([`fleetd can't see what lands on main of ${other.repoKey}: fleetd reads the branch itself only on GitHub, or from a checkout on a computer of yours. Merges and pushes made outside fleetd stay unseen until a bot on a computer of yours works in the repo too.`]);
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

/** What a folder has checked out or recorded, and what the node, which can't ask the host, then takes for its default branch. */
const FOLDERS: [name: string, set: (root: string) => void, node: string | undefined][] = [
  ["main", () => {}, "main"],
  ["topic", (root) => (forget(root), git(root, "switch", "--quiet", "-c", "topic")), "topic"],
  ["detached", (root) => (forget(root), git(root, "switch", "--quiet", "--detach")), undefined],
  ["no-head", (root) => forget(root), "main"],
  ["old-head", (root) => git(root, "remote", "set-head", "origin", "topic"), "topic"],
];
/** Nothing recorded of the remote's HEAD, as after its origin was removed and added again. */
const forget = (root: string) => git(root, "remote", "set-head", "origin", "--delete");

/** The repo's watches: the base each is of, and where it is. */
const watches = (repo: string) => db.admin<{ base: string; last_sha: string }[]>`select base, last_sha from landing_watch where team_id = ${a.id} and repo_key = ${repo}`;
/** Only the project the machine began with: each pass reads every folder there, so those of tests done would slow the next. */
async function onlyShop(): Promise<void> {
  for (const table of ["work_projects", "repos", "projects"]) await db.admin.unsafe(`delete from ${table} where team_id = $1 and project_id <> 'shop'`, [a.id]);
}
/** The machine's folders read again. */
async function rebind(): Promise<void> {
  await one.service.db.transaction(a.id, (tx) => queueBind(tx, "devbox"));
  await settle();
}

type Branch = "main" | "topic";
/** A pass over the folder, `after` minutes (one) and what changed since the last: the base it is then bound to, and how often the host was asked. */
type Step = { after?: number; host?: Branch; link?: "answers" | "down" | "not connected"; folder?: Branch | "none"; again?: true; base: Branch; asked: 0 | 1 };
/**
 * Every case of a folder's base on GitCafe and Origin: whether the host can be asked, whether the folder's origin/HEAD
 * says the same, and the host's default changing later, with an outage at each point. A row begins with a folder never
 * seen, the host answering that its default is main, and the folder saying the same.
 */
const CASES: [name: string, ...Step[]][] = [
  // Seen for the first time.
  ["first seen, the folder agrees", { base: "main", asked: 1 }, { base: "main", asked: 0 }],
  ["first seen, the folder says another", { folder: "topic", base: "main", asked: 1 }],
  ["first seen, the folder says none", { folder: "none", base: "main", asked: 1 }, { base: "main", asked: 0 }],
  ["first seen in an outage, the folder agrees", { link: "down", base: "main", asked: 1 }, { base: "main", asked: 1 }, { link: "answers", base: "main", asked: 1 }, { base: "main", asked: 0 }],
  ["first seen in an outage, the folder says another", { link: "down", folder: "topic", base: "topic", asked: 1 }, { base: "topic", asked: 1 }, { link: "answers", base: "main", asked: 1 }],
  ["first seen in an outage, the folder says none", { link: "down", folder: "none", base: "main", asked: 1 }, { link: "answers", base: "main", asked: 1 }],
  ["first seen in an outage, in which the host's default changes", { link: "down", base: "main", asked: 1 }, { host: "topic", base: "main", asked: 1 }, { link: "answers", base: "topic", asked: 1 }],
  ["first seen in an outage, in which the folder changes its word", { link: "down", folder: "topic", base: "topic", asked: 1 }, { folder: "main", base: "topic", asked: 1 }, { link: "answers", base: "main", asked: 1 }],
  ["first seen with the host not connected: the folder's word, until it is", { link: "not connected", folder: "topic", base: "topic", asked: 0 }, { folder: "main", base: "main", asked: 0 }, { folder: "topic", base: "topic", asked: 0 }, { link: "answers", base: "main", asked: 1 }],
  // Named by the host, whose default stays.
  ["named by the host, the folder agrees: asked again after an hour", { base: "main", asked: 1 }, { after: 58, base: "main", asked: 0 }, { after: 2, base: "main", asked: 1 }, { after: 58, base: "main", asked: 0 }, { after: 2, base: "main", asked: 1 }],
  ["named by the host, the folder says another: asked at every pass", { folder: "topic", base: "main", asked: 1 }, { base: "main", asked: 1 }, { after: 61, base: "main", asked: 1 }],
  ["named by the host, the folder changes its word", { base: "main", asked: 1 }, { folder: "topic", base: "main", asked: 1 }, { folder: "none", base: "main", asked: 1 }, { base: "main", asked: 0 }],
  ["named by the host, then an outage longer than an hour", { base: "main", asked: 1 }, { link: "down", base: "main", asked: 0 }, { after: 61, base: "main", asked: 1 }, { base: "main", asked: 1 }, { link: "answers", base: "main", asked: 1 }, { base: "main", asked: 0 }],
  ["named by the host, then an outage in which the folder says another", { base: "main", asked: 1 }, { link: "down", folder: "topic", base: "main", asked: 1 }, { after: 61, base: "main", asked: 1 }, { link: "answers", base: "main", asked: 1 }],
  ["named by the host against the folder, then no longer connected: it stays until the folder changes its word", { folder: "topic", base: "main", asked: 1 }, { link: "not connected", after: 61, base: "main", asked: 0 }, { folder: "main", base: "main", asked: 0 }, { folder: "none", base: "main", asked: 0 }, { link: "answers", base: "main", asked: 1 }],
  // Named by the host, whose default changes later.
  ["the host's default changes, the folder still says the old one: seen within the hour", { base: "main", asked: 1 }, { host: "topic", base: "main", asked: 0 }, { after: 60, base: "topic", asked: 1 }, { base: "topic", asked: 1 }],
  ["the host's default changes, the folder says none: seen within the hour", { folder: "none", base: "main", asked: 1 }, { host: "topic", base: "main", asked: 0 }, { after: 60, base: "topic", asked: 1 }, { base: "topic", asked: 0 }],
  ["the host's default changes and the folder follows: seen at the next pass", { base: "main", asked: 1 }, { host: "topic", folder: "topic", base: "topic", asked: 1 }, { base: "topic", asked: 0 }],
  ["the host's default changes to what the folder said all along: seen at the next pass", { folder: "topic", base: "main", asked: 1 }, { host: "topic", base: "topic", asked: 1 }, { base: "topic", asked: 0 }],
  ["the host's default changes and changes back", { base: "main", asked: 1 }, { host: "topic", after: 60, base: "topic", asked: 1 }, { host: "main", base: "main", asked: 1 }, { base: "main", asked: 0 }],
  ["the host's default changes just before an outage", { base: "main", asked: 1 }, { host: "topic", link: "down", base: "main", asked: 0 }, { after: 60, base: "main", asked: 1 }, { link: "answers", base: "topic", asked: 1 }],
  ["the host's default changes and the folder follows, both in an outage", { base: "main", asked: 1 }, { link: "down", base: "main", asked: 0 }, { host: "topic", folder: "topic", base: "main", asked: 1 }, { link: "answers", base: "topic", asked: 1 }, { base: "topic", asked: 0 }],
  ["the host's default changes in an outage shorter than the hour: seen within the hour", { base: "main", asked: 1 }, { link: "down", host: "topic", after: 20, base: "main", asked: 0 }, { link: "answers", after: 20, base: "main", asked: 0 }, { after: 20, base: "topic", asked: 1 }],
  ["the host's default changes, then an outage once it was seen", { base: "main", asked: 1 }, { host: "topic", after: 60, base: "topic", asked: 1 }, { link: "down", base: "topic", asked: 1 }, { after: 61, base: "topic", asked: 1 }, { link: "answers", base: "topic", asked: 1 }],
  ["the host's default changes while it isn't connected: the folder's new word, then the host's", { base: "main", asked: 1 }, { link: "not connected", host: "topic", base: "main", asked: 0 }, { folder: "topic", base: "topic", asked: 0 }, { link: "answers", base: "topic", asked: 1 }],
  ["the host's default changes while it isn't connected, unknown to the folder: seen within the hour", { base: "main", asked: 1 }, { link: "not connected", host: "topic", base: "main", asked: 0 }, { link: "answers", after: 60, base: "topic", asked: 1 }],
  // The folder added again.
  ["added again: the host is asked at the next pass", { folder: "none", base: "main", asked: 1 }, { host: "topic", base: "main", asked: 0 }, { again: true, base: "topic", asked: 1 }],
  ["added again with the host not connected: what the host said stays", { folder: "topic", base: "main", asked: 1 }, { link: "not connected", again: true, base: "main", asked: 0 }, { link: "answers", base: "main", asked: 1 }],
];
/** The branch's scan, run now. */
async function scanned(repo: string, base: string): Promise<void> {
  await one.service.db.transaction(a.id, (tx) => queueScan(tx, { repoKey: repo, base }));
  await settle();
}
/** A commit pushed to the branch outside fleetd. */
function outside(branch: Branch): string {
  git(mine, "fetch", "--quiet", "origin");
  const sha = git(mine, "commit-tree", `${git(origin, "rev-parse", "main")}^{tree}`, "-p", git(origin, "rev-parse", branch), "-m", `Outside, to ${branch}`);
  git(mine, "push", "--quiet", "origin", `${sha}:refs/heads/${branch}`);
  if (branch === "main") git(mine, "reset", "--quiet", "--hard", sha);
  return sha;
}

for (const [host, key] of [["GitCafe", "git.cafe"], ["Origin", "origin.cursor.com"]] as const) {
  for (const [folder, set, node] of FOLDERS) {
    for (const tipRead of [true, false]) {
      test(`a private ${host} repo added from a folder (${folder}) follows the host's main${tipRead ? ": a push right after is told" : ", its commit unread: the add says so, and what follows the first read is told"}`, async () => {
        await onlyShop();
        const at = connected();
        git(origin, "branch", "--force", "topic", "main");
        const { repo, root } = checkoutOf(`${host}-${folder}${tipRead ? "" : "-unread"}`.toLowerCase(), key);
        set(root);
        at.down = !tipRead;
        const { added, says } = await add({ path: root });
        expect(facts.get(root)?.defaultBranch).toBe(node);
        expect(says.startsWith(`${host} couldn't be read just now`)).toBe(!tipRead);
        const start = git(origin, "rev-parse", "main");
        expect([...(await watches(repo))]).toEqual(tipRead ? [{ base: "main", last_sha: start }] : []);
        const project = { machineId: "devbox", projectId: added.projectId! };
        const bound = () => one.service.db.transaction(a.id, (tx) => scopeOf(tx, project));
        expect(await bound()).toEqual({ repoKey: repo, base: "main" });
        // The folder read again, by the bind of every pass, while the host answers or not: still main.
        const after = await push(`After ${folder}`, `${folder}.txt`);
        await rebind();
        expect(await bound()).toEqual({ repoKey: repo, base: "main" });
        at.rest = true;
        at.down = false;
        await rebind();
        expect(await bound()).toEqual({ repoKey: repo, base: "main" });
        expect(await told(repo)).toEqual(tipRead ? [after] : []);
        const next = await push(`Next ${folder}`, `${folder}.txt`);
        expect(await told(repo)).toEqual(tipRead ? [after, next] : [next]);
        expect((await watches(repo)).map((w) => w.base)).toEqual(["main"]);
      });
    }
  }

  test(`a bot's folder that gets its private ${host} origin later: the host's default branch is its base, the folder's own only while the host can't be read`, async () => {
    await onlyShop();
    const at = connected();
    git(origin, "branch", "--force", "topic", "main");
    const later = async (name: string, set: (root: string) => void) => {
      const { repo, root } = checkoutOf(name, key);
      set(root);
      await project(db, a.id, "devbox", name);
      await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${name}`;
      await rebind();
      return { repo, bound: () => one.service.db.transaction(a.id, (tx) => scopeOf(tx, { machineId: "devbox", projectId: name })) };
    };
    for (const [folder, set] of FOLDERS) {
      const { repo, bound } = await later(`later-${folder}-${host}`.toLowerCase(), set);
      expect(await bound()).toEqual({ repoKey: repo, base: "main" });
      expect([...(await watches(repo))]).toEqual([{ base: "main", last_sha: git(origin, "rev-parse", "main") }]);
    }
    // Seen first while the host is down: the folder's word serves meanwhile, and the host's replaces it once it answers.
    at.down = true;
    for (const [folder, set, node] of FOLDERS) {
      const { repo, bound } = await later(`later-down-${folder}-${host}`.toLowerCase(), set);
      const guess = folder === "old-head" ? node : "main";
      expect(await bound()).toEqual({ repoKey: repo, base: guess! });
      await rebind();
      expect(await bound()).toEqual({ repoKey: repo, base: guess! });
      at.down = false;
      at.rest = true;
      await rebind();
      expect(await bound()).toEqual({ repoKey: repo, base: "main" });
      expect(await watches(repo)).toContainEqual({ base: "main", last_sha: git(origin, "rev-parse", "main") });
      const after = await push(`After the outage ${folder}`, `later-${folder}-${key}.txt`);
      expect(await told(repo)).toEqual([after]);
      at.down = true;
      await rebind();
      expect(await bound()).toEqual({ repoKey: repo, base: "main" });
    }
  });

  test(`a private ${host} repo bound before ${host} was connected follows the host's main once it is, and a folder added again keeps the base saved`, async () => {
    await onlyShop();
    const at = connected();
    at.rest = true;
    git(origin, "branch", "--force", "topic", "main");
    const { repo, root } = checkoutOf(`${host}-unconnected`.toLowerCase(), key);
    git(root, "remote", "set-head", "origin", "topic");
    at.connected = false;
    const { added } = await add({ path: root });
    const bound = () => one.service.db.transaction(a.id, (tx) => scopeOf(tx, { machineId: "devbox", projectId: added.projectId! }));
    expect(await bound()).toEqual({ repoKey: repo, base: "topic" });
    await rebind();
    expect(await bound()).toEqual({ repoKey: repo, base: "topic" });
    at.connected = true;
    await rebind();
    expect(await bound()).toEqual({ repoKey: repo, base: "main" });
    const after = await push("After the host was connected", `unconnected-${key}.txt`);
    expect(await told(repo)).toEqual([after]);
    // The host held or gone again: what the folder says never replaces what the host said.
    at.connected = false;
    await add({ path: root });
    expect(await bound()).toEqual({ repoKey: repo, base: "main" });
  });

  for (const [name, ...steps] of CASES)
    test(`the base of a private ${host} repo: ${name}`, async () => {
      await onlyShop();
      const at = connected();
      at.rest = true;
      git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
      git(origin, "branch", "--force", "topic", "main");
      // The team's own pass comes due by the real clock: one within a step would bind the folder again, and ask twice.
      await db.admin`update jobs set due_at = now() + interval '1 day' where team_id = ${a.id} and kind = 'tasks.landings'`;
      try {
        const id = `case-${CASES.findIndex((c) => c[0] === name)}-${host}`.toLowerCase();
        const { repo, root } = checkoutOf(id, key);
        await project(db, a.id, "devbox", id);
        await db.admin`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${root}::text)) where team_id = ${a.id} and project_id = ${id}`;
        const bound = () => one.service.db.transaction(a.id, (tx) => scopeOf(tx, { machineId: "devbox", projectId: id }));
        let base = "";
        for (const [n, step] of steps.entries()) {
          clock.at += (step.after ?? 1) * 60_000;
          if (step.host) git(origin, "symbolic-ref", "HEAD", `refs/heads/${step.host}`);
          if (step.link) [at.down, at.connected] = [step.link === "down", step.link !== "not connected"];
          if (step.folder === "none") forget(root);
          else if (step.folder) git(root, "remote", "set-head", "origin", step.folder);
          if (step.again) {
            expect((await add({ path: root })).added.projectId).toBe(id);
            expect((await bound())?.base).toBe(base);
          }
          at.asked.length = 0;
          await rebind();
          base = step.base;
          expect({ step: n + 1, ...(await bound()), asked: at.asked.length }).toEqual({ step: n + 1, repoKey: repo, base, asked: step.asked });
        }
        // What the bot is then told of: a push to that branch, and to no other.
        await scanned(repo, base);
        const pushes = { main: outside("main"), topic: outside("topic") };
        await scanned(repo, base);
        expect((await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repo}`).map((l) => l.sha)).toEqual([pushes[base as Branch]]);
        expect([...at.reaches].filter((reach) => reach !== "background")).toEqual([]);
      } finally {
        git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
      }
    });

  test(`${host} moves the default back to main`, async () => {
    await onlyShop();
    const at = connected();
    at.rest = true;
    git(origin, "branch", "--force", "topic", "main");
    const { root, repo } = checkoutOf(`default-back-${host}`.toLowerCase(), key);
    git(origin, "symbolic-ref", "HEAD", "refs/heads/topic");
    try {
      const { added } = await add({ path: root });
      const bound = () => one.service.db.transaction(a.id, (tx) => scopeOf(tx, { machineId: "devbox", projectId: added.projectId! }));
      const pass = async () => {
        await rebind();
        await scanned(repo, (await bound())!.base);
      };
      await pass();
      expect((await bound())?.base).toBe("topic");
      git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
      git(root, "remote", "set-head", "origin", "-a");
      await pass();
      const sha = await push("on new default", `on-new-${key}.txt`);
      await pass();
      expect((await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repo}`).map((l) => l.sha)).toEqual([sha]);
    } finally {
      git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
    }
  });
}

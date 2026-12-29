// The landing scanner and the bind loop over the real machine link, against two instances: the machine's socket is on
// the first, and its git commands are answered by fleetd's own `runCmdCheck` on a real checkout, as a node
// answers them. A commit pushed outside fleetd ends its claim once, whichever instance scans; a scan whose instance
// dies part way runs again and ends nothing twice; a machine away is skipped and read again once it links; another
// team with a repo of the same name sees none of it.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Claim, ProjectAddOutput } from "fleetd/contracts";
import type { Frame } from "fleetd/fakes/node";
import type { MergedPull } from "fleetd/hub/work/landing_rules";
import { isoMs } from "fleetd/hub/store/time";
import { CAP_GIT_HOSTS, CAP_REPOS, type CmdCheck } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { RepoFacts, SessionCall } from "fleetd/shared/sessions";
import { runCmdCheck } from "../../../fleetd/src/node/cmd/index.ts";
import { inspect as inspectFolder } from "../../../fleetd/src/node/repos/index.ts";
import type { Deps } from "../../src/github/app.ts";
import { appBase, type Push } from "../../src/github/base_reads.ts";
import type { Instance } from "../../src/instance.ts";
import { access, type HostClient } from "../../src/hosts/index.ts";
import { scopeOf } from "../../src/projects/store.ts";
import { check } from "../../src/tasks/work/follow.ts";
import { queueBind, scanJob } from "../../src/tasks/work/landings.ts";
import { LINKED, type WorkNode } from "../../src/tasks/work/seams.ts";
import { queueScan } from "../../src/tasks/work/store.ts";
import { bound as installed, standIn } from "../github/standin.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { key, mcpClient, project, type TestDb, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam } from "../link/fixtures.ts";
import { testEnv } from "../env.ts";
import { type Answer, type Machine, online } from "./machine.ts";

export type Client = Awaited<ReturnType<typeof mcpClient>>;

export let db: TestDb;
export let one: Instance;
export let two: Instance;
export let a: TestTeam;
export let b: TestTeam;
export let agent: Client;
export let ada: Client;
export let bea: Client;
let machine: Machine;
export let dir: string;
/** The bare repo every checkout's origin is, the project's checkout, and a person's own clone that pushes. */
export let origin: string;
export let checkout: string;
export let mine: string;
export let scope: { repoKey: string; base: string };

export const git = (cwd: string, ...args: string[]): string => gitAt(undefined, cwd, ...args);

/** git run at a time, for the commit it dates. */
export function gitAt(ms: number | undefined, cwd: string, ...args: string[]): string {
  const date = ms === undefined ? {} : { GIT_COMMITTER_DATE: `@${Math.floor(ms / 1000)} +0000` };
  const run = Bun.spawnSync(["git", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: { ...testEnv(), GIT_CONFIG_GLOBAL: "/dev/null", ...date },
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

/** Each push to origin's main by the tests, newest first, as GitHub's history of a branch has it. */
export const pushes: Push[] = [];
/** Pushes the person's own main, over what is there with `force`. */
export function pushMain(...force: ["--force"] | []): void {
  const before = git(origin, "rev-parse", "main");
  git(mine, "push", "--quiet", ...force, "origin", "main");
  pushes.unshift({ before, after: git(mine, "rev-parse", "HEAD"), timestamp: isoMs(clock.at), activity_type: force.length ? "force_push" : "push" });
}

/** A commit pushed to origin's main from the person's own clone, outside fleetd: its sha. `ms`: when it was made. */
export async function push(subject: string, file: string, ms?: number): Promise<string> {
  git(mine, "pull", "--quiet", "--ff-only");
  await Bun.write(join(mine, file), subject);
  git(mine, "add", file);
  gitAt(ms, mine, "commit", "--quiet", "-m", subject);
  pushMain();
  return git(mine, "rev-parse", "HEAD");
}

/** Commits whose `git show` answer waits on the test, by sha: each holds the first `show` of it. */
export const held = new Map<string, Promise<void>>();

/** Checkouts of a private repo on a machine with no login for its host: git there reaches it only with the token it is given. */
export const privately = new Set<string>();

/** Each git command the machine was asked, with the token it came with. */
export const asks: { cwd: string; git: string; token?: string }[] = [];

/** What the node read of each folder (`inspected`), by path. */
const facts = new Map<string, RepoFacts>();

/** The folder read by the node's own code, on a machine with no login for its private repo: git there can't ask the host. */
export async function inspected(root: string): Promise<RepoFacts> {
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

export const claims = (t: TestTeam) => db.admin<{ state: string; data: Claim }[]>`select state, data from work_claims where team_id = ${t.id} order by n`;
export const stateOf = async (t: TestTeam, claimId: string) => (await claims(t)).find((c) => c.data.claimId === claimId)?.state;

/** The machine's instance lives on, however long the file has run: a test's instances don't say so themselves. */
const alive = () => db.admin`update instances set seen_at = now()`;

/**
 * Runs both instances' due jobs, round after round, until none of the tasks area's is due; a bind or scan queued for
 * later (a machine's link settling) is due now.
 */
export async function settle(): Promise<void> {
  await alive();
  for (let i = 0; i < 30; i++) {
    await db.admin`update jobs set due_at = now() where kind in ('tasks.bind', 'tasks.scan') and due_at > now() and leased_until is null`;
    const ran = (await Promise.all([one.jobs(), two.jobs()])).reduce((sum, n) => sum + n, 0);
    const [due] = await db.admin`select 1 from jobs where due_at <= now() and (leased_until is null or leased_until < now()) and kind like 'tasks.%' limit 1`;
    if (ran === 0 && !due) return;
  }
  throw new Error("the jobs never settled");
}

export function setup() {
  beforeAll(async () => {
    pushes.length = asks.length = 0;
    held.clear();
    privately.clear();
    facts.clear();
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
}

/**
 * GitCafe and Origin connected, with no token left for the background's reads until `rest`, and their API answering
 * what the bare repo has unless `down`, or nothing while not `connected`: what `project_add`, the binds and the scans
 * meet. `asked`: each ask for a default branch; `reaches`: whose share of the host's tokens those took.
 */
export function connected(): { rest: boolean; down: boolean; connected: boolean; asked: string[]; reaches: Set<string> } {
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
export function checkoutOf(name: string, host = "git.cafe"): { repo: string; root: string } {
  const repo = `${host}/acme/${name}`;
  const root = join(dir, name);
  git(dir, "clone", "--quiet", origin, root);
  pointAt(root, repo);
  return { repo, root };
}
export function pointAt(root: string, repo: string): void {
  git(root, "config", "remote.origin.url", `https://${repo}.git`);
  git(root, "config", `url.${origin}.insteadOf`, `https://${repo}.git`);
}

/** The commits told of the repo once it was scanned, in the order they landed. */
export async function told(repo: string): Promise<string[]> {
  await one.service.db.transaction(a.id, (tx) => queueScan(tx, { repoKey: repo, base: "main" }));
  await settle();
  const shas = new Set((await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repo}`).map((l) => l.sha));
  return git(origin, "rev-list", "--reverse", "main").split("\n").filter((sha) => shas.has(sha));
}

type Added = ProjectAddOutput & { refused?: unknown };
/** `project_add` by a person, and what it said the repo's lead needs. */
export async function add(input: { path?: string; url?: string; dest?: string }): Promise<{ added: Added; says: string }> {
  await alive();
  if (input.path !== undefined) await inspected(input.path);
  const added = await ada.call<Added>("project_add", { machineId: "devbox", intro: false, ...input });
  expect(added.refused).toBeUndefined();
  return { added, says: added.inspect?.leadNeeds ?? "" };
}

/** The repo of a bot on its own: a checkout under the machine's root whose origin is the test's, bound to its scope as a pass binds it. */
export async function bot(name: string, repo = name): Promise<{ root: string; scope: { repoKey: string; base: string } }> {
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
export async function pass(): Promise<void> {
  await db.admin`update jobs set due_at = now() where team_id = ${a.id} and kind = 'tasks.landings'`;
  await settle();
}
/** What the bot's lead was told of its base, oldest first, delivered since or not. */
export const heard = async (name: string) =>
  (await db.admin<{ text: string }[]>`select text from heard where project_id = ${name} order by n`).map((row) => row.text);
/** The commits recorded on the repo's base so far, in the order they landed. */
export async function recorded(repoKey: string): Promise<string[]> {
  const shas = new Set((await db.admin<{ sha: string }[]>`select sha from landings where team_id = ${a.id} and repo_key = ${repoKey}`).map((l) => l.sha));
  return git(origin, "rev-list", "--reverse", "main").split("\n").filter((sha) => shas.has(sha));
}
/** What the scanner wrote in the log while `work` ran. */
export async function logged(work: () => Promise<void>): Promise<string[]> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await work();
    return warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("landings:"));
  } finally {
    warn.mockRestore();
  }
}
export const archive = (name: string, archived: boolean, machineId = "devbox") =>
  db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a.id}, ${machineId}, ${name}, ${archived ? clock.at : null})
    on conflict (team_id, machine_id, project_id) do update set archived_ms = excluded.archived_ms`;

/** Each suite that scans GitHub has its own installation, even when run alone. */
export function installGitHub() {
  beforeAll(async () => {
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a.id}, 'p_owner000', 'Ada', 'owner', ${NOW}) on conflict do nothing`;
    await installed(db.admin, a.id, { id: 11, account: "acme" }, "p_owner000");
    // The branch already had a push before the first outage. Its history reaches back past the watch.
    await push("Before the first scan", "initial.txt", clock.at);
    clock.at += 60_000;
  });
}

/** The repo `github.com/acme/<name>` on GitHub, read from the test's own origin as GitHub answers it, and what was asked. */
export function onGitHub(names: string[]) {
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
  // Read the page and its changed paths in one git process. The scanner still requests
  // every commit separately, but the stand-in already has the immutable reply for its SHA.
  const read = (shas: string[]) => {
    if (!shas.length) return [];
    const format = "--format=format:%x00%x00%H%n%P%n%ae%n%aI%n%cI%n%B%x00";
    const page = git(origin, "show", "--no-walk=unsorted", "--name-only", "-m", "--first-parent", format, ...shas);
    return page.split("\0\0").slice(1).map((entry) => {
      const [header, paths] = entry.split("\0");
      const [sha, parents, email, authored, committed, ...message] = header!.split("\n");
      const files = paths!.trim().split("\n").map((filename) => ({ filename }));
      return { sha: sha!, parents: parents!.split(" ").filter(Boolean).map((p) => ({ sha: p })), commit: { message: message.join("\n").trim(), author: { email, date: authored }, committer: { date: committed } }, files };
    });
  };
  const details = new Map<string, ReturnType<typeof read>[number]>();
  const said = (shas: string[]) => read(shas).map((detail) => {
    details.set(detail.sha, detail);
    const { files, ...summary } = detail;
    return summary;
  });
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
      return Response.json({ merge_base_commit: { sha: git(origin, "merge-base", range[1]!, range[2]!) }, total_commits: all.length, commits: said(all.slice((page - 1) * 100, page * 100)) });
    }
    const one = /^commits\/([0-9a-f]{40})$/.exec(path);
    if (one) return Response.json(details.get(one[1]!) ?? read([one[1]!])[0]);
    const page = Number(url.searchParams.get("page") ?? 1);
    if (path === "commits") return Response.json(said(git(origin, "rev-list", "--topo-order", `--since=${url.searchParams.get("since")}`, url.searchParams.get("sha")!).split("\n").filter(Boolean).slice((page - 1) * 100, page * 100)));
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
export async function hosted(name: string, repo: string): Promise<{ repoKey: string; base: string }> {
  await project(db, a.id, RUNNER_ID, name);
  await db.admin`insert into work_projects (team_id, machine_id, project_id, repo_key, base, updated_ms) values (${a.id}, ${RUNNER_ID}, ${name}, ${`github.com/acme/${repo}`}, 'main', 0)`;
  return { repoKey: `github.com/acme/${repo}`, base: "main" };
}

/** A branch merged by hand on the person's own computer, two days before it is pushed: the merge's sha. */
export function oldMerge(name: string, subject = `Merge branch '${name}'`): string {
  const made = clock.at - 2 * 86_400_000;
  git(mine, "switch", "--quiet", "-c", name);
  gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", `Work on ${name}`);
  git(mine, "switch", "--quiet", "main");
  gitAt(made, mine, "merge", "--quiet", "--no-ff", "-m", subject, name);
  pushMain();
  return git(mine, "rev-parse", "HEAD");
}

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
export const watches = (repo: string) => db.admin<{ base: string; last_sha: string }[]>`select base, last_sha from landing_watch where team_id = ${a.id} and repo_key = ${repo}`;
/** Only the project the machine began with: each pass reads every folder there, so those of tests done would slow the next. */
export async function onlyShop(): Promise<void> {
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

export function privateRepo(host: "GitCafe" | "Origin", key: string) {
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
}

export function privateBases(host: "GitCafe" | "Origin", key: string) {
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

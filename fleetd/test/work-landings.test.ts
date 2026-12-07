// The landing scanner against real git (landings.rs' own tests): an
// origin, a person's clone of it, and checkouts for projects under $TMPDIR, with every commit dated from the hub's clock.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { events } from "../src/hub/store/events.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { changeRecords } from "../src/hub/train/index.ts";
import type { MergedPull } from "../src/hub/train/github.ts";
import { type NewClaim, work } from "../src/hub/work/index.ts";
import {
  closes,
  issueRefs,
  type Landing,
  type LandingPorts,
  landingStore,
  scan,
  wakeLine,
} from "../src/hub/work/landings.ts";
import { repoKeyOf } from "../src/hub/work/repo_key.ts";
import type { WorkScope } from "../src/hub/work/store.ts";
import type { Change, ProjectRef, Task, WorkKey } from "../src/shared/contracts.ts";
import { tempHome } from "./helpers.ts";
import { kit, project as addProject } from "./work-kit.ts";

const START_MS = 1_792_922_400_000;
const GITLAB = "git@gitlab.example.com:acme/shop.git";
const GITHUB = "https://github.com/acme/shop.git";
const AT = "2026-10-25T10:00:00.000Z";

// A test makes real repos, commits and pushes, a git process each, and the scan runs git too: a loaded machine (CI, or
// a busy devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

/** Real git in each checkout; offline machines answer nothing, and machines without a network fail ls-remote and fetch. */
class LocalGit implements LandingPorts {
  offline = new Set<string>();
  noNetwork = new Set<string>();
  pulls: MergedPull[] = [];
  commitPulls = new Map<string, MergedPull[]>();
  /** How many fetches still lose a ref-update race to another git in the checkout. */
  raced = 0;
  slept: number[] = [];

  async git(machine: string, cwd: string, args: string[]) {
    if (this.offline.has(machine)) return undefined;
    if (args[0] === "fetch" && this.raced > 0) {
      this.raced--;
      return { code: 1, out: "error: cannot lock ref 'refs/remotes/origin/main': is at 1111111 but expected 2222222\nfatal: incorrect old value provided" };
    }
    if (this.noNetwork.has(machine) && (args[0] === "ls-remote" || args[0] === "fetch")) {
      return { code: 128, out: "fatal: unable to access 'https://github.com/acme/shop.git/': Could not resolve host: github.com" };
    }
    const out = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const text = out.stdout.toString() + out.stderr.toString();
    return { code: out.exitCode, out: text.length > 2000 ? text.slice(-2000) : text };
  }

  async mergedPulls() {
    return [...this.pulls];
  }

  async mergedPullsOf(_repo: string, sha: string) {
    return this.commitPulls.get(sha) ?? [];
  }

  async sleep(ms: number) {
    this.slept.push(ms);
  }
}

const pull = (number: number, sha: string, head: string): MergedPull => ({ number, mergedAt: AT, mergeSha: sha, base: "main", head });

/** An origin, a person's clone of it, and checkouts for projects, with every commit dated from the hub's clock. */
class Repo {
  private readonly dir: string;
  private commits = 0;

  constructor(readonly remote: string) {
    const home = tempHome();
    cleanups.push(home.done);
    this.dir = home.dir;
    mkdirSync(this.origin(), { recursive: true });
    this.run(this.origin(), ["init", "-q", "--bare", "-b", "main"]);
    this.run(this.dir, ["clone", "-q", this.origin(), this.human()]);
    this.run(this.human(), ["checkout", "-q", "-b", "main"]);
    this.commit("ada@example.com", "init", [["README.md", "shop\n"]]);
    this.run(this.human(), ["push", "-q", "origin", "main"]);
  }

  path = (name: string) => join(this.dir, name);
  origin = () => this.path("origin.git");
  human = () => this.path("human");

  run(cwd: string, args: string[], email = "t@example.com"): string {
    this.commits++;
    // The repo's first commits are older than the hub's clock, so older than any watch.
    const date = `@${START_MS / 1000 - 600 + this.commits * 60} +0000`;
    const env: Record<string, string> = { ...(process.env as Record<string, string>), GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date };
    delete env.GIT_AUTHOR_NAME;
    delete env.GIT_AUTHOR_EMAIL;
    delete env.GIT_AUTHOR_DATE;
    // A cherry-pick keeps the commit's own author, as a rebase does.
    if (args[0] !== "cherry-pick") Object.assign(env, { GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date });
    const out = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", `user.email=${email}`, ...args], { cwd, env });
    if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);
    return out.stdout.toString().trim();
  }

  /** A project's checkout whose origin is `this.remote`, which git rewrites to the local origin. */
  checkout(name: string): string {
    const root = this.path(name);
    this.run(this.dir, ["clone", "-q", this.origin(), root]);
    this.run(root, ["config", "remote.origin.url", this.remote]);
    this.run(root, ["config", `url.${this.origin()}.insteadOf`, this.remote]);
    return root;
  }

  /** Commits the files on the person's current branch; returns its sha. */
  commit(email: string, message: string, files: [string, string][]): string {
    for (const [p, text] of files) {
      const file = join(this.human(), p);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    this.run(this.human(), ["add", "-A"], email);
    this.run(this.human(), ["commit", "-q", "--allow-empty", "-m", message], email);
    return this.head();
  }

  head = () => this.run(this.human(), ["rev-parse", "HEAD"]);
  push = () => this.run(this.human(), ["push", "-q", "-f", "origin", "main"]);
  git = (args: string[]) => this.run(this.human(), args, "ada@example.com");
}

function rig() {
  const k = kit(START_MS);
  const woken: ProjectRef[] = [];
  const told: string[] = [];
  leadWakes(k.hub).trigger = (r: ProjectRef, t: Trigger) => {
    woken.push(r);
    told.push(t.text);
  };
  const pending = (r: ProjectRef) => woken.some((w) => w.machineId === r.machineId && w.projectId === r.projectId);
  return { ...k, woken, told, pending };
}

const project = (hub: Hub, machineId: string, projectId: string, root: string, at = AT): ProjectRef => {
  addProject(hub, { machineId, projectId }, { workspaceRoot: root, lastActivityAt: at });
  return { machineId, projectId };
};

const scope = (remote: string): WorkScope => ({ repoKey: repoKeyOf(remote)!, base: "main" });

function claim(hub: Hub, s: WorkScope, title: string, email: string, keys: WorkKey[] = [], branch?: string): string {
  const input: NewClaim = {
    scope: s,
    owner: { kind: "human_session", keyId: "k7", label: "laptop" },
    title,
    keys,
    ...(branch !== undefined ? { branch } : {}),
    paths: ["app/theme.ts"],
    authorEmail: email,
  };
  return work(hub).claim(input).claimId;
}

const state = (hub: Hub, id: string) => work(hub).get(id)!.state;
const landings = (hub: Hub, s: WorkScope) => work(hub).landings(s, 0, 100).reverse();

function task(hub: Hub, r: ProjectRef, branch: string): Task {
  return TaskRecords.create(hub.db.conn, {
    taskId: "T1",
    projectRef: r,
    workstreamId: "W1",
    title: "checkout totals",
    kind: "write",
    prompt: "do it",
    state: "running",
    attempt: 1,
    createdAt: AT,
    branch,
  } as Task);
}

function change(hub: Hub, r: ProjectRef, pr: number, state: string, merged?: string): Change {
  return changeRecords(hub).create({
    changeId: "X1",
    projectRef: r,
    repo: "acme/shop",
    prNumber: pr,
    prUrl: `https://github.com/acme/shop/pull/${pr}`,
    branch: `fleetd/T9-pr-${pr}`,
    workstreamId: "W1",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    state,
    ...(merged !== undefined ? { mergedSha: merged } : {}),
    reviews: [],
    createdAt: AT,
    updatedAt: AT,
  } as unknown as Change);
}

test("a direct push on a GitLab repo is recorded and ends its author's claim", async () => {
  const { hub, pending } = rig();
  const repo = new Repo(GITLAB);
  const shop = project(hub, "devbox", "shop", repo.checkout("shop"));
  const git = new LocalGit();
  const s = scope(GITLAB);
  // The first scan records the project's repo and base, and starts the watch: what was there is not a landing.
  await scan(hub, git);
  expect(work(hub).scopeOf(shop)).toEqual(s);
  expect(work(hub).watch(s)?.lastSha).toBe(repo.head());
  expect(landings(hub, s)).toEqual([]);
  const mine = claim(hub, s, "dark mode toggle in settings", "ada@example.com");
  const theirs = claim(hub, s, "dark mode toggle in settings", "sam@example.com");
  const unrelated = claim(hub, s, "checkout totals", "ada@example.com");
  const sha = repo.commit("Ada@Example.com", "feat(app): dark mode toggle for settings", [["app/theme.ts", "dark\n"]]);
  repo.push();
  await scan(hub, git);
  const all = landings(hub, s);
  expect(all.length).toBe(1);
  const landing = all[0]!;
  expect([landing.sha, landing.route, landing.prNumber, landing.authorEmail, landing.paths, landing.claimIds]).toEqual([
    sha,
    "direct_push",
    undefined,
    "Ada@Example.com",
    ["app/theme.ts"],
    [mine],
  ]);
  const ended = work(hub).get(mine)!;
  expect([ended.state, ended.end?.landing, state(hub, theirs), state(hub, unrelated)]).toEqual(["landed", sha, "active", "active"]);
  const landed = (await events(hub).wait({ cursor: 0, types: ["work.landed"], timeoutSec: 0 })).events.map((e) => e.data);
  expect(landed).toEqual([
    { repoKey: "gitlab.example.com/acme/shop", base: "main", sha, route: "direct_push", subject: "feat(app): dark mode toggle for settings", claimIds: [mine] },
  ]);
  expect(pending(shop)).toBe(true);
  expect(wakeLine(landing)).toBe(`${sha.slice(0, 7)} "feat(app): dark mode toggle for settings" was pushed straight to main by Ada@Example.com; it ended claim ${mine}.`);
  expect(landingStore(hub.db.conn).outside(s, 0, 5).map((l) => l.covers)).toEqual([[mine]]);
  await scan(hub, git);
  expect(landings(hub, s).length).toBe(1);
});

test("a GitHub squash merge takes its branch from GitHub and links the task", async () => {
  const { hub } = rig();
  const repo = new Repo(GITHUB);
  const shop = project(hub, "devbox", "shop", repo.checkout("shop"));
  const git = new LocalGit();
  const s = scope(GITHUB);
  await scan(hub, git);
  const t = task(hub, shop, "fleetd/T1-checkout-totals");
  const held = claim(hub, s, "totals", "sam@example.com", [], "fleetd/T1-checkout-totals");
  const sha = repo.commit("ada@example.com", "feat: checkout totals (#58)", [["app/cart.ts", "1\n"]]);
  repo.push();
  git.pulls.push({ ...pull(58, sha.toUpperCase(), "fleetd/T1-checkout-totals") });
  await scan(hub, git);
  const l = landings(hub, s)[0]!;
  expect([l.route, l.prUrl, l.headBranch, l.taskId, state(hub, held)]).toEqual([
    "pr_outside",
    "https://github.com/acme/shop/pull/58",
    "fleetd/T1-checkout-totals",
    t.taskId,
    "landed",
  ]);
  expect(wakeLine(l).endsWith(`; it ended claim ${held}; it is ${t.taskId}'s work.`)).toBe(true);
  const rebased = repo.commit("ada@example.com", "checkout rounding", [["app/cart.ts", "2\n"]]);
  repo.push();
  git.pulls.push(pull(59, rebased, "ada/rounding"));
  await scan(hub, git);
  const second = landings(hub, s)[1]!;
  expect([second.route, second.prNumber]).toEqual(["pr_outside", 59]);
});

test("the train's own merge is a train landing and wakes no one; a commit waits while the train merges", async () => {
  const { hub, clock, pending } = rig();
  const repo = new Repo(GITHUB);
  const shop = project(hub, "devbox", "shop", repo.checkout("shop"));
  const git = new LocalGit();
  const s = scope(GITHUB);
  await scan(hub, git);
  const sha = repo.commit("bot@example.com", "feat: docs page (#7)", [["docs.md", "d\n"]]);
  repo.push();
  const merged = change(hub, shop, 7, "merged", sha);
  await scan(hub, git);
  const l = landings(hub, s)[0]!;
  expect([l.route, l.changeId, pending(shop)]).toEqual(["train", merged.changeId, false]);
  change(hub, shop, 8, "merging");
  const pushed = repo.commit("ada@example.com", "fix: typo", [["docs.md", "e\n"]]);
  repo.push();
  await scan(hub, git);
  expect(landings(hub, s).length).toBe(1);
  clock.ms += 11 * 60_000;
  await scan(hub, git);
  const next = landings(hub, s)[1]!;
  expect([next.sha, next.route]).toEqual([pushed, "direct_push"]);
});

test("only a closing reference on the same repo closes an issue", () => {
  expect(closes("fix: checkout total\n\nCloses SHOP-12", "SHOP-12")).toBe(true);
  expect(closes("fix: checkout total, fixes #12", "#12")).toBe(true);
  expect(closes("Resolves: #12.", "#12")).toBe(true);
  expect(closes("fix: follow-up to #12", "#12")).toBe(false);
  expect(closes("fix: checkout total (SHOP-12)", "SHOP-12")).toBe(false);
  expect(closes("fix: checkout total, closes #123", "#12")).toBe(false);
  expect(closes("closes BIGSHOP-12", "SHOP-12")).toBe(false);
  expect(issueRefs("https://github.com/acme/shop/issues/12", "github.com/acme/shop")).toEqual(["https://github.com/acme/shop/issues/12", "#12"]);
  expect(issueRefs("https://gitlab.example.com/acme/shop/-/issues/8", "gitlab.example.com/acme/shop")).toEqual([
    "https://gitlab.example.com/acme/shop/-/issues/8",
    "#8",
  ]);
  expect(issueRefs("https://github.com/acme/other/issues/12", "github.com/acme/shop")).toEqual([]);
});

test("a landing row the Rust hub wrote, its absent fields as null, reads as one the Bun hub wrote; the Bun hub writes the Rust form", () => {
  const { hub } = rig();
  const s = scope(GITHUB);
  const sha = "abcdef1".padEnd(40, "0");
  // As serde writes the Rust `Landing`: no skip_serializing_none, so every absent field is there as null.
  const rust = {
    repoKey: s.repoKey,
    base: "main",
    sha,
    at: "2026-10-25T09:59:00.000Z",
    seenAt: AT,
    route: "direct_push",
    prNumber: null,
    prUrl: null,
    headBranch: null,
    subject: "fix: x",
    authorEmail: null,
    paths: [],
    changeId: null,
    taskId: null,
    claimIds: [],
  };
  hub.db.conn
    .query("INSERT INTO landings (repo_key, base, sha, at_ms, route, pr_number, rewrite_key, data) VALUES (?, ?, ?, ?, ?, NULL, 'k', ?)")
    .run(s.repoKey, "main", sha, Date.parse(rust.at), "direct_push", JSON.stringify(rust));
  const [landed] = landingStore(hub.db.conn).outside(s, 0, 5);
  expect(landed).toEqual({ sha, atMs: Date.parse(rust.at), route: "direct_push", subject: "fix: x", covers: [] });
  work(hub).setLandings(landingStore(hub.db.conn));
  expect(work(hub).landings(s, 0, 5)[0]).toEqual({ repoKey: s.repoKey, base: "main", sha, at: rust.at, seenAt: AT, route: "direct_push", subject: "fix: x", paths: [], claimIds: [] });

  // Written by the Bun hub, a landing's row is byte for byte the Rust hub's.
  const { claimIds: _c, ...plain } = rust;
  const other = { ...plain, sha: "1234567".padEnd(40, "0"), claimIds: [] as string[] };
  const fromBun = Object.fromEntries(Object.entries(other).filter(([, v]) => v !== null)) as unknown as Landing;
  work(hub).recordLanding(fromBun, "k2", { machineId: "devbox", projectId: "shop" });
  const row = hub.db.conn.query<{ data: string }, [string]>("SELECT data FROM landings WHERE sha = ?").get(other.sha)!;
  expect(row.data).toBe(JSON.stringify(other));
});

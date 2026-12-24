// The landing scanner against real git (landings.rs' own tests): an
// origin, a person's clone of it, and checkouts for projects under $TMPDIR, with every commit dated from the hub's clock.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { leadWakes } from "../src/hub/api/leads.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { changeRecords } from "../src/hub/train/index.ts";
import { work } from "../src/hub/work/index.ts";
import { type LandingPorts, scan } from "../src/hub/work/landings.ts";
import { repoKeyOf } from "../src/hub/work/repo_key.ts";
import type { WorkScope } from "../src/hub/work/store.ts";
import type { Change, ProjectRef } from "../src/shared/contracts.ts";
import { prUrl } from "../src/shared/git_host.ts";
import { tempHome } from "./helpers.ts";
import { kit, project as addProject } from "./work-kit.ts";

const START_MS = 1_792_922_400_000;
const GITHUB = "https://github.com/acme/shop.git";
const AT = "2026-10-25T10:00:00.000Z";

// A test makes real repos, commits and pushes, a git process each, and the scan runs git too: a loaded machine (CI, or
// a busy devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

class LocalGit implements LandingPorts {
  /** Each command asked with the bot's sign-in to its repo's host: the command's name and the repo. */
  readonly signedIn: string[] = [];

  async git(_machine: string, cwd: string, args: string[], login?: { repo: string }) {
    if (login) this.signedIn.push(`${args[0]} ${login.repo}`);
    const out = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const text = out.stdout.toString() + out.stderr.toString();
    return { code: out.exitCode, out: text.length > 2000 ? text.slice(-2000) : text };
  }

  async mergedPulls() { return []; }
  async mergedPullsOf() { return []; }
  async sleep() {}
}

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
}

function rig() {
  const k = kit(START_MS);
  const woken: ProjectRef[] = [];
  leadWakes(k.hub).trigger = (project) => void woken.push(project);
  const pending = (r: ProjectRef) => woken.some((w) => w.machineId === r.machineId && w.projectId === r.projectId);
  return { ...k, pending };
}

const project = (hub: Hub, machineId: string, projectId: string, root: string, at = AT): ProjectRef => {
  addProject(hub, { machineId, projectId }, { workspaceRoot: root, lastActivityAt: at });
  return { machineId, projectId };
};

const scope = (remote: string): WorkScope => ({ repoKey: repoKeyOf(remote)!, base: "main" });

const landings = (hub: Hub, s: WorkScope) => work(hub).landings(s, 0, 100).reverse();

function change(hub: Hub, r: ProjectRef, pr: number, state: string, merged?: string, repo = "acme/shop"): Change {
  return changeRecords(hub).create({
    changeId: "X1",
    projectRef: r,
    repo,
    prNumber: pr,
    prUrl: prUrl(repo, pr),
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
  expect(git.signedIn).toEqual([]);
});

for (const [name, remote, key, web] of [
  ["GitCafe", "https://git.cafe/acme/shop", "git.cafe/acme/shop", "https://git.cafe/acme/shop"],
  ["Origin", "https://origin.cursor.com/acme/shop", "origin.cursor.com/acme/shop", "https://cursor.com/codebase/acme/shop"],
] as const) {
  test(`${name}: the base is read with the bot's own sign-in, and the train's merges are told from others'`, async () => {
    const { hub, pending } = rig();
    const repo = new Repo(remote);
    const shop = project(hub, "devbox", "shop", repo.checkout("shop"));
    const git = new LocalGit();
    await scan(hub, git);
    expect(git.signedIn).toEqual([`ls-remote ${key}`]);
    const sha = repo.commit("bot@example.com", "feat: docs page (#7)", [["docs.md", "d\n"]]);
    repo.push();
    const merged = change(hub, shop, 7, "merged", sha, key);
    await scan(hub, git);
    expect(git.signedIn.slice(1)).toEqual([`ls-remote ${key}`, `fetch ${key}`]);
    const l = landings(hub, scope(remote))[0]!;
    expect([l.route, l.changeId, l.prUrl, pending(shop)]).toEqual(["train", merged.changeId, `${web}/pull/7`, false]);
    repo.commit("ada@example.com", "fix: typo (#8)", [["docs.md", "e\n"]]);
    repo.push();
    await scan(hub, git);
    const next = landings(hub, scope(remote))[1]!;
    expect([next.route, next.prUrl, pending(shop)]).toEqual(["pr_outside", `${web}/pull/8`, true]);
  });
}

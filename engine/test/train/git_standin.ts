// A fake GitHub for the service, over a real bare repository. PR checks run on the submitted head,
// and GitHub's squash creates a different commit on main. Keep the two SHAs for the assertions.
import { checkResult } from "fleetd/fakes/train";
import { join } from "node:path";
import type { Pull, TrainGithub } from "../../src/train/host.ts";
import { GithubError } from "../../src/github/index.ts";
import { waiting } from "./standin.ts";

const ENV = {
  PATH: process.env.PATH!, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_DATE: "2031-05-06T07:08:09Z", GIT_COMMITTER_DATE: "2031-05-06T07:08:09Z",
  GIT_AUTHOR_NAME: "writer", GIT_AUTHOR_EMAIL: "writer@fleetd.test", GIT_COMMITTER_NAME: "fleetd", GIT_COMMITTER_EMAIL: "fleetd@fleetd.test",
};
type Ran = { code: number; out: string; err: string };
async function run(args: string[], env: Record<string, string> = {}, stdin?: string): Promise<Ran> {
  const p = Bun.spawn(["git", ...args], { env: { ...ENV, ...env }, stdout: "pipe", stderr: "pipe", stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trimEnd(), err };
}

type Opened = { number: number; branch: string; base: string; title: string; body: string; labels: Set<string>; closed: boolean; mergedSha?: string; /** Its head, kept once its branch is gone. */ head: string; createdMs: number };
type Check = { atMs: number; doneMs: number; result: "success" | "failure" | "skipped" };

export class GitStandin {
  readonly tested = new Map<string, string>();
  private readonly bare: string;
  readonly pulls = new Map<number, Opened>();
  readonly checks = new Map<string, Check>();
  private readonly pushed: { sha: string; at: number; branch: string; before?: string }[] = [];
  /** The checks main requires. */
  requires = ["check"];
  workflows: [string, string][] = [[".github/workflows/ci.yml", "on:\n  pull_request:\n  push:\n    branches: [main, 'fleetd/land/**']\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"]];
  /** The next pull request's number. */
  private next = 1;
  constructor(root: string, readonly repo: string, readonly now: () => number, readonly checkMs: number) {
    this.bare = join(root, "origin.git");
  }

  async init(files: Record<string, string>): Promise<void> {
    const made = await run(["init", "-q", "--bare", "-b", "main", this.bare]);
    if (made.code !== 0) throw new Error(made.err);
    await this.set("main", await this.commit(undefined, files, "start"));
  }
  private run(...args: string[]): Promise<Ran> {
    return run(["--git-dir", this.bare, ...args]);
  }
  async git(...args: string[]): Promise<string> {
    const r = await this.run(...args);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err || r.out}`);
    return r.out;
  }
  /** Puts `branch` at `sha`, past every rule. */
  set = (branch: string, sha: string) => this.git("update-ref", `refs/heads/${branch}`, sha);

  /** A commit on `parent` with `files` changed (null deletes one). */
  async commit(parent: string | undefined, files: Record<string, string | null>, message: string): Promise<string> {
    const env = { GIT_INDEX_FILE: join(this.bare, `index-${crypto.randomUUID()}`) };
    const git = async (args: string[], stdin?: string) => {
      const r = await run(["--git-dir", this.bare, ...args], env, stdin);
      if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err || r.out}`);
      return r.out;
    };
    if (parent) await git(["read-tree", parent]);
    for (const [path, text] of Object.entries(files)) {
      if (text === null) await git(["rm", "-q", "--cached", path]);
      else await git(["update-index", "--add", "--cacheinfo", `100644,${await git(["hash-object", "-w", "--stdin"], text)},${path}`]);
    }
    return await this.git("commit-tree", await git(["write-tree"]), ...(parent ? ["-p", parent] : []), "-m", message);
  }
  async tip(branch: string): Promise<string | undefined> {
    const r = await this.run("rev-parse", "-q", "--verify", `refs/heads/${branch}`);
    return r.code === 0 ? r.out : undefined;
  }
  private async at(branch: string): Promise<string> {
    const sha = await this.tip(branch);
    if (!sha) throw new GithubError(`GitHub refused (404): Not Found (${branch})`, 404);
    return sha;
  }
  treeOf = (sha: string) => this.git("rev-parse", `${sha}^{tree}`);
  contains = async (ancestor: string, sha: string) => (await this.run("merge-base", "--is-ancestor", ancestor, sha)).code === 0;
  /** The tree of `sha` merged into `onto`; undefined when they conflict. */
  private async merged(onto: string, sha: string): Promise<string | undefined> {
    const r = await this.run("merge-tree", "--write-tree", "--no-messages", onto, sha);
    if (r.code > 1) throw new Error(r.err);
    return r.code === 1 ? undefined : r.out.split("\n")[0]!;
  }

  /** The check on `sha` starts, if it hasn't. */
  private async start(sha: string): Promise<void> {
    if (!this.workflows.length || this.checks.has(sha)) return;
    const names = (await this.git("ls-tree", "-r", "--name-only", sha)).split("\n");
    if (names.some((n) => n.startsWith("NEVER"))) return;
    this.checks.set(sha, { atMs: this.now(), doneMs: this.now() + this.checkMs, result: checkResult(names) });
  }
  private green(sha: string): boolean {
    const check = this.checks.get(sha);
    if (!check || this.now() < check.doneMs) return !this.requires.includes("check");
    return check.result !== "failure";
  }
  /** A push of `branch`, whose head's check starts where one runs on it. */
  async push(branch: string, sha: string): Promise<void> {
    const before = await this.tip(branch);
    this.pushed.unshift({ sha, at: this.now(), branch, ...(before ? { before } : {}) });
    await this.set(branch, sha);
    if (branch.startsWith("fleetd/land/") || [...this.pulls.values()].some((p) => !p.closed && p.branch === branch)) await this.start(sha);
  }

  private opened(n: number): Opened {
    const p = this.pulls.get(n);
    if (!p) throw new GithubError(`GitHub refused (404): Not Found (pull ${n})`, 404);
    return p;
  }
  private async pull(n: number): Promise<Pull> {
    const p = this.opened(n);
    if (!p.closed) p.head = await this.at(p.branch);
    const { head } = p;
    const base = await this.at(p.base);
    const clean = p.closed || (await this.merged(base, head)) !== undefined;
    return {
      number: n, state: p.closed ? "closed" : "open", merged: p.mergedSha !== undefined, draft: false, title: p.title, body: p.body, node_id: `PR_${n}`,
      mergeable: clean, mergeable_state: clean ? "clean" : "dirty", labels: [...p.labels].map((name) => ({ name })), merge_commit_sha: p.mergedSha ?? null, created_at: new Date(p.createdMs).toISOString(),
      head: { ref: p.branch, sha: head, repo: { full_name: this.repo } }, base: { ref: p.base, repo: { default_branch: "main" } },
    };
  }
  private readonly open = async (having: (p: Opened) => boolean) => await Promise.all([...this.pulls.values()].filter(having).reverse().map((p) => this.pull(p.number)));

  readonly github: TrainGithub = {
    ...waiting,
    pull: (_s, _t, _r, n) => this.pull(n),
    diff: async (_s, _t, _r, base, sha) => {
      const diff = await this.git("diff", `${base}...${sha}`);
      return diff === "" ? "" : `${diff}\n`;
    },
    checks: async (_s, _t, _r, sha) => {
      const c = this.checks.get(sha);
      const done = c !== undefined && this.now() >= c.doneMs;
      return { runs: c ? [{ id: 1, name: "check", status: done ? "completed" : "in_progress", conclusion: done ? c.result : null, started_at: new Date(c.atMs).toISOString() }] : [], statuses: [] };
    },
    required: async () => ({ names: this.requires, complete: true }),
    workflowFiles: async () => this.workflows,
    status: async () => {},
    branchSha: (_s, _t, _r, ref) => this.at(ref),
    recentCommits: async (_s, _t, _r, ref, count) => (await this.git("rev-list", `--max-count=${count}`, ref)).split("\n"),
    contains: (_s, _t, _r, ancestor, sha) => this.contains(ancestor, sha),
    commit: async (_s, _t, _r, sha) => {
      const [tree, ...parents] = (await this.git("log", "-1", "--format=%T %P", sha)).split(" ");
      return { tree: tree!, parents };
    },
    range: async (_s, _t, _r, from, head) => {
      const base = await this.git("merge-base", from, head);
      const commits = await this.git("rev-list", "--reverse", `${base}..${head}`);
      return { base, commits: commits === "" ? [] : commits.split("\n") };
    },
    commitDiff: (_s, _t, _r, sha) => this.git("diff", `${sha}^`, sha),
    pullFiles: async (_s, _t, _r, n) => await this.files(this.opened(n).base, await this.at(this.opened(n).branch)),
    openPulls: () => this.open((p) => !p.closed),
    pushes: async (_s, _t, _r, branch) => ({ pushes: this.pushed.filter((p) => branch === undefined || p.branch === branch), more: false }),
    recentPulls: async () => ({ pulls: (await this.open(() => true)).map((p) => ({ ...p, updated_at: p.created_at })), more: false }),
    pullsFrom: (_s, _t, _r, branch) => this.open((p) => p.branch === branch),
    labelledPulls: async (_s, _t, _r, name) => [...this.pulls.values()].filter((p) => !p.closed && p.labels.has(name)).map((p) => p.number),
    addLabel: async (_s, _t, _r, n, name) => void this.opened(n).labels.add(name),
    removeLabel: async (_s, _t, _r, n, name) => void this.opened(n).labels.delete(name),
    // As GitHub's own: the writer's branch gets new commits on its base.
    rebase: async (_s, _t, _r, pull) => {
      const [head, base] = [await this.at(pull.head.ref), await this.at(pull.base.ref)];
      if (await this.contains(base, head)) return { kind: "current" };
      const tree = await this.merged(base, head);
      if (tree === undefined) return { kind: "conflict" };
      const sha = await this.git("commit-tree", tree, "-p", base, "-m", pull.title ?? "");
      await this.push(pull.head.ref, sha);
      return { kind: "rebased", sha };
    },
    merge: async (_s, _t, _r, n, sha, _method, message) => {
      const p = this.opened(n);
      const [head, base] = [await this.at(p.branch), await this.at(p.base)];
      if (p.closed || head !== sha) throw new GithubError("GitHub refused (409): Head branch was modified. Review and try the merge again.", 409);
      if (!this.green(sha)) throw new GithubError('GitHub refused (405): Required status check "check" is expected.', 405);
      const tree = await this.merged(base, head);
      if (tree === undefined) throw new GithubError("GitHub refused (405): Pull Request is not mergeable", 405);
      p.mergedSha = await this.git("commit-tree", tree, "-p", base, "-m", message ? `${message.title}\n\n${message.body}` : `${p.title} (#${n})`);
      p.closed = true;
      this.tested.set(p.mergedSha, head);
      await this.set(p.base, p.mergedSha);
      return p.mergedSha;
    },
    createBranch: async (_s, _t, _r, branch, sha) => void (await this.set(branch, sha)),
    deleteBranch: async (_s, _t, _r, branch) => {
      await this.run("update-ref", "-d", `refs/heads/${branch}`);
      for (const p of this.pulls.values()) if (p.branch === branch) p.closed = true;
    },
    mergeInto: async (_s, _t, _r, branch, sha, message) => {
      const onto = await this.at(branch);
      if (await this.contains(sha, onto)) return { kind: "nothing" };
      const tree = await this.merged(onto, sha);
      if (tree === undefined) return { kind: "conflict" };
      const made = await this.git("commit-tree", tree, "-p", onto, "-p", sha, "-m", message);
      await this.set(branch, made);
      return { kind: "merged", sha: made };
    },
    openPull: async (_s, _t, _r, branch, base, title, body) => {
      const number = this.next++;
      const head = await this.at(branch);
      this.pulls.set(number, { number, branch, base, title, body, labels: new Set(), closed: false, head, createdMs: this.now() });
      await this.start(head);
      return number;
    },
    close: async (_s, _t, _r, n) => void (this.opened(n).closed = true),
  };

  private async files(base: string, sha: string) {
    return (await this.git("diff", "--name-status", `${base}...${sha}`)).split("\n").filter(Boolean).map((l) => ({ path: l.split("\t")[1]!, status: l.startsWith("A") ? "added" : "modified" }));
  }
}

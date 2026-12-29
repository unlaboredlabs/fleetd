// A stand-in for GitCafe or Origin over a real git origin: its pull requests are branches there, a merge lands on the
// base in git, and what the host's facts say it can't do it answers so, as fleetd's own client for it does
// (fleetd/hosts). Beside it, the checkout a team's machine has of the repo, whose git runs for real.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectInspect } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import { landedAs } from "fleetd/hub/train/host_rules";
import { type CheckedBase, GhError, type HostApi, type MergeOutcome, type Pull, UNSUPPORTED } from "fleetd/hub/train/host_types";
import { HOSTS, hostOf, prUrl } from "fleetd/shared/git_host";
import type { GhRepo } from "fleetd/shared/sessions";
import type { HostClient, OtherHostId } from "../../src/hosts/index.ts";
import type { Ran } from "../tasks/machine.ts";

export const HOST_IDS = ["gitcafe", "origin"] as const satisfies readonly OtherHostId[];

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" };
/** A command run in `cwd`, as a machine's node runs one. */
export function ran(cwd: string, argv: string[]): Ran {
  const out = Bun.spawnSync(argv, { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  return { exitCode: out.exitCode, outputTail: `${out.stdout}${out.stderr}` };
}
/** Git's answer in `cwd`; thrown when it fails. */
export function git(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", ...args], { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout.toString().trim();
}

type Pr = { branch: string; base: string; title: string; labels: string[]; merged?: string };
/** A person's or a job's result on a commit: green `ci` unless a test says otherwise. */
type Checks = (sha: string) => CheckRun[];

/** What fleetd's client for each answers as a host with no way to do it. */
const CANT_EITHER = ["updateBranch", "mergeInto", "revertPull", "turnOffStrict", "scheduledRuns", "rerunFailedJobs", "createRepo"];
const CANT: Record<OtherHostId, string[]> = {
  gitcafe: [...CANT_EITHER, "createBranch", "rerunJob"],
  origin: [...CANT_EITHER, "workflowRun", "runJobs", "jobLog", "rerunRun"],
};

export class StandIn {
  readonly repo: string;
  readonly name: string;
  readonly dir = mkdtempSync(join(tmpdir(), "host-"));
  /** The repo on the host. */
  readonly origin = join(this.dir, "origin.git");
  /** The checkout the team's machine has of it. */
  readonly work = join(this.dir, "work");
  /** Where its authors commit. */
  private readonly authors = join(this.dir, "authors");
  readonly pulls = new Map<number, Pr>();
  checks: Checks = (sha) => [this.check(sha, "ci", "success")];
  required: string[] = ["ci"];
  /** An approving review is required; the host's word on it; a rule of the base no PR can meet. */
  approval = false;
  decision: string | undefined;
  rule: string | undefined;
  /** What happens at the next merges instead: `land` merges it for real. */
  readonly answers: ((land: () => Promise<MergeOutcome>) => Promise<MergeOutcome>)[] = [];
  /** Each merge asked for, and the PRs that landed, in order. */
  readonly merges: { n: number; sha: string; base: CheckedBase | undefined }[] = [];
  readonly landed: number[] = [];
  /** How many more reads of what landed fail. */
  unreadLandings = 0;
  /** Each re-run asked for: the run's or the check's id; what happens as one is asked. */
  readonly again: number[] = [];
  asking: (() => Promise<void>) | undefined;
  /** Whether the machine's commits can be read there. */
  diffs = true;
  /** Runs as the machine is asked for a command. */
  onRun: ((argv: string[]) => void) | undefined;
  /** Every method asked, for what a page or a list must not ask. */
  readonly asked: string[] = [];
  /** What the repo list and a repo's own look answer. */
  listed: { owners: string[]; repos: GhRepo[]; problem?: string } = { owners: [], repos: [] };
  inspected: ProjectInspect | { kind: "no_access" } | Error = { kind: "no_access" };
  /** A client's own methods a test answers itself. */
  readonly more: Record<string, (...args: never[]) => unknown> = {};

  constructor(readonly id: OtherHostId, readonly now: () => number) {
    this.repo = `${HOSTS[id].key}/acme/web`;
    this.name = hostOf(this.repo).name;
    git(this.dir, "init", "-q", "--bare", "-b", "main", this.origin);
    git(this.dir, "clone", "-q", this.origin, this.authors);
    git(this.authors, "checkout", "-q", "-B", "main");
    this.commit("main", { "README.md": "web\n" }, "first");
    git(this.dir, "clone", "-q", this.origin, this.work);
  }

  done(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** A commit of `files` pushed to `branch`, made off main when it is new: its sha. */
  commit(branch: string, files: Record<string, string>, title = `Change ${Object.keys(files).join(", ")}`): string {
    git(this.authors, "fetch", "-q", "origin");
    if (git(this.authors, "branch", "-r").includes("origin/")) {
      const from = this.at(branch) ? `origin/${branch}` : "origin/main";
      git(this.authors, "checkout", "-q", "-B", branch, from);
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.authors, path)), { recursive: true });
      writeFileSync(join(this.authors, path), text);
    }
    git(this.authors, "add", "-A");
    git(this.authors, "commit", "-q", "--allow-empty", "-m", title);
    git(this.authors, "push", "-q", "origin", `${branch}:${branch}`);
    return this.at(branch)!;
  }

  /** Opens PR `n` with one commit of `files`: its address. */
  open(n: number, files: Record<string, string> = { [`f${n}.md`]: `${n}\n` }, more: Partial<Pr> = {}): string {
    const branch = `fleetd/pr-${n}`;
    this.commit(branch, files, `PR ${n}`);
    this.pulls.set(n, { branch, base: "main", title: `PR ${n}`, labels: [], ...more });
    return this.url(n);
  }

  url(n: number): string {
    return prUrl(this.repo, n);
  }

  /** The commit `ref` is at on the host; undefined where it has none. */
  at(ref: string): string | undefined {
    const out = ran(this.origin, ["git", "rev-parse", "-q", "--verify", `${ref}^{commit}`]);
    return out.exitCode === 0 ? out.outputTail.trim() : undefined;
  }

  head(n: number): string {
    return this.at(`refs/heads/${this.pulls.get(n)!.branch}`)!;
  }

  /** A finished check, or one still going without a `conclusion`. Ids are the host's: times. */
  check(sha: string, name: string, conclusion?: string, at = this.now() - 60_000): CheckRun {
    const stamp = new Date(at).toISOString();
    return {
      id: at, name, head_sha: sha, status: conclusion === undefined ? "in_progress" : "completed", conclusion: conclusion ?? null,
      started_at: stamp, completed_at: conclusion === undefined ? null : stamp, ...(this.id === "gitcafe" ? { run_id: at } : {}),
    };
  }

  /** PR `n` merged into its base as it is, whatever anyone checked: the merge commit. */
  land(n: number): string {
    const p = this.pulls.get(n)!;
    const [base, head] = [this.at(p.base)!, this.head(n)];
    const tree = git(this.origin, "merge-tree", "--write-tree", base, head).split("\n")[0]!;
    const sha = git(this.origin, "commit-tree", tree, "-p", base, "-p", head, "-m", `Merge #${n}`);
    git(this.origin, "update-ref", `refs/heads/${p.base}`, sha);
    p.merged = sha;
    this.landed.push(n);
    return sha;
  }

  private readonly own: Partial<HostApi> = {
    pull: async (_r, n) => this.pull(n),
    pullsFor: async (_r, branch, state) => [...this.pulls].filter(([, p]) => p.branch === branch && (state === "all" || (state === "open") === (p.merged === undefined))).map(([n]) => this.pull(n)),
    openPulls: async () =>
      [...this.pulls].filter(([, p]) => p.merged === undefined).map(([n, p]) => ({ number: n, draft: false, head: this.pull(n).head, title: p.title, body: "", labels: p.labels })),
    labelledPulls: async (_r, name) => [...this.pulls].filter(([, p]) => p.merged === undefined && p.labels.includes(name)).map(([n]) => n),
    mergedPulls: async () => this.mergedPulls(),
    mergedPullsOf: async (_r, sha) => this.mergedPulls().filter((p) => p.mergeSha === sha),
    allCheckRuns: async (_r, sha, base) => this.counted(sha, base),
    checkRuns: async (_r, sha, base) => this.counted(sha, base),
    statuses: async () => [],
    shaRuns: async () => [],
    shaRunEvents: async () => [],
    ciConfig: async () => {
      if (this.rule !== undefined) throw GhError.failed(this.rule);
      return { workflows: ["ci"], requiredChecks: this.required, requiredComplete: true, rules: { approval: this.approval, dismissStale: false, method: "merge", unread: [] } };
    },
    reviewDecision: async () => this.decision,
    people: async (_r, numbers) => new Map(numbers.map((n) => [n, []])),
    postReviewComment: async () => 1,
    editReviewComment: async () => true,
    postTrainStatus: async () => {},
    squashMessage: async (_r, pull) => [pull.title, pull.body ?? ""],
    branchSha: async (_r, branch) => this.at(branch) ?? Promise.reject(new GhError("missing", `no branch ${branch}`)),
    defaultBranch: async () => "main",
    commit: async (_r, sha) => {
      if (!this.at(sha)) throw new GhError("missing", `no commit ${sha}`);
      const [tree, ...parents] = git(this.origin, "show", "-s", "--format=%T %P", sha).split(" ").filter(Boolean);
      return { tree: tree!, parents };
    },
    contains: async (_r, ancestor, sha) => ran(this.origin, ["git", "merge-base", "--is-ancestor", ancestor, sha]).exitCode === 0,
    recentCommits: async (_r, branch, n) => git(this.origin, "log", "--first-parent", "--format=%H", `-${n}`, branch).split("\n"),
    commitsSince: async (_r, from, sha) => {
      const rows = git(this.origin, "log", "--format=%H%x09%s", `${from}..${sha}`).split("\n").filter(Boolean).map((l) => l.split("\t") as [string, string]);
      return { commits: rows, total: rows.length };
    },
    range: async (_r, from, sha) => ({ base: git(this.origin, "merge-base", from, sha), commits: git(this.origin, "rev-list", "--reverse", `${from}..${sha}`).split("\n").filter(Boolean) }),
    compare: async (_r, base, head) => {
      const from = git(this.origin, "merge-base", base, head);
      return { base: this.at(base)!, mergeBaseAt: this.now(), files: this.changed(from, head).map((path) => ({ path, status: "added" })) };
    },
    history: async (_r, _at, paths) => paths.map(() => []),
    // A run of GitCafe's has the one check whose run it is.
    workflowRun: async (_r, id) => {
      const [run] = this.ofRun(id);
      return { id, workflow_id: 1, path: "ci.yml", head_sha: run!.head_sha!, html_url: `https://${this.repo}/runs/${id}`, status: run!.status, conclusion: run!.conclusion, updated_at: run!.completed_at };
    },
    runJobs: async (_r, id) => this.ofRun(id).map((c) => ({ id: c.id, name: c.name, conclusion: c.conclusion ?? null })),
    jobLog: async () => "it failed\n",
    commitFiles: async (_r, sha) => this.changed(`${sha}^1`, sha).map((path) => ({ path, status: "modified" })),
    addedFiles: async (_r, n) => this.changed(this.mergeBase(n), this.head(n)),
    pullFiles: async (_r, n) => this.changed(this.mergeBase(n), this.head(n)).map((path) => ({ path, status: "added" })),
    fileNames: async () => [],
    file: async (_r, path, branch) => this.text(branch, path),
    reviewFile: async (_r, path, sha) => (this.at(sha) ? this.text(sha, path) : null),
    workflowFiles: async () => [["ci.yml", "on: pull_request\njobs:\n  ci:\n    steps:\n      - run: true\n"]],
    pushes: async () => ({ pushes: [], more: false }),
    recentPulls: async () => ({ pulls: [], more: false }),
    headPush: async () => undefined,
    pushedFiles: async () => undefined,
    pullEvents: async () => undefined,
    createLabel: async () => {},
    addLabel: async () => {},
    removeLabel: async () => {},
    close: async () => {},
    commentOnce: async () => {},
    deleteBranch: async () => {},
    repoExists: async () => true,
    repoList: async () => this.listed,
    inspectRepo: async () => {
      if (this.inspected instanceof Error) throw this.inspected;
      return this.inspected;
    },
    merge: async (_r, n, sha, _message, _method, base) => {
      this.merges.push({ n, sha, base });
      const land = async (): Promise<MergeOutcome> => {
        if (this.head(n) !== sha) return { kind: "refused", status: 409, message: "The head moved" };
        if (!base || this.at(base.ref) !== base.sha) return { kind: "refused", status: 409, message: "Base branch moved" };
        return { kind: "merged", sha: this.land(n) };
      };
      return await (this.answers.shift() ?? ((l) => l()))(land);
    },
    landed: async (_r, n, sha, base) => {
      if (this.unreadLandings > 0) {
        this.unreadLandings--;
        throw new GhError("unavailable", "HTTP 503");
      }
      const at = this.pulls.get(n)!.merged;
      return landedAs(this.repo, { sha, base }, {
        merged: at !== undefined, merge_commit_sha: at ?? null, head: { sha: at ? git(this.origin, "rev-parse", `${at}^2`) : this.head(n) }, base: { ref: this.pulls.get(n)!.base },
        ...(at ? { on: git(this.origin, "rev-parse", `${at}^1`) } : {}),
      });
    },
  };

  /** The host's client, as `access(service).hosts.open` gives it. A method the stand-in has no answer for fails the call. */
  readonly client = new Proxy({} as HostClient, {
    get: (_t, key: string) => {
      if (key === "then") return undefined;
      return async (...args: unknown[]) => {
        this.asked.push(key);
        if (this.more[key]) return await (this.more[key] as (...a: unknown[]) => unknown)(...args);
        if (key === (this.id === "gitcafe" ? "rerunRun" : "rerunJob")) {
          this.again.push(args[1] as number);
          return await this.asking?.();
        }
        if (CANT[this.id].includes(key)) return UNSUPPORTED;
        const own = (this.own as Record<string, ((...a: unknown[]) => unknown) | undefined>)[key];
        if (!own) throw GhError.failed(`the stand-in for ${this.name} has no ${key}`);
        return await own(...args);
      };
    },
  });

  /** The whole diff of `sha` from the machine's checkout, as its node reads it for `commit_diff`. */
  diff(sha: string, from?: string): string {
    git(this.work, "fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*");
    return git(this.work, "diff", "--no-color", from === undefined ? `${sha}^1` : git(this.work, "merge-base", from, sha), sha);
  }

  private pull(n: number): Pull {
    const p = this.pulls.get(n);
    if (!p) throw new GhError("missing", `no pull request ${n}`);
    return {
      number: n, title: p.title, state: p.merged ? "closed" : "open", merged: p.merged !== undefined, merged_at: p.merged ? new Date(this.now()).toISOString() : null,
      merge_commit_sha: p.merged ?? null, body: "", head: { ref: p.branch, sha: this.head(n), repo: { full_name: this.repo } },
      base: { ref: p.base, sha: this.at(p.base)! }, labels: p.labels.map((name) => ({ name })), draft: false, mergeable: true,
    };
  }
  /** Origin's checks here ran on their head with its base, so its client counts one only when it is told the base. */
  private counted(sha: string, base?: string): CheckRun[] {
    const runs = this.checks(sha);
    return this.id === "gitcafe" || base !== undefined ? runs : runs.map((r) => ({ ...r, status: "queued", conclusion: null, completed_at: null }));
  }
  private mergedPulls() {
    return [...this.pulls].flatMap(([n, p]) => (p.merged ? [{ number: n, mergedAt: new Date(this.now()).toISOString(), mergeSha: p.merged, base: p.base, head: p.branch }] : []));
  }
  private ofRun(id: number): CheckRun[] {
    const found = [...this.pulls.keys()].flatMap((n) => this.checks(this.head(n))).filter((c) => c.run_id === id);
    if (found.length === 0) throw new GhError("missing", `no run ${id}`);
    return found;
  }
  private mergeBase = (n: number) => git(this.origin, "merge-base", this.pulls.get(n)!.base, this.head(n));
  private changed = (from: string, to: string) => git(this.origin, "diff", "--name-only", from, to).split("\n").filter(Boolean);
  private text(ref: string, path: string): string | undefined {
    const out = Bun.spawnSync(["git", "show", `${ref}:${path}`], { cwd: this.origin, env: ENV });
    return out.exitCode === 0 ? out.stdout.toString() : undefined;
  }
}

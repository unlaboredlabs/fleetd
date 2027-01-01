// The train over a fake `gh` that answers like GitHub would from a real bare git "origin" in a temp dir:
// it rebases a PR's branch, merges heads into a batch branch, serves diffs, and
// runs CI (red iff the head has a file FAIL). An author's clone pushes to it, and a fake host stands in for tasks,
// workstreams, events and wakes. Never GitHub itself.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HubDb } from "../src/hub/store/db.ts";
import type { GhOut, GhRunner } from "../src/hub/train/gh.ts";
import { ALLOW_ESCAPES, workflowRun } from "../src/hub/train/github.ts";
import { mentionsPr } from "../src/hub/train/held_rules.ts";
import type { EventView, NodeRun, ReviewSpawn, TaskView, TimeSink, TrainHost, WorkstreamView, WorkView, WriterSpawn } from "../src/hub/train/host.ts";
import { isLabelBrief } from "../src/hub/train/label.ts";
import { type ReviewGate, Train, type TrainOptions, type Verdict } from "../src/hub/train/service.ts";
import { companyOf, type RunsOn } from "../src/shared/ai_models.ts";
import type { Brief, Change, Merger, MergeMode, ProjectRef, RiskRules } from "../src/shared/contracts.ts";

export const REPO = "acme/storefront";
export const PROJECT: ProjectRef = { machineId: "devbox", projectId: "storefront" };
export const WS = "W1";

export const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: "/tmp",
  LANG: "C",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "author",
  GIT_AUTHOR_EMAIL: "author@example.invalid",
  GIT_COMMITTER_NAME: "author",
  GIT_COMMITTER_EMAIL: "author@example.invalid",
};

export function gitOut(cwd: string, args: string[]): string | undefined {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : undefined;
}

export function git(cwd: string, args: string[]): string {
  const out = gitOut(cwd, args);
  if (out === undefined) throw new Error(`git ${args.join(" ")} failed in ${cwd}`);
  return out;
}

/** A ref's sha as git keeps it in a repo's files: its loose ref file, else its line in packed-refs; undefined when
 * neither has it (a reftable repo's too: the caller asks git). The train asks for heads on every poll, and a
 * `git rev-parse` process each was most of a test's time (3,500 in one CI-timeout test). */
function refSha(gitDir: string, ref: string): string | undefined {
  try {
    const loose = readFileSync(join(gitDir, ref), "utf8").trim();
    if (/^[0-9a-f]{40}$/.test(loose)) return loose;
  } catch {
    // No loose file (or a directory of refs below it): packed-refs, if any, has it.
  }
  let packed: string;
  try {
    packed = readFileSync(join(gitDir, "packed-refs"), "utf8");
  } catch {
    return undefined;
  }
  for (const line of packed.split("\n")) {
    const [sha, name] = line.split(" ");
    if (name === ref && sha !== undefined && /^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return undefined;
}

const held = new Map<string, boolean>();

/** Whether commit `sha` in `gitDir` holds `path`, asked of git once per commit and path once the commit is there: a
 * commit's files never change, and the train asks a CI stand-in about each head on every poll (2,000 `git cat-file`
 * processes in one batch test). A ref (main) is asked each time. */
export function commitHas(gitDir: string, sha: string, path: string): boolean {
  const key = `${gitDir}\u0000${sha}\u0000${path}`;
  const known = held.get(key);
  if (known !== undefined) return known;
  const has = gitOut(gitDir, ["cat-file", "-e", `${sha}:${path}`]) !== undefined;
  if (/^[0-9a-f]{40}$/.test(sha) && (has || gitOut(gitDir, ["cat-file", "-e", `${sha}^{commit}`]) !== undefined)) held.set(key, has);
  return has;
}

export type FakePull = {
  repo: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  mergeSha?: string;
  mergedAt?: string;
  /** When it was closed unmerged, by its branch's deletion. */
  closedAt?: string;
  /** When something last happened on it, where a test sets it: else its merge or its branch's last push. */
  updatedAt?: string;
  labels: string[];
  draft: boolean;
  comments: string[];
  /** Timed comments when a test records their timestamps explicitly. */
  commentEntries?: { body: string; createdAt: string }[];
  mergeable?: boolean;
  /** False: a branch GitHub can't rebase (merge commits in it), which it refuses to, and says so on the PR. */
  rebaseable?: boolean;
  /** GitHub refuses to rebase it though the PR it read didn't say so (its `rebaseable` not worked out yet). */
  refusesRebase?: boolean;
  headRepo?: string;
  /** A person approved it; a rebase drops it where the base dismisses stale approvals. */
  approved?: boolean;
  changesRequested?: boolean;
  /** It has an open conversation, on a base whose ruleset wants each resolved. */
  conversation?: boolean;
  /** The PR whose closing keyword ("fix #<n>") made GitHub close it, as its last close. */
  closer?: number;
};

/** The approving review a base requires: `count` of them, 1 unless said; 0 is a base that requires a PR and no approval. */
export type FakeApprovals = { classic?: boolean; dismissStale?: boolean; codeOwners?: boolean; count?: number };
const needsApproval = (a: FakeApprovals | undefined): a is FakeApprovals => a !== undefined && ((a.count ?? 1) > 0 || a.codeOwners === true);

/** The workflow run of a fake check run, by its page; -1 for none. */
const runOf = (r: Record<string, unknown>): number => workflowRun({ html_url: r.html_url as string | undefined } as never) ?? -1;
const ok = (body: unknown): GhOut => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" });
export const httpError = (status: number, message: string): GhOut => ({
  exitCode: 1,
  stdout: JSON.stringify({ message, status: String(status) }),
  stderr: `gh: ${message} (HTTP ${status})\n`,
});

/** GitHub as the train sees it, answered from the origin repo. */
export class FakeGh implements GhRunner {
  readonly pulls = new Map<number, FakePull>();
  readonly statuses: [string, string, string][] = [];
  /** What happened on GitHub, in order: `merge #<n>`, `status <context> <state> <sha>`, `rebase #<n>`, `close #<n>`. */
  readonly log: string[] = [];
  readonly calls: string[][] = [];
  readonly labels: string[] = [];
  /** The checks main requires through a ruleset. */
  required: string[] = [];
  /** The checks main's classic branch protection requires. */
  classicChecks?: string[];
  /** Main's other rules, as its rulesets give them. */
  moreRules: unknown[] = [];
  /** Workflows listed beside the repo's CI, as `dynamic/…` ones of GitHub's own. */
  moreWorkflows: { name: string; path: string; state: string }[] = [];
  /** The workflow runs GitHub lists on a commit, beside `runEvents`. */
  shaRuns: (sha: string) => unknown[] = () => [];
  suites = [{ status: "completed", conclusion: "success", latest_check_runs_count: 1 }];
  /** GitHub's answer to cancelling a run, instead of taking it. */
  cancelReply: (run: number) => GhOut | undefined = () => undefined;
  /** The state of the workflow `.github/workflows/ci.yml` in the repo's Actions settings. */
  workflowState = "active";
  /** What people did to PRs, [PR, event, when, label?, actor?]. */
  readonly pullEvents: ([number, string, string] | [number, string, string, string?, string?])[] = [];
  /** Who added a label on a PR, keyed `"<pr>:<label>"` (lowercased label). */
  readonly labelActors = new Map<string, string>();
  /** No workflows: the repo has no CI. */
  noCi = false;
  /** Main requires an approving review: through a ruleset, or classic branch protection. */
  approvals?: FakeApprovals;
  /** The merge methods the repo's settings allow. */
  methods: string[] = ["squash", "rebase", "merge"];
  /** The merge methods main's ruleset allows, when it names them. */
  ruleMethods?: string[];
  /** What GitHub doesn't show the train: `classic` (branch protection), `decision` (a PR's reviews) and `rules` (the base's), refused; `methods` (the repo's merge methods) and `contexts` (the checks the protected base's classic protection requires), left out of its answer. */
  unreadable: string[] = [];
  /** A private repo of a free account: GitHub refuses its rules with a 403 that says to upgrade. */
  planless = false;
  /** The commit statuses only main's commits have, [context, state], as a provider that reports on the default branch alone. */
  mainProvider: [string, string][] = [];
  /** When set, the commit statuses every head has, [context, state, when it reported], as another CI provider reports them. */
  provider?: (sha: string) => [string, string, number?][];
  /** When a commit was pushed, where a test sets it: else as `activity` has it. */
  pushedAt = new Map<string, number>();
  /** Scripted answers to the next merge calls, before the fake merges for real. */
  mergeReplies: GhOut[] = [];
  /** When set, the check runs of every head. */
  runs?: (sha: string) => unknown[];
  /** The Actions jobs the train asked GitHub to re-run, in order. */
  readonly reruns: number[] = [];
  /** Each workflow run, by id, as `actions/runs/<id>` answers it. */
  readonly workflowRuns = new Map<number, unknown>();
  /** The workflow runs the train asked GitHub to re-run whole, in order. */
  readonly runReruns: number[] = [];
  /** The workflow runs whose failed jobs the train asked GitHub to re-run, in order. */
  readonly failedReruns: number[] = [];
  /**
   * The workflow runs a person or a schedule started, [run id, event, its workflow's id]: on every commit. Every other
   * run is a push.
   */
  readonly runEvents: [number, string, number?][] = [];
  /** Each Actions job's log, by job id. */
  readonly jobLogs = new Map<number, string>();
  /** The Actions jobs GitHub cut off at their `timeout-minutes`, by job id: it reports each cancelled, and notes why on its check run. */
  readonly cutOff = new Set<number>();
  /** gh before 2.97.0: it knows no `--allow-escape-sequences`, and prints a log with escape sequences as it is. */
  oldGh = false;
  /** The base requires a PR's branch up to date with it before a merge; false: a PR behind it squashes onto it. */
  upToDate = true;
  /** Run once at the next merge call, before GitHub merges: a person's merge to the base in the train's window. */
  beforeMerge?: () => void;
  /** The revert PRs GitHub opened (`revertPullRequest`), each the PR it reverts. */
  readonly reverted: number[] = [];

  constructor(
    readonly origin: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  headOf(branch: string): string | undefined {
    return refSha(this.origin, `refs/heads/${branch}`) ?? (existsSync(join(this.origin, "reftable")) ? gitOut(this.origin, ["rev-parse", `refs/heads/${branch}`]) : undefined);
  }

  private readonly behind = new Map<string, boolean>();

  pullJson(n: number, p: FakePull): Record<string, unknown> {
    // A strict base tells the train when it has moved past a PR during review.
    const head = this.headOf(p.branch);
    const base = this.upToDate && this.headOf(p.base);
    const pair = `${base}...${head}`;
    if (base && head && !this.behind.has(pair)) this.behind.set(pair, gitOut(this.origin, ["merge-base", "--is-ancestor", base, head]) === undefined);
    const updated = p.updatedAt ?? p.mergedAt ?? this.activity(`refs/heads/${p.branch}`)[0]?.timestamp ?? "2026-10-16T09:00:00Z";
    return {
      number: n,
      title: p.title,
      state: p.state,
      merged: p.merged,
      merge_commit_sha: p.mergeSha ?? null,
      merged_at: p.mergedAt ?? null,
      body: p.body,
      head: { ref: p.branch, sha: head ?? "0".repeat(40), repo: { full_name: p.headRepo ?? p.repo } },
      base: { ref: p.base },
      labels: p.labels.map((name) => ({ name })),
      draft: p.draft,
      user: { login: "ada-lovelace", type: "User" },
      created_at: "2026-10-16T09:00:00Z",
      updated_at: updated,
      closed_at: p.state === "closed" ? (p.mergedAt ?? p.closedAt ?? updated) : null,
      merged_by: p.merged ? { login: "ada-lovelace", type: "User" } : null,
      mergeable: p.mergeable ?? null,
      mergeable_state: p.mergeable === false ? "dirty" : this.behind.get(pair) ? "behind" : p.mergeable ? "clean" : "unknown",
      rebaseable: p.rebaseable ?? null,
    };
  }

  /** A failed job the train re-ran fails again: a newer run of it (its id + 1000), unless a newer one is there. */
  private failingAgain(runs: Record<string, unknown>[]): Record<string, unknown>[] {
    const again = runs
      .filter((r) => r.conclusion === "failure" && (this.reruns.includes(r.id as number) || this.failedReruns.includes(runOf(r))))
      .filter((r) => !runs.some((o) => o.name === r.name && (o.id as number) > (r.id as number)))
      .map((r) => ({ ...r, id: (r.id as number) + 1000 }));
    return [...runs, ...again];
  }

  private mainLog: { head: string; shas: Set<string> } | undefined;

  /** main's commits, read again only once main moved: a status read asks on every poll. */
  private mainCommits(): Set<string> {
    const head = this.headOf("main") ?? "";
    if (this.mainLog?.head !== head) this.mainLog = { head, shas: new Set(git(this.origin, ["log", "--format=%H", "main"]).split("\n")) };
    return this.mainLog.shas;
  }

  /** The files that differ from `from` to `to`, as a comparison or a commit lists them. */
  private changed(from: string, to: string): { filename: string; status: string; sha: string }[] {
    const status: Record<string, string> = { A: "added", D: "removed" };
    return git(this.origin, ["diff", "--raw", "--no-abbrev", "--no-renames", from, to]).split("\n").filter(Boolean).map((line) => {
      const [meta, filename] = line.split("\t") as [string, string];
      const [, , old, now, how] = meta.split(" ") as [string, string, string, string, string];
      return { filename, status: status[how] ?? "modified", sha: how === "D" ? old : now };
    });
  }

  /** The pushes to `ref`, or to every branch, newest first and 100 at most: a branch's first as its PR opened (`created_at`), each other an hour after the one before. */
  private activity(ref?: string): { timestamp: string }[] {
    if (ref === undefined) {
      const branches = git(this.origin, ["for-each-ref", "--format=%(refname)", "refs/heads"]).trim().split("\n");
      return branches.flatMap((b) => this.activity(b)).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 100);
    }
    let log: string;
    try {
      log = readFileSync(join(this.origin, "logs", ref), "utf8");
    } catch {
      return [];
    }
    const opened = Date.parse("2026-10-16T09:00:00Z");
    return log.trim().split("\n").map((l, i) => ({ ref, before: l.slice(0, 40), after: l.slice(41, 81), timestamp: new Date(this.pushedAt.get(l.slice(41, 81)) ?? opened + i * 3_600_000).toISOString() })).reverse().slice(0, 100);
  }

  private red(sha: string): boolean {
    return commitHas(this.origin, sha, "FAIL");
  }

  /** `git merge-tree` of `ours` and `theirs` as a commit with `parents`: undefined on a conflict. */
  private merged(ours: string, theirs: string, parents: string[], message: string): string | undefined {
    const tree = gitOut(this.origin, ["merge-tree", "--write-tree", ours, theirs]);
    if (tree === undefined) return undefined;
    return git(this.origin, ["commit-tree", tree.split("\n")[0]!, ...parents.flatMap((p) => ["-p", p]), "-m", message]);
  }

  /** `gh pr update-branch`: a rebase onto the base, or without `--rebase` the base merged into the branch. */
  private updateBranch(n: number, rebase: boolean): GhOut {
    const p = this.pulls.get(n);
    if (!p) return httpError(404, "Not Found");
    const head = this.headOf(p.branch)!;
    const onto = this.headOf(p.base)!;
    if (gitOut(this.origin, ["merge-base", "--is-ancestor", onto, head]) !== undefined) {
      return { exitCode: 0, stdout: "✓ PR branch already up-to-date\n", stderr: "" };
    }
    if (rebase && (p.rebaseable === false || p.refusesRebase === true)) {
      this.log.push(`refused rebase #${n}`);
      return { exitCode: 1, stdout: "", stderr: "GraphQL: Pull request branch could not be rebased (updatePullRequestBranch)\n" };
    }
    const updated = rebase ? this.merged(onto, head, [onto], `change ${p.branch}`) : this.merged(head, onto, [head, onto], `Merge branch '${p.base}' into ${p.branch}`);
    if (updated === undefined) return { exitCode: 1, stdout: "", stderr: "X Cannot update PR branch due to conflicts\n" };
    git(this.origin, ["update-ref", `refs/heads/${p.branch}`, updated]);
    // A rebase rewrites the PR's commits: a base that dismisses stale approvals drops them. A merge of the base doesn't.
    if (rebase && this.approvals?.dismissStale) p.approved = false;
    this.log.push(rebase ? `rebase #${n}` : `update #${n}`);
    return { exitCode: 0, stdout: "✓ PR branch updated\n", stderr: "" };
  }

  /**
   * GitHub's own answer on a PR's reviews: null where its base requires none, and while a conversation its base wants
   * resolved is open (as GitHub answered on the lab repo, 2026-11-11).
   */
  private reviewDecision(p: FakePull): string | null {
    if (!needsApproval(this.approvals) || p.conversation) return null;
    return p.changesRequested ? "CHANGES_REQUESTED" : p.approved ? "APPROVED" : "REVIEW_REQUIRED";
  }

  private merge(n: number, p: FakePull, fields: Map<string, string>): GhOut {
    const before = this.beforeMerge;
    this.beforeMerge = undefined;
    before?.();
    const sha = fields.get("sha") ?? "";
    const title = fields.get("commit_title");
    const body = fields.get("commit_message");
    const message = title !== undefined ? (body !== undefined ? `${title}\n\n${body}` : title) : `squash #${n}`;
    if (this.headOf(p.branch) !== sha) return httpError(409, "Head branch was modified. Review and try the merge again.");
    if (!this.statuses.some(([s, c, st]) => s === sha && c === "fleetd/train" && st === "success")) {
      return httpError(405, 'Required status check "fleetd/train" is expected.');
    }
    const method = fields.get("merge_method") ?? "merge";
    const allowed = this.methods.filter((m) => this.ruleMethods?.includes(m) ?? true);
    if (!allowed.includes(method)) {
      const named = method === "squash" ? "Squash merges" : method === "rebase" ? "Rebase merges" : "Merge commits";
      return httpError(405, `${named} are not allowed on this repository.`);
    }
    // GitHub's answers on the lab repo, 2026-11-11: a ruleset's refusal names the open conversation alone.
    if (p.conversation) return httpError(405, "Repository rule violations found\n\nA conversation must be resolved before this pull request can be merged.\n\n");
    const decision = this.reviewDecision(p);
    if (decision === "CHANGES_REQUESTED") return httpError(405, "Changes were requested by a reviewer with write access.");
    if (decision === "REVIEW_REQUIRED") return httpError(405, "Repository rule violations found\n\nAt least 1 approving review is required by reviewers with write access.\n\n");
    const main = this.headOf(p.base)!;
    const current = git(this.origin, ["merge-base", main, sha]) === main;
    if (!current && this.upToDate) return httpError(405, "Base branch was modified. Review and try the merge again.");
    let landed: string;
    if (!current) {
      // Behind its base, where the base doesn't require it up to date: GitHub squashes it onto the base as it is now.
      if (method !== "squash") return httpError(405, "Base branch was modified. Review and try the merge again.");
      const tree = gitOut(this.origin, ["merge-tree", "--write-tree", main, sha]);
      if (tree === undefined) return httpError(405, "Pull Request is not mergeable");
      landed = git(this.origin, ["commit-tree", tree.split("\n")[0]!, "-p", main, "-m", message]);
    } else if (method === "squash") landed = git(this.origin, ["commit-tree", `${sha}^{tree}`, "-p", main, "-m", message]);
    else if (method === "rebase") landed = sha;
    else landed = git(this.origin, ["commit-tree", `${sha}^{tree}`, "-p", main, "-p", sha, "-m", `${title ?? `Merge pull request #${n} from ${p.branch}`}\n\n${body ?? p.title}`]);
    git(this.origin, ["update-ref", `refs/heads/${p.base}`, landed]);
    p.merged = true;
    p.state = "closed";
    p.mergeSha = landed;
    p.mergedAt = new Date(this.now()).toISOString();
    this.log.push(method === "squash" ? `merge #${n}` : `merge #${n} by ${method}`);
    // GitHub closes the open PRs its description names with a closing keyword, as it does issues.
    if (p.base === "main") {
      for (const [, k] of p.body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #(\d+)/gi)) {
        const named = this.pulls.get(Number(k));
        if (named?.state === "open") Object.assign(named, { state: "closed", closer: n });
      }
    }
    return ok({ sha: landed, merged: true, message: "Pull Request successfully merged" });
  }

  /** GitHub's `revertPullRequest`: a branch off the base that undoes merged PR `n`'s commit, and a PR of it. */
  private revertPull(n: number, body: string): GhOut {
    const p = this.pulls.get(n);
    if (!p?.merged || !p.mergeSha) return ok({ errors: [{ message: "Pull request is not merged" }] });
    const main = this.headOf(p.base)!;
    const tree = gitOut(this.origin, ["merge-tree", "--write-tree", `--merge-base=${p.mergeSha}`, main, `${p.mergeSha}^`]);
    if (tree === undefined) return ok({ errors: [{ message: "Could not revert: the pull request has conflicts" }] });
    const branch = `revert-${n}-${p.branch}`;
    const sha = git(this.origin, ["commit-tree", tree.split("\n")[0]!, "-p", main, "-m", `Revert "${p.title}"`]);
    git(this.origin, ["update-ref", `refs/heads/${branch}`, sha]);
    const number = 100 + this.pulls.size;
    this.pulls.set(number, { repo: p.repo, branch, base: p.base, title: `Revert "${p.title}"`, body, state: "open", merged: false, mergeable: true, labels: [], draft: false, comments: [] });
    this.reverted.push(n);
    this.log.push(`revert #${n} as #${number}`);
    return ok({ data: { revertPullRequest: { revertPullRequest: { number, url: `https://github.com/${p.repo}/pull/${number}` } } } });
  }

  async run(args: string[]): Promise<GhOut> {
    this.calls.push(args);
    return this.answer(args);
  }

  answer(args: string[]): GhOut {
    // gh's own words for a flag it doesn't know: the flag, then its usage.
    if (this.oldGh && args.includes(ALLOW_ESCAPES)) {
      return { exitCode: 1, stdout: "", stderr: `unknown flag: ${ALLOW_ESCAPES}\n\nUsage:  gh api <endpoint> [flags]\n\nFlags:\n  -X, --method string   The HTTP method for the request (default "GET")\n` };
    }
    if (args[0] === "pr" && args[1] === "update-branch") return this.updateBranch(Number(args[2]), args.includes("--rebase"));
    const fields = new Map<string, string>();
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "-f" || args[i] === "-F") {
        const f = args[i + 1]!;
        const eq = f.indexOf("=");
        if (eq > 0) fields.set(f.slice(0, eq), f.slice(eq + 1));
      }
    }
    if (args.includes("graphql")) {
      const query = fields.get("query") ?? "";
      const refused = httpError(403, "Resource not accessible by personal access token");
      if (query.includes("branchProtectionRule")) {
        if (this.unreadable.includes("classic")) return refused;
        const a = this.approvals;
        const rule = a?.classic
          ? {
              requiresApprovingReviews: true,
              requiredApprovingReviewCount: a.count ?? 1,
              requiresCodeOwnerReviews: a.codeOwners === true,
              dismissesStaleReviews: a.dismissStale === true,
              requireLastPushApproval: false,
            }
          : null;
        return ok({ data: { repository: { ref: { branchProtectionRule: rule } } } });
      }
      if (query.includes("reviewDecision")) {
        if (this.unreadable.includes("decision")) return refused;
        const p = this.pulls.get(Number(query.match(/pullRequest\(number: (\d+)\)/)?.[1]));
        return ok({ data: { repository: { pullRequest: p ? { reviewDecision: this.reviewDecision(p) } : null } } });
      }
      if (query.includes("CLOSED_EVENT")) {
        const p = this.pulls.get(Number(query.match(/pullRequest\(number: (\d+)\)/)?.[1]));
        const closer = p?.closer === undefined ? null : { __typename: "PullRequest", number: p.closer };
        return ok({ data: { repository: { pullRequest: p ? { timelineItems: { nodes: p.state === "open" ? [] : [{ closer }] } } : null } } });
      }
      const prId = query.match(/pullRequest\(number:(\d+)\)\{id\}/);
      if (prId) return ok({ data: { repository: { pullRequest: this.pulls.has(Number(prId[1])) ? { id: `PR_${prId[1]}` } : null } } });
      if (query.includes("revertPullRequest")) return this.revertPull(Number((fields.get("id") ?? "").slice(3)), fields.get("body") ?? "");
      // The reverts' histories: none, so no PR undoes the base.
      return ok({ data: { repository: { object: {} } } });
    }
    const method = args[args.indexOf("-X") + 1] ?? "GET";
    const target = args.find((a) => a.startsWith("repos/")) ?? "";
    const diff = args.some((a) => a.includes("github.diff"));
    const [path, query = ""] = target.split("?") as [string, string?];
    const parts = path.split("/").slice(3);
    const asked = path.split("/").slice(1, 3).join("/");
    const inRepo = (p: FakePull) => p.repo.toLowerCase() === asked.toLowerCase();
    const q = (k: string) => query.split("&").find((kv) => kv.startsWith(`${k}=`))?.slice(k.length + 1);
    const [a, b, c] = parts;
    const pullsOf = (f: (p: FakePull) => boolean) =>
      ok([...this.pulls].filter(([, p]) => f(p) && inRepo(p)).sort(([x], [y]) => y - x).map(([n, p]) => this.pullJson(n, p)));
    if (parts.length === 0 && method === "GET") {
      if (this.unreadable.includes("methods")) return ok({ default_branch: "main" });
      const allows = (m: string) => this.methods.includes(m);
      return ok({ default_branch: "main", allow_squash_merge: allows("squash"), allow_rebase_merge: allows("rebase"), allow_merge_commit: allows("merge") });
    }
    if (a === "pulls" && parts.length === 1 && method === "GET") {
      const head = q("head")?.split(":")[1];
      const state = q("state") ?? "open";
      const found = pullsOf((p) => (state === "all" || p.state === state) && (head === undefined || p.branch === head));
      if (q("sort") !== "updated") return found;
      return ok((JSON.parse(found.stdout) as { updated_at: string }[]).sort((x, y) => Date.parse(y.updated_at) - Date.parse(x.updated_at)));
    }
    if (a === "pulls" && parts.length === 1 && method === "POST") {
      const n = 100 + this.pulls.size;
      this.pulls.set(n, {
        repo: REPO,
        branch: fields.get("head") ?? "",
        base: fields.get("base") ?? "",
        title: fields.get("title") ?? "",
        body: fields.get("body") ?? "",
        state: "open",
        merged: false,
        mergeable: true,
        labels: [],
        draft: args.some((x, i) => args[i - 1] === "-F" && x === "draft=true"),
        comments: [],
      });
      return ok({ number: n });
    }
    if (a === "pulls" && parts.length === 2 && method === "PATCH") {
      const p = this.pulls.get(Number(b));
      if (!p) return httpError(404, "Not Found");
      for (const [k, v] of fields) {
        if (k === "state") {
          p.state = v;
          p.closer = undefined;
          this.log.push(`${v === "open" ? "reopen" : "close"} #${b}`);
        } else if (k === "base") {
          p.base = v;
          // GitHub works out again whether it merges into its new base.
          p.mergeable = undefined;
        } else if (k === "title") p.title = v;
        else if (k === "body") p.body = v;
      }
      return ok({});
    }
    if (a === "pulls" && parts.length === 2 && method === "GET") {
      const p = this.pulls.get(Number(b));
      return p ? ok(this.pullJson(Number(b), p)) : httpError(404, "Not Found");
    }
    if (a === "pulls" && c === "merge" && method === "PUT") {
      const scripted = this.mergeReplies.shift();
      if (scripted) {
        this.log.push(`refused #${b}`);
        return scripted;
      }
      const p = this.pulls.get(Number(b));
      return p ? this.merge(Number(b), p, fields) : httpError(404, "Not Found");
    }
    if (a === "pulls" && c === "commits") {
      const p = this.pulls.get(Number(b));
      if (!p) return httpError(404, "Not Found");
      if (q("page") !== "1") return ok([]);
      const log = git(this.origin, ["log", "--reverse", "--format=%B%x1e", `${p.base}..${p.branch}`]);
      return ok(
        log
          .split("\u001e")
          .map((m) => m.trim())
          .filter(Boolean)
          .map((message) => ({ commit: { message } })),
      );
    }
    if (a === "pulls" && c === "files") {
      const p = this.pulls.get(Number(b));
      if (!p) return httpError(404, "Not Found");
      if (q("page") !== "1") return ok([]);
      const files = git(this.origin, ["diff", "--name-status", "--no-renames", `refs/heads/${p.base}...refs/heads/${p.branch}`]);
      return ok(
        files
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const [status, filename] = l.split("\t") as [string, string];
            // GitHub's `patch`: the file's diff from its first hunk.
            const diff = git(this.origin, ["diff", `refs/heads/${p.base}...refs/heads/${p.branch}`, "--", filename]);
            const at = diff.indexOf("\n@@");
            const patch = at < 0 ? undefined : diff.slice(at + 1);
            return { filename, status: status === "A" ? "added" : status === "D" ? "removed" : "modified", ...(patch === undefined ? {} : { patch }) };
          }),
      );
    }
    if (a === "issues" && c === "comments" && method === "GET") {
      const p = this.pulls.get(Number(b));
      if (!p) return httpError(404, "Not Found");
      if ((q("page") ?? "1") !== "1") return ok([]);
      const sinceRaw = q("since");
      const sinceMs = sinceRaw ? Date.parse(decodeURIComponent(sinceRaw)) : Number.NEGATIVE_INFINITY;
      const list =
        p.commentEntries !== undefined
          ? p.commentEntries.map((entry) => ({ body: entry.body, created_at: entry.createdAt }))
          : p.comments.map((body) => ({ body, created_at: new Date(this.now()).toISOString() }));
      return ok(list.filter((entry) => !(Date.parse(entry.created_at) < sinceMs)));
    }
    if (a === "issues" && c === "comments" && method === "POST") {
      const p = this.pulls.get(Number(b));
      if (!p) return httpError(404, "Not Found");
      const body = fields.get("body") ?? "";
      p.comments.push(body);
      p.commentEntries?.push({ body, createdAt: new Date(this.now()).toISOString() });
      return ok({});
    }
    if (a === "issues" && parts.length === 1) {
      const label = q("labels");
      return ok([...this.pulls].filter(([, p]) => p.state === "open" && p.labels.includes(label ?? "")).map(([n]) => ({ number: n, pull_request: {} })));
    }
    if (a === "issues" && c === "labels" && method === "POST") {
      const p = this.pulls.get(Number(b));
      if (!p) return httpError(404, "Not Found");
      const label = fields.get("labels[]") ?? "";
      if (!p.labels.includes(label)) p.labels.push(label);
      this.log.push(`label #${b}`);
      return ok([{ name: label }]);
    }
    if (a === "issues" && c === "labels" && method === "DELETE") {
      if (this.unreadable.includes("unlabel")) return httpError(502, "Bad Gateway");
      const p = this.pulls.get(Number(b));
      const name = (parts[3] ?? "").replaceAll("%3A", ":");
      if (!p || !p.labels.includes(name)) return httpError(404, "Label does not exist");
      p.labels = p.labels.filter((l) => l !== name);
      this.log.push(`unlabel #${b}`);
      return ok([]);
    }
    if (a === "labels" && method === "POST") {
      const name = fields.get("name") ?? "";
      if (this.labels.includes(name)) return httpError(422, "Validation Failed");
      this.labels.push(name);
      return ok({});
    }
    if (a === "git" && b === "refs" && parts.length === 2 && method === "POST") {
      const name = fields.get("ref") ?? "";
      if (gitOut(this.origin, ["rev-parse", "--verify", name]) !== undefined) return httpError(422, "Reference already exists");
      git(this.origin, ["update-ref", name, fields.get("sha") ?? ""]);
      return ok({ ref: name });
    }
    if (a === "git" && b === "refs" && c === "heads" && method === "DELETE") {
      const branch = parts.slice(3).join("/");
      gitOut(this.origin, ["update-ref", "-d", `refs/heads/${branch}`]);
      // GitHub closes a PR whose head branch is deleted.
      for (const p of this.pulls.values()) if (p.branch === branch && p.state === "open") Object.assign(p, { state: "closed", closedAt: new Date(this.now()).toISOString() });
      return ok(null);
    }
    if (a === "git" && b === "ref" && c === "heads") {
      const sha = this.headOf(parts.slice(3).join("/"));
      return sha ? ok({ object: { sha } }) : httpError(404, "Not Found");
    }
    if (a === "git" && b === "commits" && c !== undefined && method === "GET") {
      const tree = gitOut(this.origin, ["rev-parse", `${c}^{tree}`]);
      if (tree === undefined) return httpError(404, "Not Found");
      const parents = git(this.origin, ["log", "-1", "--format=%P", c]).split(" ").filter(Boolean);
      return ok({ sha: c, tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) });
    }
    if (a === "git" && b === "matching-refs") {
      const prefix = parts.slice(3).join("/");
      const refs = git(this.origin, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
      return ok(refs.split("\n").filter((r) => r.startsWith(`refs/heads/${prefix}`)).map((ref) => ({ ref })));
    }
    if (a === "merges" && method === "POST") {
      const branch = fields.get("base") ?? "";
      const head = fields.get("head") ?? "";
      const onto = this.headOf(branch);
      if (!onto) return httpError(404, "Base does not exist");
      if (gitOut(this.origin, ["merge-base", "--is-ancestor", head, onto]) !== undefined) return ok(null);
      const sha = this.merged(onto, head, [onto, head], fields.get("commit_message") ?? "merge");
      if (sha === undefined) return httpError(409, "Merge conflict");
      git(this.origin, ["update-ref", `refs/heads/${branch}`, sha]);
      return ok({ sha });
    }
    if (a === "compare" && diff) return { exitCode: 0, stdout: `${git(this.origin, ["diff", parts.slice(1).join("/")])}\n`, stderr: "" };
    if (a === "compare") {
      const [from, head] = parts.slice(1).join("/").split("...") as [string, string];
      const base = git(this.origin, ["merge-base", from, head]);
      const list = git(this.origin, ["rev-list", "--reverse", `${base}..${head}`])
        .split("\n")
        .filter(Boolean)
        .map((sha) => ({ sha, commit: { message: git(this.origin, ["log", "-1", "--format=%B", sha]) } }));
      const committed = (sha: string) => ({ sha: git(this.origin, ["rev-parse", sha]), commit: { committer: { date: git(this.origin, ["log", "-1", "--format=%cI", sha]) } } });
      return ok({ base_commit: committed(from), merge_base_commit: { ...committed(base), sha: base }, total_commits: list.length, commits: list, files: this.changed(base, head) });
    }
    if (a === "commits" && parts.length === 1 && method === "GET") {
      const shas = git(this.origin, ["log", "--format=%H", `-${q("per_page") ?? "30"}`, q("sha") ?? "main"]).split("\n");
      return ok(shas.map((sha) => ({ sha })));
    }
    if (a === "commits" && c === "pulls") {
      const sha = git(this.origin, ["rev-parse", b!]);
      return pullsOf((p) => p.merged && p.mergeSha === sha);
    }
    if (a === "commits" && c === "check-suites") return ok({ total_count: this.suites.length, check_suites: this.suites });
    if (a === "commits" && c === "check-runs") {
      if (this.runs) {
        // GitHub names the commit each run is on, as main's CI read takes it.
        const head = this.headOf(b!) ?? b!;
        // `check_name` (with `filter=all`): every run of that check, each attempt of its job.
        const name = q("check_name");
        const runs = this.failingAgain(this.runs(b!) as Record<string, unknown>[]).filter((r) => name === undefined || r.name === decodeURIComponent(name));
        return ok({ check_runs: runs.map((r) => ({ head_sha: head, ...r })) });
      }
      if (this.noCi) return ok({ total_count: 0, check_runs: [] });
      const red = this.red(b!);
      return ok({
        check_runs: [{ id: 1, name: "ci", status: "completed", conclusion: red ? "failure" : "success", html_url: `https://github.com/${REPO}/actions/runs/1` }],
      });
    }
    if (a === "commits" && c === "status") {
      const own = this.statuses.filter(([s]) => s === b).map(([, context, state]) => ({ context, state }));
      const onMain = this.mainProvider.length > 0 && this.mainCommits().has(b!);
      const theirs = ([...(this.provider?.(this.headOf(b!) ?? b!) ?? []), ...(onMain ? this.mainProvider : [])] as [string, string, number?][]).map(([context, state, at]) => ({ context, state, target_url: `https://ci.example.invalid/${context}`, ...(at !== undefined && { updated_at: new Date(at).toISOString() }) }));
      return ok({ sha: this.headOf(b!) ?? b!, statuses: [...own, ...theirs] });
    }
    if (a === "commits" && parts.length === 2 && diff) return { exitCode: 0, stdout: `${git(this.origin, ["diff", `${b}^`, b!])}\n`, stderr: "" };
    if (a === "commits" && parts.length === 2) return ok({ files: gitOut(this.origin, ["rev-parse", "--verify", "-q", `${b}^`]) === undefined ? [] : this.changed(`${b}^`, b!) });
    if (a === "activity") return ok(this.activity(q("ref") && decodeURIComponent(q("ref")!)));
    if (a === "issues" && c === "events") {
      if (q("page") !== "1") return ok([]);
      const n = Number(b);
      const out = this.pullEvents
        .filter(([pr]) => pr === n)
        .map(([, event, at, label, actor]) => ({
          event,
          created_at: at,
          ...(label !== undefined ? { label: { name: label } } : {}),
          ...(actor !== undefined ? { actor: { login: actor } } : {}),
        }));
      const prefix = `${n}:`;
      for (const [k, actor] of this.labelActors) {
        if (!k.startsWith(prefix)) continue;
        out.push({ event: "labeled", created_at: new Date(this.now()).toISOString(), label: { name: k.slice(prefix.length) }, actor: { login: actor } });
      }
      return ok(out);
    }
    if (a === "statuses" && method === "POST") {
      this.statuses.push([b!, fields.get("context") ?? "", fields.get("state") ?? ""]);
      this.log.push(`status ${fields.get("context")} ${fields.get("state")} ${b}`);
      return ok({ state: fields.get("state") });
    }
    if (a === "actions" && b === "workflows") {
      if (this.unreadable.includes("deny-workflows")) return httpError(403, "Forbidden");
      if (this.unreadable.includes("omit-workflows")) return ok({});
      if (this.unreadable.includes("workflows")) return httpError(502, "Bad Gateway");
      return ok(
        this.noCi
          ? { total_count: 1, workflows: [{ name: "Dependabot Updates", path: "dynamic/dependabot/dependabot-updates", state: "active" }] }
          : { total_count: 1 + this.moreWorkflows.length, workflows: [{ name: "CI", path: ".github/workflows/ci.yml", state: this.workflowState }, ...this.moreWorkflows].slice((Number(q("page") ?? 1) - 1) * 100, Number(q("page") ?? 1) * 100) },
      );
    }
    if (a === "actions" && b === "runs" && q("head_sha") !== undefined) {
      return ok({ workflow_runs: [...this.runEvents.map(([id, event, workflow_id]) => ({ id, event, workflow_id })), ...this.shaRuns(q("head_sha")!)] });
    }
    if (a === "actions" && b === "runs" && parts.length === 3) {
      const run = this.workflowRuns.get(Number(c));
      return run === undefined ? httpError(404, "Not Found") : ok(run);
    }
    if (a === "actions" && b === "runs" && parts[3] === "cancel" && method === "POST") {
      this.log.push(`cancel run ${c}`);
      return this.cancelReply(Number(c)) ?? ok({});
    }
    if (a === "actions" && b === "runs" && parts[3] === "rerun-failed-jobs" && method === "POST") {
      this.failedReruns.push(Number(c));
      this.log.push(`rerun failed jobs of run ${c}`);
      return ok({});
    }
    if (a === "actions" && b === "runs" && parts[3] === "rerun" && method === "POST") {
      this.runReruns.push(Number(c));
      this.log.push(`rerun run ${c}`);
      return ok({});
    }
    if (a === "actions" && b === "runs") return ok({ workflow_runs: [] });
    if (a === "actions" && b === "jobs" && parts[3] === "logs" && method === "GET") {
      const log = this.jobLogs.get(Number(c));
      if (log === undefined) return httpError(404, "Not Found");
      // gh 2.102.0's answer, read on a fleetd job's log on 2026-11-12: exit 1, nothing on stdout.
      if (log.includes("\u001b") && !this.oldGh && !args.includes(ALLOW_ESCAPES)) {
        return { exitCode: 1, stdout: "", stderr: `the response contains terminal escape sequences; pass ${ALLOW_ESCAPES} to output it anyway\n` };
      }
      return { exitCode: 0, stdout: log, stderr: "" };
    }
    // As GitHub answered for a job of 2026-12-25 cut off at 15 minutes; a cancelled one has the second note alone.
    if (a === "check-runs" && c === "annotations") {
      const notes = [...(this.cutOff.has(Number(b)) ? ["The job has exceeded the maximum execution time of 15m0s"] : []), "The operation was canceled."];
      return ok(notes.map((message) => ({ path: ".github", annotation_level: "failure", message })));
    }
    if (a === "actions" && b === "jobs" && parts[3] === "rerun" && method === "POST") {
      this.reruns.push(Number(c));
      this.log.push(`rerun ${c}`);
      return ok({});
    }
    if (a === "branches" && this.unreadable.includes("branch")) return httpError(403, "Forbidden");
    if (a === "branches" && this.unreadable.includes("contexts")) return ok({ name: "main", protected: true, protection: { enabled: true } });
    if (a === "branches" && this.classicChecks) return ok({ name: "main", protected: true, protection: { enabled: true, required_status_checks: { contexts: this.classicChecks } } });
    if (a === "branches") return ok({ name: "main", protected: false, protection: { enabled: false, required_status_checks: { contexts: [] } } });
    if (a === "rules") {
      if (this.planless) return httpError(403, "Upgrade to GitHub Pro or make this repository public to enable this feature.");
      if (this.unreadable.includes("omit-rules")) return ok({});
      if (this.unreadable.includes("rules")) return httpError(403, "Resource not accessible by integration");
      const rules: unknown[] = [...this.moreRules];
      if (this.required.length > 0) {
        rules.push({ type: "required_status_checks", ruleset_id: 1, parameters: { required_status_checks: this.required.map((context) => ({ context })) } });
      }
      const ap = this.approvals;
      if ((ap && !ap.classic) || this.ruleMethods) {
        const review = ap && !ap.classic;
        const parameters: Record<string, unknown> = {
          required_approving_review_count: review && !ap.codeOwners ? (ap.count ?? 1) : 0,
          dismiss_stale_reviews_on_push: review && ap.dismissStale === true,
          require_code_owner_review: review && ap.codeOwners === true,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
        };
        if (this.ruleMethods) parameters.allowed_merge_methods = this.ruleMethods;
        rules.push({ type: "pull_request", ruleset_id: 2, parameters });
      }
      return ok(rules);
    }
    if (a === "contents") {
      const at = q("ref") ?? "main";
      const file = parts.slice(1).join("/");
      if (file === ".fleetd/train.json" && this.unreadable.includes("deny-settings")) return httpError(403, "Forbidden");
      if (file === ".fleetd/train.json" && this.unreadable.includes("empty-settings")) return ok({ fastChecks: [] });
      if (file === ".fleetd/train.json" && this.unreadable.includes("train.json")) return httpError(502, "Bad Gateway");
      const object = `${at.match(/^[0-9a-f]{40}$/) ? at : `refs/heads/${at}`}:${file}`;
      const kind = gitOut(this.origin, ["cat-file", "-t", object]);
      if (kind === "blob") return { exitCode: 0, stdout: git(this.origin, ["show", object]), stderr: "" };
      if (kind === "tree") {
        return ok(
          git(this.origin, ["ls-tree", "--name-only", object])
            .split("\n")
            .map((n) => ({ name: n, path: `${file}/${n}`, type: "file" })),
        );
      }
      return httpError(404, "Not Found");
    }
    return httpError(404, "Not Found");
  }
}

/** The tasks, workstreams, events and wakes around the train. */
export class FakeHost implements TrainHost {
  readonly tasks = new Map<string, TaskView>();
  readonly sends: [string, string][] = [];
  /** What each ended task still waits on (its wait_ci, a Monitor), by task. */
  readonly waits = new Map<string, string>();
  /** The messages kept for a waiting task's next run, without starting it. */
  readonly held: [string, string][] = [];
  readonly events: EventView[] = [];
  readonly wakes: string[] = [];
  /** The lines the train posted in the project's chat. */
  readonly told: string[] = [];
  readonly orders: [string, string][] = [];
  readonly branches = new Map<string, string>();
  /** The commands the train ran on a node, each its argv. */
  readonly nodeRuns: string[][] = [];
  wsClosed = false;
  /** The bot's Who merges and risk rules; undefined: the host has none to give, and fleetd merges. */
  who: { merges: Merger; rules: RiskRules } | undefined;
  /** How the bot's PRs merge; undefined: "Test, then merge". */
  mode: MergeMode | undefined;
  /** Why the workspace's train holds, as a moved workspace's (`moveHold`); undefined: it runs. */
  movedTo: string | undefined;
  private listeners: (() => void)[] = [];

  eventsOf(type: string): any[] {
    return this.events.filter((e) => e.eventType === type).map((e) => e.data);
  }

  task(taskId: string) {
    return this.tasks.get(taskId);
  }
  /** The models the person picked that reviews run on: the bot's Agents pick, on Auto Opus 5.5. */
  picked: RunsOn[] = [{ model: "claude-opus-5-5", fast: false, effort: "high" }];
  offeredModels() {
    return this.picked.map(({ model, effort }) => ({ id: model, name: model, company: companyOf(model), efforts: [effort], defaultEffort: effort }));
  }
  assignedReviewers(): RunsOn[] | undefined {
    return this.picked;
  }
  moved(): string | undefined {
    return this.movedTo;
  }
  writers(): [string, string][] {
    return [...this.branches].filter(([id]) => {
      const t = this.tasks.get(id);
      return t !== undefined && t.kind === "write" && ["running", "idle", "done"].includes(t.state);
    });
  }
  async messageTask(_r: ProjectRef, _by: string, taskId: string, text: string) {
    this.sends.push([taskId, text]);
  }
  waitingOn(taskId: string, except?: string) {
    const w = this.tasks.get(taskId)?.state === "done" ? this.waits.get(taskId) : undefined;
    // A test's "wait_ci on <url>" is that one wait, as Tasks names it.
    return except !== undefined && (w === `wait_ci on ${except}` || w === `wait_ci on ${except} (merge)`) ? undefined : w;
  }
  async holdMessage(_r: ProjectRef, _by: string, taskId: string, text: string) {
    this.held.push([taskId, text]);
  }
  async cancelTask(_r: ProjectRef, _by: string, taskId: string, reason: string) {
    const t = this.tasks.get(taskId);
    if (t) {
      t.state = "cancelled";
      t.resultTail = reason;
    }
  }
  readonly spawns: ReviewSpawn[] = [];
  /** When set, why a review spawn it names fails at once, as Tasks gives a task that couldn't start. */
  reviewSpawnFails: ((spawn: ReviewSpawn) => string | undefined) | undefined;
  async spawnReview(spawn: ReviewSpawn): Promise<TaskView> {
    const fails = this.reviewSpawnFails?.(spawn);
    const task: TaskView = {
      taskId: `T${50 + this.spawns.length}`,
      projectRef: spawn.projectRef,
      workstreamId: spawn.workstreamId,
      kind: "review",
      state: fails === undefined ? "running" : "failed",
      prUrl: spawn.pr,
      ...(fails === undefined ? {} : { resultTail: fails }),
    };
    this.spawns.push(spawn);
    this.tasks.set(task.taskId, task);
    return task;
  }
  /** The write tasks the train started, each for a PR whose writer can't go on. */
  readonly writerSpawns: WriterSpawn[] = [];
  /** When set, why Tasks refuses the train's writer spawns. */
  writerRefusal: string | undefined;
  async spawnWriter(spawn: WriterSpawn): Promise<TaskView> {
    if (this.writerRefusal !== undefined) throw new Error(this.writerRefusal);
    const task: TaskView = { taskId: `T${70 + this.writerSpawns.length}`, projectRef: spawn.projectRef, workstreamId: spawn.workstreamId, kind: "write", state: "running" };
    this.writerSpawns.push(spawn);
    this.tasks.set(task.taskId, task);
    return task;
  }
  orderBusy(_projectRef: ProjectRef, id: string): boolean {
    return [...this.tasks.values()].some(task => task.workstreamId === id && ["queued", "running", "idle"].includes(task.state));
  }
  /** Fix/scheduled orders (`this.orders`) closed via `closeOrder`, by id -> reason. */
  readonly closedOrders = new Map<string, string>();
  workstream(id: string): WorkstreamView | undefined {
    const n = Number(id.slice(1));
    if (n >= 100 && n - 100 < this.orders.length) {
      return {
        workstreamId: id,
        projectRef: PROJECT,
        hasBrief: true,
        open: !this.closedOrders.has(id),
        fromFix: this.orders[n - 100]![0].startsWith("train-fix:"),
      };
    }
    const briefed = this.briefed.get(id);
    if (briefed) return { workstreamId: id, projectRef: PROJECT, hasBrief: true, open: briefed.closed === undefined, fromLabel: isLabelBrief(briefed.brief) };
    return id === WS ? { workstreamId: WS, projectRef: PROJECT, hasBrief: true, open: !this.wsClosed } : undefined;
  }
  appendEvent(_r: ProjectRef, eventType: string, _summary: string, data: unknown) {
    this.events.push({ seq: this.events.length + 1, eventType, data });
    const ls = this.listeners;
    this.listeners = [];
    for (const l of ls) l();
  }
  eventsHead() {
    return this.events.length;
  }
  async eventsWait(cursor: number, types: string[], _timeoutSec: number, signal?: AbortSignal) {
    for (;;) {
      if (this.events.length > cursor || signal?.aborted) {
        return { events: this.events.filter((e) => e.seq > cursor && types.includes(e.eventType)), cursor: this.events.length };
      }
      await new Promise<void>((resolve) => {
        this.listeners.push(resolve);
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  }
  projectRoot(r: ProjectRef) {
    return r.projectId === "removed" ? undefined : "/srv/storefront";
  }
  githubRepos(): [string, ProjectRef][] {
    return [];
  }
  repoProjects(): ProjectRef[] {
    return [];
  }
  /** A clone of the origin the train's node commands run in for real; unset, the node runs none. */
  checkout?: string;
  async nodeRun(_checkout: ProjectRef, _cwd: string, argv: string[]): Promise<NodeRun> {
    this.nodeRuns.push(argv);
    if (this.checkout === undefined) throw new Error("no checkout");
    const r = Bun.spawnSync(argv, { cwd: this.checkout, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
    return { exitCode: r.exitCode, outputTail: `${r.stdout}${r.stderr}` };
  }
  async wakeLead(_r: ProjectRef, line: string, _start?: "review", _order?: string, notice?: Parameters<TrainHost["wakeLead"]>[4]) {
    this.wakes.push(line);
    if (typeof notice === "object") notice.accepted();
  }
  /** Chat notes written by the lead, for hold-renewal tests. */
  readonly leadNotes: { text: string; atMs: number }[] = [];
  leadNoteAfter(_r: ProjectRef, prNumber: number, prUrl: string, sinceMs: number): number | undefined {
    let newest: number | undefined;
    for (const note of this.leadNotes) {
      if (note.atMs > sinceMs && mentionsPr(note.text, prNumber, prUrl)) {
        newest = newest === undefined ? note.atMs : Math.max(newest, note.atMs);
      }
    }
    return newest;
  }
  whoMerges(): { merges: Merger; rules: RiskRules } {
    return this.who ?? { merges: "fleetd", rules: { itself: [], person: [] } };
  }
  mergeMode(): MergeMode {
    return this.mode ?? "test_first";
  }
  tellPerson(_r: ProjectRef, text: string) {
    this.told.push(text);
  }
  async branchPrefix() {
    return "fleetd/";
  }
  /** Orders opened with a brief (a PR's fleetd-train label), by id: their brief, and whether they were closed and why. */
  readonly briefed = new Map<string, { requestId: string; brief: Brief; closed?: string; stopped?: boolean }>();
  async openBriefedOrder(_r: ProjectRef, _text: string, requestId: string, brief: Brief) {
    // As the intake: a stopped order of the request is final.
    const stopped = [...this.briefed].find(([, o]) => o.requestId === requestId && o.stopped);
    if (stopped) return { workstreamId: stopped[0], stopped: true as const };
    // As the intake: the open order of the request, else a new one (its PR closed, then reopened).
    const found = [...this.briefed].find(([, o]) => o.requestId === requestId && o.closed === undefined);
    if (found) return { workstreamId: found[0] };
    const id = `W${200 + this.briefed.size}`;
    this.briefed.set(id, { requestId, brief });
    return { workstreamId: id };
  }
  async closeOrder(_r: ProjectRef, workstreamId: string, reason: string) {
    const o = this.briefed.get(workstreamId);
    if (o) {
      o.closed = reason;
      return;
    }
    const n = Number(workstreamId.slice(1));
    if (n >= 100 && n - 100 < this.orders.length) {
      this.closedOrders.set(workstreamId, reason);
      return;
    }
    throw new Error(`no order ${workstreamId}`);
  }
  async openOrder(_r: ProjectRef, text: string, requestId: string) {
    let n = this.orders.findIndex(([r]) => r === requestId);
    if (n < 0) {
      this.orders.push([requestId, text]);
      n = this.orders.length - 1;
    }
    return `W${100 + n}`;
  }
  landingsWatched() {
    return false;
  }
  /** The spans the train wrote, in order. */
  spans: Parameters<TimeSink["span"]>[0][] = [];
  time(): TimeSink | undefined {
    return {
      span: (s) => void this.spans.push(s),
      close: (prefix, atMs) => {
        for (const s of this.spans) if (s.endMs === undefined && String(s.srcKey).startsWith(prefix)) s.endMs = atMs;
      },
    };
  }
  /** The write tasks under way, with what each was asked. */
  readonly underWay: WorkView[] = [];
  prWriters(change: Change, after: number) {
    return this.underWay.filter(task => task.workstreamId === change.workstreamId && Number(task.taskId.slice(1)) > after)
      .sort((left, right) => Number(right.taskId.slice(1)) - Number(left.taskId.slice(1)));
  }
  tasksUnderWay(): WorkView[] {
    return this.underWay;
  }
}

/** A gate that approves each Change's patch at once, as task T9's clean review. */
export class CleanGate implements ReviewGate {
  reviewed: string[] = [];
  blocking = new Set<string>();
  blocked = (change: Change): boolean => this.blocking.has(change.changeId);
  async review(change: Change): Promise<Verdict> {
    this.reviewed.push(change.changeId);
    if (this.blocking.has(change.changeId)) return { kind: "blocked" };
    return change.patchId === undefined
      ? { kind: "pending" }
      : { kind: "ready", reviews: [{ taskId: "T9", prHeadSha: change.headSha, patchId: change.patchId, blocking: 0, nonBlocking: 0 }] };
  }
  again(change: Change) {
    return this.review(change);
  }
  rereview() {
    return false;
  }
  async resolved(): Promise<string | undefined> {
    return undefined;
  }
}

class ManualClock {
  constructor(public ms: number) {}
  now() {
    return this.ms;
  }
}

/** An origin with `main`, the author's clone, the fakes and a train that steps only when the test says. */
export class Kit {
  readonly dir: string;
  readonly origin: string;
  readonly clone: string;
  readonly gh: FakeGh;
  readonly host = new FakeHost();
  readonly gate = new CleanGate();
  readonly clock = new ManualClock(Date.parse("2026-10-17T10:00:00Z"));
  readonly db = HubDb.memory();
  readonly train: Train;
  private readonly options: Partial<TrainOptions>;
  /** What the train runs as `gh`: the fake, or a stand-in around it. */
  readonly runner: GhRunner;

  /** `wrap`, when given, puts a stand-in between the train and the fake GitHub. */
  constructor(options: Partial<TrainOptions> = {}, wrap?: (gh: FakeGh, now: () => number) => GhRunner) {
    this.dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-bun-train-"));
    this.origin = join(this.dir, "origin.git");
    this.clone = join(this.dir, "clone");
    git(this.dir, ["init", "-q", "--bare", "-b", "main", this.origin]);
    // Each branch's pushes, as GitHub's activity lists them.
    appendFileSync(join(this.origin, "config"), "[core]\n\tlogAllRefUpdates = true\n");
    git(this.dir, ["clone", "-q", this.origin, this.clone]);
    writeFileSync(join(this.clone, "README.md"), "storefront\n");
    git(this.clone, ["add", "-A"]);
    git(this.clone, ["commit", "-q", "-m", "init"]);
    git(this.clone, ["push", "-q", "origin", "HEAD:main"]);
    const clock = this.clock;
    this.gh = new FakeGh(this.origin, () => clock.ms);
    this.runner = wrap ? wrap(this.gh, () => clock.ms) : this.gh;
    this.options = {
      autoRun: false,
      pollIntervalMs: 1000,
      // Each wait moves the clock, so CI timeouts come without sleeping.
      sleep: async (ms) => {
        clock.ms += ms;
        await Bun.sleep(0);
      },
      ...options,
    };
    this.train = this.newTrain();
  }

  private newTrain(): Train {
    const train = new Train(this.host, this.clock, this.db, this.runner, this.options);
    train.gate = this.gate;
    this.trains.push(train);
    return train;
  }

  private readonly trains: Train[] = [];

  /** A new train on this kit's database, GitHub and host, as after a hub restart; the old ones stopped. */
  restarted(): Train {
    for (const t of this.trains) t.stop();
    return this.newTrain();
  }

  /** Commits `files` (path → text) onto main, as a push to it. */
  commitMain(files: Record<string, string>): void {
    git(this.clone, ["fetch", "-q", "origin"]);
    git(this.clone, ["checkout", "-q", "-B", "main", "origin/main"]);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(this.clone, path, ".."), { recursive: true });
      writeFileSync(join(this.clone, path), text);
    }
    git(this.clone, ["add", "-A"]);
    git(this.clone, ["commit", "-q", "-m", `main: ${Object.keys(files).join(", ")}`]);
    git(this.clone, ["push", "-q", "origin", "main:main"]);
  }

  /** The repo's `.fleetd/train.json` on main: its fast checks and the ones left for after the merge. */
  trainFile(fast: string[], afterMerge: string[] = []): void {
    this.commitMain({ ".fleetd/train.json": JSON.stringify({ fastChecks: fast, afterMerge }) });
    for (const t of this.trains) t.repoChecks.clear();
  }

  done(): void {
    for (const t of this.trains) t.stop();
    this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** A write task, and its PR #`n` from `branch` with `files` (path → text) committed on main's head. */
  pr(n: number, branch: string, files: Record<string, string>, extra: Partial<FakePull> = {}): string {
    git(this.clone, ["fetch", "-q", "origin"]);
    git(this.clone, ["checkout", "-q", "-B", branch, "origin/main"]);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(this.clone, path, ".."), { recursive: true });
      writeFileSync(join(this.clone, path), text);
    }
    git(this.clone, ["add", "-A"]);
    git(this.clone, ["commit", "-q", "-m", `change ${branch}`]);
    git(this.clone, ["push", "-q", "-f", "origin", `${branch}:${branch}`]);
    this.gh.pulls.set(n, { repo: REPO, branch, base: "main", title: `PR ${n}`, body: "", state: "open", merged: false, mergeable: true, labels: [], draft: false, comments: [], ...extra });
    const taskId = `T${n}`;
    this.host.tasks.set(taskId, { taskId, projectRef: PROJECT, workstreamId: WS, kind: "write", state: "done", prUrl: `https://github.com/${REPO}/pull/${n}` });
    return `https://github.com/${REPO}/pull/${n}`;
  }

  /** Enqueues PR `n` as its task's. */
  enqueue(n: number): Promise<Change> {
    return this.train.enqueue(PROJECT, { taskId: `T${n}`, prUrl: `https://github.com/${REPO}/pull/${n}` });
  }

  /** Steps the repo's train until it takes nothing more, at most `max` passes. */
  async settle(max = 10): Promise<void> {
    for (let i = 0; i < max; i++) {
      this.clock.ms += 61_000;
      if (!(await this.train.step(REPO))) return;
    }
  }

  change(n: number): Change {
    return this.train.records.latestFor(REPO, n)!;
  }

  /** A person approves PR `n` on GitHub. */
  approve(n: number): void {
    this.gh.pulls.get(n)!.approved = true;
  }

  /** Posts a comment on PR `n` stamped at the kit's current clock time. */
  comment(n: number, body: string): void {
    const p = this.gh.pulls.get(n)!;
    const at = new Date(this.clock.ms).toISOString();
    p.commentEntries ??= p.comments.map((existing) => ({ body: existing, createdAt: at }));
    p.comments.push(body);
    p.commentEntries.push({ body, createdAt: at });
  }

  mainLog(): string[] {
    return git(this.origin, ["log", "--format=%s", "main"]).split("\n");
  }
}

/** Steps `train` `n` times on `REPO`, advancing the kit's clock 61 s each pass. */
export async function passes(k: Kit, n: number, train = k.train): Promise<void> {
  for (let i = 0; i < n; i++) {
    k.clock.ms += 61_000;
    await train.step(REPO);
  }
}

/** A workflow job check run on `REPO` under Actions run `run`; running when `conclusion` is undefined. */
export const job = (id: number, run: number, name: string, conclusion?: string, at?: string) => ({
  id,
  name,
  status: conclusion === undefined ? "in_progress" : "completed",
  conclusion: conclusion ?? null,
  ...(at !== undefined ? { started_at: at, completed_at: conclusion === undefined ? null : at } : {}),
  html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${id}`,
});

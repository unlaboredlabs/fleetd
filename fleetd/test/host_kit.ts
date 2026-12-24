// A stand-in for a git host that can't do all GitHub does, over the train's kit: the same origin, PRs and CI, asked by
// the host's own repo name. What the host's facts say it can't do it answers so or throws, as its real client does, and
// its merge takes no message and pins the base it is given.
import { join } from "node:path";
import type { CheckRun } from "../src/hub/train/checks.ts";
import { landedAs } from "../src/hub/train/host_rules.ts";
import { GhError, type HostApi, type MergeOutcome, UNSUPPORTED } from "../src/hub/train/host_types.ts";
import type { Train } from "../src/hub/train/service.ts";
import { commitDiff } from "../src/node/actions/commit_diff.ts";
import type { Change } from "../src/shared/contracts.ts";
import { hostOf, prUrl, repoOfKey } from "../src/shared/git_host.ts";
import { type FakePull, git, Kit, PROJECT, REPO } from "./train_kit.ts";

export type Other = "gitcafe" | "origin";
const KEYS: Record<Other, string> = { gitcafe: "git.cafe", origin: "origin.cursor.com" };

const CANT = ["updateBranch", "createBranch", "mergeInto", "revertPull", "turnOffStrict", "scheduledRuns", "workflowRun", "runJobs", "rerunJob", "rerunFailedJobs", "rerunRun", "cancelRun", "createRepo"];
const NO_DIFF = ["diff", "patchId", "patchIdFrom", "commitPatchId"];

/** These hosts read the checks of a commit by its whole id: neither takes a branch's name, as GitHub does. */
function oid(sha: string): string {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw GhError.failed("invalid commit ID");
  return sha;
}

export class HostKit extends Kit {
  readonly repo: string;
  /** The checkout the bot's machine has of it. */
  readonly work: string;
  /** The checks on a head; green `ci` unless a test says otherwise. */
  checks: (sha: string) => CheckRun[] = (sha) => [this.check(sha, "ci", "success")];
  /** What the base's rules read as, on top of the kit's; `blocks`: one no PR can meet, which its client throws. */
  rules: { approval?: boolean; blocks?: string } = {};
  /** The host's word on a PR's required review. */
  decision: string | undefined;
  /** What happens at the next merges instead: an answer, or a throw. `land` merges it for real. */
  readonly answers: ((land: () => Promise<MergeOutcome>) => Promise<MergeOutcome>)[] = [];
  /** Each merge asked for: the PR, the head, the base it was checked on. */
  readonly merges: { n: number; sha: string; message: unknown; base: { ref: string; sha: string } | undefined }[] = [];
  /** Each re-run asked for: the run's or the check's id. */
  readonly again: number[] = [];
  /** The re-run's answer, when it isn't taken. */
  refuseAgain: Error | undefined;
  /** What happens as a re-run is asked for, before its answer. */
  asking: (() => Promise<void>) | undefined;
  /** What a red job printed, where its log can be read. */
  jobLog: string | undefined;
  /** How many more reads of what landed fail. */
  unreadLandings = 0;
  /** Whether the bot's machine is online. */
  online = true;
  private now_: Train;

  constructor(readonly id: Other, ...rest: ConstructorParameters<typeof Kit>) {
    super(...rest);
    this.repo = repoOfKey(`${KEYS[id]}/${REPO}`)!;
    this.work = join(this.dir, "work");
    git(this.dir, ["clone", "-q", this.origin, this.work]);
    this.now_ = this.train;
    this.train.connect(id, this.client());
    this.host.checkout = this.work;
    const run = this.host.nodeRun.bind(this.host);
    this.host.nodeRun = async (...a) => {
      if (!this.online) throw new Error("devbox is offline");
      return run(...a);
    };
    this.host.githubRepos = () => [[this.repo, PROJECT]];
    this.host.repoProjects = () => [PROJECT];
    Object.assign(this.host, {
      commitDiff: async (_at: unknown, _login: unknown, sha: string, from?: string) => {
        if (!this.online) throw new Error("devbox is offline");
        return commitDiff(this.work, sha, from);
      },
    });
  }

  /** A finished check of a workflow run, or one still going without a `conclusion`. Ids are the host's: times. */
  check(sha: string, name: string, conclusion?: string, at = Date.parse("2026-10-17T09:59:00Z")): CheckRun {
    const stamp = new Date(at).toISOString();
    return {
      id: at,
      name,
      head_sha: sha,
      status: conclusion === undefined ? "in_progress" : "completed",
      conclusion: conclusion ?? null,
      started_at: stamp,
      completed_at: conclusion === undefined ? null : stamp,
      ...(this.id === "gitcafe" ? { run_id: at } : {}),
    };
  }

  /** The host's client. */
  private client(): HostApi {
    const own: Record<string, unknown> = {
      checkRuns: async (_r: string, sha: string) => this.checks(oid(sha)),
      allCheckRuns: async (_r: string, sha: string) => this.checks(oid(sha)),
      checkAttempts: async () => {
        throw GhError.failed("the host lists no attempts");
      },
      shaRuns: async () => [],
      shaRunEvents: async () => [],
      reviewDecision: async () => this.decision,
      ciConfig: async (...a: Parameters<HostApi["ciConfig"]>) => {
        if (this.rules.blocks !== undefined) throw GhError.failed(this.rules.blocks);
        const read = await this.now_.github.ciConfig(REPO, a[1], a[2]);
        return { ...read, rules: { ...read.rules, approval: this.rules.approval ?? read.rules.approval } };
      },
      merge: async (...[, n, sha, message, , base]: Parameters<HostApi["merge"]>): Promise<MergeOutcome> => {
        this.merges.push({ n, sha, message, base });
        const land = async (): Promise<MergeOutcome> => {
          if (base && this.gh.headOf(base.ref) !== base.sha) return { kind: "refused", status: 409, message: "Base branch moved" };
          return this.now_.github.merge(REPO, n, sha, undefined, "merge");
        };
        return (this.answers.shift() ?? ((l) => l()))(land);
      },
    };
    own.landed = async (...[, n, sha, base]: Parameters<NonNullable<HostApi["landed"]>>) => {
      if (this.unreadLandings-- > 0) throw new GhError("unavailable", "HTTP 503");
      const p = this.gh.pulls.get(n)!;
      return landedAs(this.repo, { sha, base }, {
        merged: p.merged,
        merge_commit_sha: p.mergeSha,
        head: { sha: this.head(n) },
        base: { ref: p.base },
        ...(p.mergeSha ? { on: git(this.origin, ["rev-parse", `${p.mergeSha}^1`]) } : {}),
      });
    };
    own.jobLog = async () => this.jobLog ?? UNSUPPORTED;
    own[this.id === "gitcafe" ? "rerunRun" : "rerunJob"] = async (_r: string, id: number) => {
      this.again.push(id);
      await this.asking?.();
      if (this.refuseAgain) throw this.refuseAgain;
    };
    const named = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(named);
      const head = (v as { head?: { repo?: { full_name?: string } } } | null)?.head;
      return head?.repo?.full_name === REPO ? { ...(v as object), head: { ...head, repo: { full_name: this.repo } } } : v;
    };
    return new Proxy({} as HostApi, {
      get: (_t, key: string) => {
        if (own[key]) return own[key];
        if (CANT.includes(key)) return async () => UNSUPPORTED;
        if (NO_DIFF.includes(key)) return async () => { throw GhError.failed(`${hostOf(this.repo).name} gives no whole diff`); };
        const ask = Reflect.get(this.now_.github, key) as ((...a: unknown[]) => unknown) | undefined;
        if (typeof ask !== "function") return ask;
        return (...a: unknown[]) => {
          const out = ask.apply(this.now_.github, a.map((x) => (x === this.repo ? REPO : x)));
          return out instanceof Promise ? out.then(named) : out;
        };
      },
    });
  }

  override restarted(): Train {
    this.now_ = super.restarted();
    this.now_.connect(this.id, this.client());
    return this.now_;
  }

  override pr(n: number, branch: string, files: Record<string, string>, extra: Partial<FakePull> = {}): string {
    super.pr(n, branch, files, extra);
    const url = prUrl(this.repo, n);
    this.host.tasks.get(`T${n}`)!.prUrl = url;
    return url;
  }

  override enqueue(n: number): Promise<Change> {
    return this.now_.enqueue(PROJECT, { taskId: `T${n}`, prUrl: prUrl(this.repo, n) });
  }

  async step(by = 61_000): Promise<boolean> {
    this.clock.ms += by;
    return this.now_.step(this.repo);
  }

  override async settle(max = 10): Promise<void> {
    for (let i = 0; i < max; i++) if (!(await this.step())) return;
  }

  override change(n: number): Change {
    return this.now_.records.latestFor(this.repo, n)!;
  }

  /** The PRs that landed, in order. */
  landed(): number[] {
    return this.gh.log.filter((l) => l.startsWith("merge #")).map((l) => Number(/#(\d+)/.exec(l)![1]));
  }

  /** PR `n`'s head on the host now. */
  head(n: number): string {
    return this.gh.headOf(this.gh.pulls.get(n)!.branch)!;
  }
}

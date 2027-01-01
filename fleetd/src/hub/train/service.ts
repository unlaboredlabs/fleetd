// The merge train: only fleetd merges. One serial train per repo takes the
// oldest ready Change, has GitHub rebase it onto the latest base (`gh pr update-branch --rebase`), waits for CI on
// that exact head, posts `fleetd/train=success` and squash-merges pinned to the head. Conflicts and red CI go back to
// the task that wrote the code, but a conflict only in generated files, which the train regenerates on a node
// (regen.ts); a merge goes to the lead inline. A PR merged into a guarded base without the train is reported once
// (`pr.merged_outside`); a Change's PR a person merges on GitHub is merged all the same (`mergedOnGitHub`). The
// `hold` label holds one PR. Two or more ready Changes go as one batch (batch.ts).
// The base's own rules on GitHub decide the rest (`rules`): where it requires a person's approval, a PR waits for it
// (person.ts) and PRs merge one at a time, updated by a merge of the base where a push would drop the approval; where
// the repo allows no squash, the train merges by rebase or with a merge commit. Rules it can't read change nothing.
import { githubPrExample, type HostId, hostOf, parsePrUrl as parseAnyPr, prUrl as buildPrUrl } from "../../shared/git_host.ts";
import { tokenHostOf } from "../../shared/git_login.ts";
import type { Change, ChangeReview, ChangeState, KnownHubEventType, Merger, PersonRef, PrHeldFor, ProjectRef, RiskRules } from "../../shared/contracts.ts";
import * as back from "./back.ts";
import { baseTooOld, goesAsItIs, keepBaseIn, takeBaseIn } from "./base_in.ts";
import * as batch from "./batch.ts";
import { stopRuns } from "./batch_runs.ts";
import { noCiMerged, prGaveUp, prLeft, prMerged, prNote, prRefused } from "./events.ts";
import { type Flaky, flakyNote, type Mine, ownTests, ownText, rerunFailed } from "./flaky.ts";
import { type BaseConfig, type BaseRules, type CheckRun, GhError, githubWhy, limitReset, type OpenPull, type Pull, QUALITY_CHECK, QUALITY_PATH, READ_TRIES, type ShaRun, TRAIN_CONTEXT, type TrainGitHub, batchHeads, conflicts, held as isHeld, latest, NEXT_LABEL, labelled as hasLabel, workflowRun } from "./github.ts";
import { connected } from "./connect.ts";
import { type HostApi, hostApi, hostReaders, supported } from "./host_api.ts";
import { awaitsHostChecks, holdsForRules, mergeRefused, namesBase, noBatches, parentFirst, provesApproval, readsMergeBack, rebasesWithGit, UNEXPECTED_LANDING } from "./host_rules.ts";
import { limitNote, limitText } from "./budget.ts";
import type { GhRunner } from "./gh.ts";
import type { TrainHost } from "./host.ts";
import { decide, type MergeDecision, type MergeFile } from "./merge_rules.ts";
import { ciState, GithubSync, type MainCi, mergesOwn, prRunEvents } from "./main_ci.ts";
import { MainRed } from "./main_red.ts";
import { Locks, Mutex, Turn } from "./mutex.ts";
import * as lanes from "./lanes.ts";
import { readFixes, redFixes } from "./red_fix.ts";
import { BEHIND, Lanes } from "./lanes.ts";
import * as next from "./next.ts";
import * as person from "./person.ts";
import * as landing from "./landing.ts";
import { CI_HISTORY, goneText, type History, lastSeen, mayLack, otherCi, reports, type Seen, seenText } from "./other_ci.ts";
import { fixYourPr, type PromptsLike, SHIPPED_PROMPTS } from "./prompts.ts";
import { ChangeRecords, DRAFT, errorText, HEAD_STATES, isDraft, type ListFilter, parsePrUrl, TERMINAL_STATES, WAIT_BACK, WAIT_BASE_IN, WAIT_BLOCKED, WAIT_CI, WAIT_FIXING, WAIT_HOLD, WAIT_LANDING, WAIT_MERGE, WAIT_OWN_RED, WAIT_PERSON, WAIT_REBASE, WAIT_REGEN, WAIT_RULES, WAIT_SCREENS, WAIT_UNSTARTED, WAITING } from "./records.ts";
import { conflicted, forgetRegens, REGEN_RUNNING, type Regenerate, updateWithGit } from "./regen.ts";
import { restack, waitingForBase } from "./restack.ts";
import { type Copies, prHasWorkflow, runsOnPr } from "./pr_workflows.ts";
import { repoChecks, type Cached as RepoChecksCached, type TrainSettings } from "./repo_checks.ts";
import * as reverts from "./reverts.ts";
import {
  allCancelled,
  awaitsChecks,
  closingRefs,
  cancelledRequired,
  CANCELLED_RERUNS,
  type Checks,
  checks,
  failedJobs,
  failureEvidence,
  sameJob,
  Fast,
  gated,
  isRed,
  mustReport,
  oneLine,
  type Refusal,
  requiredChecks,
  ruleRefusal,
  short,
  type Stall,
  statusRuns,
  unlinked,
} from "./rules.ts";
import { scheduledPass } from "./scheduled.ts";
import { pusher } from "./pushes.ts";
import { observeStranded, STRANDED } from "./stranded.ts";
import { observeUnstarted, WRITER_UNSTARTED } from "./unstarted.ts";
import { rerunStale, type StaleHead } from "./stale.ts";
import { onlyAlone, stalled, stallWhy, timeAlone } from "./stall.ts";
import { wontRerun } from "./rerun.ts";
import { type FreshLike, freshGithub, freshTrain, GITHUB_STALE_MS, isoMs, numberOf, parseMs, sleep, TRAIN_STALE_MS } from "./seams.ts";
import type { TrainError } from "./tools.ts";
import { labelBrief, stoppedComment, TRAIN_LABEL, trainLabelled } from "./label.ts";
import { behind } from "./up_to_date.ts";
import { dropHealed, repoVerifying, verifying } from "./verify.ts";
import { fixing, healFixOrders, landedUntested, rerunning, watchFinished, watchMerge, watchPass } from "./watch.ts";
import { Repeats, warnHourly } from "./repeats.ts";
import { writersBranch } from "../tasks/pr.ts";
import { openBlocking } from "../reviews/read.ts";
import { prKey } from "../reviews/verdict_input.ts";
import type { HubDb } from "../store/db.ts";
import {
  askedToMerge,
  BLOCKED_WAKE_MS,
  CHECKS_START_WAIT_MS,
  CI_CANCELLED,
  CI_FINISHED_LATE,
  CI_QUEUE_CEILING_MS,
  CI_RUNNING_TIMEOUT_MS,
  CI_PR_LEFT,
  CI_SUPERSEDED,
  CI_TIMED_OUT,
  CI_WATCHED,
  CLOSED,
  GAINED_CI,
  GOT_HOLD,
  NEVER_RAN_WAIT_MS,
  NO_CI_REQUEUED,
  BASE_MOVED,
  beingFixed,
  HELD,
  heldFor,
  onHost,
  peopleNote,
  PIPELINE_DEPTH,
  PUSH_AGAIN,
  REMOVED_PROJECT,
  REVIEW_WAIT_MS,
  timedOut,
} from "./notes.ts";

export {
  BLOCKED_PREFIX,
  BLOCKED_WAKE_MS,
  CHECKS_START_WAIT_MS,
  CI_CANCELLED,
  CI_FINISHED_LATE,
  CI_QUEUE_CEILING_MS,
  CI_RUNNING_TIMEOUT_MS,
  CI_SUPERSEDED,
  CI_TIMED_OUT,
  CI_WATCHED,
  NEVER_RAN_WAIT_MS,
  PIPELINE_DEPTH,
  REMOVED_PROJECT,
  RESOLVED,
  REVIEW_WAIT_MS,
  timedOut,
} from "./notes.ts";
export { fixYourPr } from "./prompts.ts";

/** Recorded as the sender of the train's task messages. */
export const TRAIN_BY = "hub:train";
const WRITER_OVERRIDE = "writer_override";

/** The gate's verdict on a Change in review. */
export type Verdict = { kind: "ready"; reviews: ChangeReview[] } | { kind: "pending" } | { kind: "blocked" };

/**
 * The port between the train and reviews. The train calls `review` whenever a Change enters `reviewing`; the gate
 * answers ready when a clean review is already bound to this patch id, or pending and later calls `Train.markReady`.
 */
export interface ReviewGate {
  review(change: Change): Promise<Verdict>;
  /** Each pass over a Change still in `reviewing` at the same head, and the train's reads of a re-review in CI. */
  again(change: Change): Promise<Verdict>;
  /** Whether a reviewer is at work on the Change's current patch and nothing blocks it. */
  rereview(change: Change): boolean;
  /** Final pre-merge check: the Change's current patch still passes all review council lanes. */
  gateReady?(change: Change): boolean;
  /**
   * The lead enqueued the Change again while blocking findings hold its current patch, or after its reviewers stalled
   * without a verdict: a fresh full review starts, and this is the Change's note. Undefined when neither holds it.
   */
  resolved(change: Change, reassigned?: boolean): Promise<string | undefined>;
}

/** A gate that approves nothing, for a train without reviews. */
export const NO_GATE: ReviewGate = {
  review: async () => ({ kind: "pending" }),
  again: async () => ({ kind: "pending" }),
  rereview: () => false,
  resolved: async () => undefined,
};

export type TrainOptions = {
  /** Between idle passes, and the longest wait between reads while the train holds a Change. */
  pollIntervalMs: number;
  /** How long a head's CI may run, from when its first check started. */
  ciTimeoutMs: number;
  /** How long a head's checks may all sit queued for runners before any starts. */
  ciQueueCeilingMs: number;
  /** How often merged PRs are checked for merges outside the train. */
  bypassEveryMs: number;
  /** How often a repo's open PRs are read for a writer's ready PR (a slice). */
  readyEveryMs: number;
  /** Merges GitHub refuses (405/409) before the train gives up on a Change. */
  mergeAttempts: number;
  /** How long the train holds a Change whose CI passed for its re-review to finish. */
  reviewWaitMs: number;
  /** How long a waiting Change's head may go without any check before its author and the lead hear of it. */
  checksStartWaitMs: number;
  /** How many batch PRs may be in CI at once; 1 turns overlapping off. */
  pipelineDepth: number;
  /** How long a green batch waits for the batch behind it; undefined: as long as its own CI took. */
  followerWaitMs?: number;
  /** Run each repo's loop in the background; tests drive `step` themselves. */
  autoRun: boolean;
  /** The status view's freshness registry. */
  fresh: FreshLike;
  /** Waits `ms` (tests pass one that moves their clock). */
  sleep: (ms: number) => Promise<void>;
};

export function defaultOptions(signal?: AbortSignal): TrainOptions {
  return {
    pollIntervalMs: 15_000,
    ciTimeoutMs: CI_RUNNING_TIMEOUT_MS,
    ciQueueCeilingMs: CI_QUEUE_CEILING_MS,
    bypassEveryMs: 60_000,
    readyEveryMs: 60_000,
    mergeAttempts: 3,
    reviewWaitMs: REVIEW_WAIT_MS,
    checksStartWaitMs: CHECKS_START_WAIT_MS,
    pipelineDepth: PIPELINE_DEPTH,
    autoRun: true,
    fresh: { expect() {}, forget() {}, touch() {}, fail() {} },
    sleep: (ms) => sleep(ms, signal),
  };
}

/** How the note of a Change ends whose merge GitHub refused by a rule the train can't satisfy. */
const RULE_HELD = "; fleetd can't satisfy this rule, and never goes around one";
/** The end of the `lastError` of a Change that merges only after the PR it is stacked on (host_rules.ts `parentFirst`). */
const PARENT_HELD = "; it goes again once its parent has merged and it is enqueued again";

/** Only a failed check can recover on a rerun. Merge refusals and unexpected landings also use ci_failed. */
const CI_FAILED = "CI failed on ";
const failedChecks = (c: Change) => c.state === "ci_failed" && (c.lastError?.startsWith(CI_FAILED) || c.lastError === CI_CANCELLED);

const CI_CONFIG_TTL_MS = 10 * 60_000;
/** The error code of a task result's PR that already merged: nothing to enqueue, and nothing to tell the lead. */
const MERGED = "merged";
/** What `baseSinceCi` answers for a base that moved past the head since its CI, and for one it doesn't check ("Merge,
 * then verify", or a PR no CI runs on): never a sha. */
const MOVED = "moved";
const NOT_CHECKED = "";
const CI_FIRST_WAIT_MS = 2000;
/** How far GitHub's times of a push and of what happens to its PR may lie apart: within it, either may have come first. */
const PUSH_SLACK_MS = 5000;
/** The commits whose workflow files are kept, over all repos. */
const WORKFLOWS_KEPT = 32;
/** How often a wait on a head nothing reported on asks again whether any CI runs on it. */
const NO_CI_RECHECK_MS = 60_000;
/** Refusals in a row that are taken again at once; from the next one on, one pass per pause. */
const REFUSALS_AT_ONCE = 3;
const WAIT_EXPECTED = "expected_check";
const MERGE_RETRY_FIRST_MS = 15_000;
const MERGE_RETRY_MAX_MS = 5 * 60_000;
const REBASE_FIRST_WAIT_MS = 1000;

/** The head the Change is at, then those it was reviewed at. */
const prHeads = (change: Change) => [...new Set([change.headSha, ...change.reviews.map((r) => r.prHeadSha)].map((s) => s.toLowerCase()))];

/** How the wait for a re-review alongside CI ended. */
export type ReviewWait = { kind: "clean"; reviews: ChangeReview[] } | { kind: "blocked" } | { kind: "waiting" };

/** What a base requires, as far as it is known (`BaseConfig` without what only a full read gives). */
type Requirements = Pick<BaseConfig, "requiredChecks" | "requiredComplete" | "workflows" | "gates">;

/**
 * How a wait on CI ended. `none`: nothing reported and nothing will, as no CI runs on the PR (`goneChecks`); `held`: the
 * PRs in it (`ids`) that got the `hold` label meanwhile.
 */
export type CiOutcome =
  | { kind: "green" }
  | { kind: "none"; gone: Seen[] }
  | { kind: "red"; runs: CheckRun[]; own?: Flaky[] }
  /** `onlyAlone`: checks a batch PR skips that a PR alone still needs. `needs`: the others it waits for, that never reported, or skipped for want of the label. */
  | { kind: "timeout"; stall: Stall; onlyAlone?: string[]; needs?: string[] }
  | { kind: "missing" }
  | { kind: "moved"; closed?: true }
  | { kind: "held"; ids: string[] };

/** What a wait on CI does between its reads of the checks. */
export type Between = () => Promise<void>;

/** One waiter at a time, as tokio's `Notify`: `notified()` resolves at the next `notifyOne`/`notifyWaiters`. */
export class Notify {
  private waiters: (() => void)[] = [];
  private permit = false;

  notified(): Promise<void> {
    if (this.permit) {
      this.permit = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  notifyOne(): void {
    const w = this.waiters.shift();
    if (w) w();
    else this.permit = true;
  }

  notifyWaiters(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }
}

const err = (code: string, message: string, fix?: string): TrainError => (fix === undefined ? { code, message } : { code, message, fix });
const ghMessage = (e: unknown) => (e instanceof GhError ? e.message : (e as Error)?.message ?? String(e));

export class Train {
  readonly records: ChangeRecords;
  readonly github: TrainGitHub;
  /** The other hosts fleetd is connected to (`connect`). */
  gitcafe?: HostApi;
  origin?: HostApi;
  gate: ReviewGate = NO_GATE;
  readonly options: TrainOptions;
  /** One pass of a repo's loop at a time. */
  private readonly stepLocks = new Locks();
  private readonly mergeLocks = new Locks();
  /** "Merge, then verify"'s Changes in CI side by side, per repo (lanes.ts). */
  readonly lanes = new Lanes();
  /** One enqueue of a PR at a time, from its open check to its row. */
  private readonly enqueueLocks = new Locks();
  private readonly kicks = new Map<string, Notify>();
  private readonly loops = new Set<string>();
  /** The takes its host refused in a row, by repo, and the repos whose next pass waits out the pause for it. */
  private readonly refusals = new Map<string, number>();
  private readonly pauses = new Set<string>();
  private readonly recovered = new Set<string>();
  private readonly lastBypassCheck = new Map<string, number>();
  /** Per repo, the bases its Changes' PRs target. */
  private readonly bases = new Map<string, Set<string>>();
  readonly lastReadyCheck = new Map<string, number>();
  /** The heads of writers' PRs already sent to review as a ready slice. */
  private readonly readyHeads = new Set<string>();
  /** Batches being landed now: merged or merging on GitHub, their members not all recorded and closed yet. */
  landings = 0;
  /** Enqueues GitHub was unavailable for, by PR URL, with whether each came from a task's result. */
  private readonly unread = new Map<string, [ProjectRef, EnqueueCall, boolean]>();
  /** Finished writers' PRs being read for the train now (`onTaskPr`, `unreadPass`). */
  private readonly enqueuing = new Set<string>();
  private readonly mergeRefusals = new Map<string, number>();
  /** Each verdict the gate records: a train waiting on a re-review reads it at once. */
  private readonly verdicts = new Notify();
  /** The patches whose re-review was still at work `reviewWait` after CI passed. */
  private readonly overdue = new Set<string>();
  /** The upstream failures the lead was told of, each Change's with its hold. */
  readonly afterTold = new Set<string>();
  /** Held by an enqueue with `after` from its loop check until its Change records them. */
  private readonly afterLock = new Mutex();
  /** GitHub's answer for an upstream PR with no open Change, by URL, and when it was read. */
  readonly upstreamReads = new Map<string, [number, next.UpstreamPull]>();
  /** The train's last push per change: the head it pushed and when. */
  readonly pushed = new Map<string, [string, number]>();
  /** Per timed-out Change, the cancelled runs the train re-ran after the timeout. */
  private readonly lateReruns = new Map<string, next.Reruns>();
  /** Per head, what the train read and re-ran of checks GitHub left pending under a finished run (`rerunStale`). */
  readonly staleHeads = new Map<string, StaleHead>();
  /** Each repo and base branch's CI config and rules, and when the cached answer expires. */
  readonly ciConfigs = new Map<string, [number, BaseConfig | Error]>();
  /** The workflow files at a commit (`<repo>@<sha>`), once read. */
  private readonly workflowsAt = new Map<string, [string, string][]>();
  /** Per repo, what the train read of its default branch's recent commits (`history`), and since when. */
  readonly ciHistory = new Map<string, [number, Map<string, unknown>]>();
  /** The PR heads (`repo@sha`) that showed no report a day after the last thing on their PR, and when that was: not read again until the next. */
  readonly silentHeads = new Map<string, number>();
  /** The bases a merge was refused on for a missing approval: they require one, whatever their rules read. */
  readonly approvalBases = new Set<string>();
  /** Per ready Change, GitHub's answer on its reviews: when it was read, at which head, and the answer. */
  readonly decisions = new Map<string, [number, string, string | undefined]>();
  /** Per ready Change that waits on a person, when the train last looked at it (`person.waits`). */
  readonly personChecks = new Map<string, number>();
  /** Per ready held Change already asked at 2 hours, when renewal comments/notes were last checked (`heldPass`). */
  readonly holdChecks = new Map<string, number>();
  /** Per Change a person merges, when the train last brought it up to date with its base. */
  readonly heldUpdates = new Map<string, number>();
  /** Per Change on a bot whose people merge its PRs, its files as last read, and the head they were read at. */
  readonly pullFiles = new Map<string, [string, MergeFile[] | undefined]>();
  readonly patchBases = new Map<string, { base: string; headSha: string; patchId: string }>();
  readonly nextLabels = new next.NextLabels();
  readonly sync: GithubSync;
  readonly mainRed = new MainRed(this);
  readonly scheduledReads = new Map<string, number>();
  readonly scheduledSeen = new Set<string>();
  readonly repoChecks = new Map<string, RepoChecksCached>();
  readonly regenConfigs = new Map<string, [number, Regenerate | undefined]>();
  readonly migrationsRead = new Set<string>();
  readonly regenTasks = new Set<Promise<unknown>>();
  readonly regenTurns = new Locks();
  /** The warnings logged, so one that repeats every pass logs at most hourly (`warnHourly`). */
  readonly repeats = new Repeats();
  /** Repos whose closed batch PRs were reconciled since startup (and those with a batch created/unclosed since). */
  readonly batchesReconciled = new Set<string>();
  readonly batchesDirty = new Set<string>();
  /** Repos whose scratch branches were swept since startup (and those where a scratch branch was created since). */
  readonly scratchSwept = new Set<string>();
  readonly scratchDirty = new Set<string>();
  /** Pass-scoped PR read cache per repo, shared across refresh -> candidates -> takeInner; cleared when stepInner finishes. */
  private readonly passPulls = new Map<string, Map<number, Pull>>();
  private readonly stopped = new AbortController();

  constructor(
    readonly host: TrainHost,
    readonly clock: { now(): number },
    db: HubDb,
    gh: GhRunner,
    options: Partial<TrainOptions> = {},
  ) {
    this.options = { ...defaultOptions(this.stopped.signal), ...options };
    this.records = new ChangeRecords(db);
    this.sync = new GithubSync(this.records);
    // A regeneration running when the hub stopped stopped with it: it is tried again.
    this.records.endWaitsIn(WAIT_REGEN, REGEN_RUNNING);
    this.github = hostReaders(gh, this.options.fresh, () => this.clock.now(), this.options.sleep).github;
  }

  /** Stops the follower and every repo loop. */
  stop(): void {
    this.stopped.abort();
  }

  /** Waits for every regeneration started so far: tests. */
  async regenerationsDone(): Promise<void> {
    while (this.regenTasks.size > 0) await Promise.all([...this.regenTasks]);
  }

  /** Follows `task.completed` and `project.removed`, and starts the loop of every known train. */
  start(): void {
    const from = this.host.eventsHead();
    void (async () => {
      let cursor = from;
      while (!this.stopped.signal.aborted) {
        let page;
        try {
          page = await this.host.eventsWait(cursor, ["task.completed", "project.removed"], 300, this.stopped.signal);
        } catch (error) {
          console.warn("train: events not read:", error);
          await this.options.sleep(1000);
          continue;
        }
        cursor = page.cursor;
        for (const event of page.events) {
          try {
            if (event.eventType === "project.removed") this.dropRemoved();
            else await this.onTaskCompleted(event.data);
          } catch (error) {
            console.warn("train: event not handled:", error);
          }
        }
      }
    })();
    // Catches up with projects removed while the hub was down.
    this.dropRemoved();
    for (const train of this.records.trains()) this.ensureLoop(train.repo);
  }

  nowMs(): number {
    return this.clock.now();
  }

  private nowIso(): string {
    return isoMs(this.nowMs());
  }

  emit(projectRef: ProjectRef, type: KnownHubEventType, summary: string, data: unknown): void {
    this.host.appendEvent(projectRef, type, summary, data);
  }

  wakeLead(projectRef: ProjectRef, line: string, workstreamId?: string): Promise<void> {
    return this.host.wakeLead(projectRef, line, undefined, workstreamId);
  }

  /** Whether people merge the Change's bot's PRs (its Who merges); false when that can't be read. */
  peopleMerge(change: Change): boolean {
    try {
      return this.host.whoMerges?.(change.projectRef).merges === "people";
    } catch {
      return false;
    }
  }

  /**
   * Who merges the Change, by its bot's Who merges and risk rules (merge_rules.ts `decide`): the one decision every
   * merge path asks right before it merges, and the batch's pick before it takes a PR. Merge only when `by` isn't
   * `person`. Where people merge, the PR's files are read from GitHub once per head. What can't be read holds the PR.
   */
  async mergeDecision(change: Change): Promise<MergeDecision> {
    // Read as it is now: the press may be newer than the caller's copy.
    if (askedToMerge(this.records.get(change.changeId) ?? change)) return { by: "asked" };
    let who: { merges: Merger; rules: RiskRules } | undefined;
    try {
      who = this.host.whoMerges?.(change.projectRef);
    } catch (error) {
      // Unread, it merges nothing: a merge can't be taken back, a wait for the next pass can.
      console.warn(`train: who merges ${change.changeId} not read, so it waits this pass: ${error}`);
      return { by: "person", why: "who merges its bot's PRs couldn't be read" };
    }
    if (who === undefined || who.merges === "fleetd") return { by: "fleetd" };
    let files: MergeFile[] | undefined;
    try {
      files = await this.changeFiles(change);
    } catch (error) {
      this.warnHourly([`train: files of ${change.changeId} not read`], (error as Error).message, `train: files of ${change.changeId} not read, so it waits for a person this pass: ${(error as Error).message}`);
      files = undefined;
    }
    return decide(who.merges, who.rules, files);
  }

  /** The Change's PR's files, read from GitHub once per head (`pullFiles`). Throws when GitHub can't be read. */
  async changeFiles(change: Change): Promise<MergeFile[] | undefined> {
    const kept = this.pullFiles.get(change.changeId);
    if (kept?.[0] === change.headSha) return kept[1];
    const files = await hostApi(this, change.repo).pullFiles(change.repo, change.prNumber);
    this.pullFiles.set(change.changeId, [change.headSha, files]);
    return files;
  }

  /** Every path the Changes' PRs change, a renamed file's old one too; undefined when one's aren't all listed. */
  private async changePaths(changes: Change[]): Promise<string[] | undefined> {
    const out: string[] = [];
    for (const change of changes) {
      const files = await this.changeFiles(change);
      if (!files) return undefined;
      out.push(...files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])));
    }
    return out;
  }

  /** Keeps the decision's words on the Change for the PR panel; a bot fleetd merges keeps none. */
  noteDecision(change: Change, decided: MergeDecision): void {
    const words = decided.by === "rule" ? `merges itself: ${decided.rule}` : decided.by === "person" ? `waits for a person: ${decided.why}` : undefined;
    if (words === change.mergeRule) return;
    this.update(change.changeId, undefined, (c) => {
      const { mergeRule: _, ...rest } = c;
      return words === undefined ? rest : { ...rest, mergeRule: words };
    });
  }

  /** One line in the project's chat, from fleetd itself. */
  tellPerson(projectRef: ProjectRef, text: string): void {
    this.host.tellPerson?.(projectRef, text);
  }

  /** Applies `nextFn` to the stored Change if it is still in one of `from` (any state when undefined). */
  update(changeId: string, from: ChangeState[] | undefined, nextFn: (c: Change) => Change): Change | undefined {
    const current = this.records.get(changeId);
    if (!current) return undefined;
    if (from && !from.includes(current.state)) return undefined;
    const was = current.state;
    const shown = current.lastError;
    const changed = { ...nextFn({ ...current, reviews: [...current.reviews] }), updatedAt: this.nowIso() };
    this.records.put(changed);
    this.stateSpan(current, changed);
    if (changed.state !== was) {
      const bounced = changed.state === "ready" && HEAD_STATES.includes(was);
      const reason = bounced || changed.lastError !== shown ? changed.lastError : undefined;
      const held = heldFor(changed);
      const data: Record<string, unknown> = {
        changeId: changed.changeId,
        workstreamId: changed.workstreamId,
        repo: changed.repo,
        prNumber: changed.prNumber,
        from: was,
        to: changed.state,
        ...(held === "hold" ? { heldFor: held } : {}),
      };
      if (reason !== undefined) data.reason = reason;
      this.emit(
        changed.projectRef,
        "change.state",
        `${changed.changeId} ${was} → ${changed.state}: ${changed.repo}#${changed.prNumber}${reason !== undefined ? ` (${reason})` : ""}`,
        data,
      );
      if (TERMINAL_STATES.includes(changed.state) && !TERMINAL_STATES.includes(was)) {
        this.closeLabelled(changed);
        this.forgetChange(changed);
      }
    } else if (heldFor(current) !== heldFor(changed)) {
      // A ready PR that starts or stops waiting for a person keeps its state: the apps read its PR panel again on this.
      this.sayHeld(changed, heldFor(changed));
    }
    return changed;
  }

  /** Who a ready PR waits for changed, or that it can be merged now: `change.held`. */
  sayHeld(change: Change, held: PrHeldFor | undefined): void {
    this.emit(change.projectRef, "change.held", `${change.changeId} ${held ?? "no longer held"}: ${change.repo}#${change.prNumber}`, {
      changeId: change.changeId,
      workstreamId: change.workstreamId,
      repo: change.repo,
      prNumber: change.prNumber,
      ...(held === undefined ? {} : { heldFor: held }),
    });
  }

  /** Spans opened, so that two in one millisecond keep their own keys. */
  private spans = 0;

  /**
   * The time inspector's change lane: when the change's state moves, or its review sends it back to its writer or takes
   * it up again, the open span closes and the next opens at the same moment.
   */
  private stateSpan(was: Change | undefined, change: Change): void {
    const fixing = beingFixed(change);
    const held = heldFor(change) === "hold";
    if (was !== undefined && was.state === change.state && beingFixed(was) === fixing && (heldFor(was) === "hold") === held) return;
    const time = this.host.time();
    if (!time) return;
    const now = this.nowMs();
    const prefix = `change/${change.changeId}/`;
    if (was !== undefined) time.close(prefix, now);
    const kinds: Partial<Record<ChangeState, [string, string?]>> = {
      queued: ["change.reviewing"],
      reviewing: [fixing ? "change.fixing" : "change.reviewing"],
      ready: [held ? "change.held" : "change.queue"],
      rebasing: ["change.rebase"],
      ci: ["change.ci"],
      merging: ["change.merge"],
      needs_rebase: ["change.blocked", "needs_rebase"],
      ci_failed: ["change.blocked", "ci_failed"],
    };
    const k = kinds[change.state];
    if (!k) return;
    time.span({
      srcKey: `${prefix}${fixing ? "fixing" : held ? "held" : change.state}/${now}/${++this.spans}`,
      kind: k[0],
      startMs: now,
      ids: changeIds(change),
      lane: changeLane(change),
      label: `${change.repo}#${change.prNumber}`,
      ...(k[1] ? { extra: { reason: k[1] } } : {}),
    });
  }

  private one(change: Change): Change {
    return this.records.positioned([change])[0]!;
  }

  /**
   * The project the repo's train runs in: the one it was created for while it is live. Once that one is removed or
   * archived, a live bot sharing the repo takes it (`fallback` first), so a person's pick of how it merges keeps reaching
   * its PRs (W845); with none live, a removed one's goes to `fallback` as before.
   */
  trainProject(repo: string, fallback: ProjectRef): ProjectRef {
    const t = this.records.train(repo);
    if (!t) return fallback;
    const there = (r: ProjectRef) => this.host.projectRoot(r) !== undefined;
    const live = (r: ProjectRef) => there(r) && this.host.projectArchived?.(r) !== true;
    const bound = t.projectRef;
    const isBound = (r: ProjectRef) => r.machineId === bound.machineId && r.projectId === bound.projectId;
    if (live(bound)) return bound;
    const to = [fallback, ...(this.host.projectArchived ? this.host.repoProjects(repo) : [])].find((r) => !isBound(r) && live(r));
    if (to) {
      this.records.rebindTrain(repo, to);
      console.info(`train: ${repo} moved to ${to.machineId}/${to.projectId}, its bot ${bound.projectId} ${there(bound) ? "was archived" : "was removed"}`);
      return to;
    }
    if (!there(bound) && !isBound(fallback) && there(fallback)) {
      this.records.rebindTrain(repo, fallback);
      return fallback;
    }
    return bound;
  }

  /**
   * Each train whose project was removed goes with it, unless another project has the same repo. Its Changes stay, as
   * history, and its PRs not already on their way in leave the train (`dropRemovedChanges`).
   */
  dropRemoved(): void {
    this.dropRemovedChanges();
    for (const train of this.records.trains()) {
      if (!projectRemoved(this.host, train.projectRef)) continue;
      const other = this.host.repoProjects(train.repo)[0];
      if (other) {
        this.records.rebindTrain(train.repo, other);
        console.info(`train: ${train.repo} moved to ${other.machineId}/${other.projectId}, its project ${train.projectRef.projectId} was removed`);
      } else {
        this.records.dropTrain(train.repo, train.projectRef);
        console.info(`train: ${train.repo} dropped, its project was removed`);
      }
    }
  }

  /**
   * The PRs of removed projects not already on their way in leave the train as abandoned, as a stopped order's do: no
   * lead or writer is left to hear of them, and their reads would only fail every pass. They stay open on GitHub.
   */
  private dropRemovedChanges(): void {
    const gone = new Map<string, boolean>();
    const removed = (r: ProjectRef) => {
      const key = `${r.machineId}/${r.projectId}`;
      let is = gone.get(key);
      if (is === undefined) gone.set(key, (is = projectRemoved(this.host, r)));
      return is;
    };
    const left = this.records
      .unlandedAll()
      .filter((c) => leavesTheTrain(c.state) && removed(c.projectRef))
      .filter((c) => this.update(c.changeId, [c.state], (x) => ({ ...x, state: "abandoned", lastError: errorText(REMOVED_PROJECT) })) !== undefined).length;
    if (left > 0) console.info(`train: the PRs of removed projects left the train (${left})`);
  }

  /** Puts in the client of a host fleetd was connected to, or, with none, disconnected from. Its trains go on at once. */
  connect(host: Exclude<HostId, "github">, client: HostApi | undefined): void {
    if (client) this[host] = connected(this, client);
    else delete this[host];
    for (const { repo } of this.records.trains()) if (hostOf(repo).id === host) this.kick(repo);
  }

  /** Whether fleetd is connected to the host of `repo`: a train of one it isn't waits. */
  connectedTo(repo: string): boolean {
    return this[hostOf(repo).id] !== undefined;
  }

  /** Reads a PR, reusing a fresh read made earlier in the same `stepInner` pass unless invalidated. */
  async readPull(repo: string, prNumber: number): Promise<Pull> {
    const cache = this.passPulls.get(repo.toLowerCase());
    if (!cache) return hostApi(this, repo).pull(repo, prNumber);
    const cached = cache.get(prNumber);
    if (cached !== undefined) return cached;
    const pull = await hostApi(this, repo).pull(repo, prNumber);
    cache.set(prNumber, pull);
    return pull;
  }

  /** Returns a PR already read earlier in the current `stepInner` pass, without calling the host. */
  peekPull(repo: string, prNumber: number): Pull | undefined {
    return this.passPulls.get(repo.toLowerCase())?.get(prNumber);
  }

  /** Drops any pass-scoped cached read of `repo#prNumber` after a state-changing action on GitHub. */
  invalidatePull(repo: string, prNumber: number): void {
    this.passPulls.get(repo.toLowerCase())?.delete(prNumber);
  }

  /** Frees per-change in-memory maps/sets once a Change reaches a terminal state so long-lived hubs stay bounded. */
  private forgetChange(change: Change): void {
    const id = change.changeId;
    this.pushed.delete(id);
    this.lateReruns.delete(id);
    this.mergeRefusals.delete(id);
    this.decisions.delete(id);
    this.personChecks.delete(id);
    this.holdChecks.delete(id);
    this.heldUpdates.delete(id);
    this.pullFiles.delete(id);
    this.patchBases.delete(id);
    const prefix = `${id}\u0000`;
    for (const key of this.overdue) if (key.startsWith(prefix)) this.overdue.delete(key);
    for (const key of this.afterTold) if (key.startsWith(prefix)) this.afterTold.delete(key);
    const headPrefix = `${change.repo}\u0000${change.prNumber}\u0000`;
    for (const key of this.readyHeads) if (key.startsWith(headPrefix)) this.readyHeads.delete(key);
    while (this.scheduledSeen.size > 512) this.scheduledSeen.delete(this.scheduledSeen.values().next().value!);
  }

  /** `console.warn` at most hourly while `what` repeats for `key` (`warn_hourly!`). */
  warnHourly(key: string[], what: string, line: string): void {
    warnHourly(this.repeats, this.nowMs(), key, what, line);
  }

  /** Where the repo's train reads its branch prefix and its rules: that repo's checkout in the owning project. */
  trainCheckout(repo: string, fallback: ProjectRef): ProjectRef {
    const owner = this.trainProject(repo, fallback);
    return this.host.githubRepos(owner).find(([r]) => r === repo)?.[1] ?? owner;
  }

  kick(repo: string): void {
    this.kicks.get(repo)?.notifyOne();
  }

  /**
   * A writer in the project opened a PR or ended: the trains of the project and of its repos read their open PRs on a
   * pass now, and each of its repos with no train yet is read here, so a writer's first PR there goes on the train too.
   */
  async writerOpenedPr(projectRef: ProjectRef): Promise<void> {
    const repos = new Set(this.host.githubRepos(projectRef).map(([r]) => r));
    for (const t of this.records.trains()) {
      if (sameRef(t.projectRef, projectRef) || repos.has(t.repo)) {
        this.lastReadyCheck.delete(t.repo);
        this.kick(t.repo);
      }
      repos.delete(t.repo);
    }
    for (const repo of repos) {
      if (!this.connectedTo(repo)) continue;
      this.lastReadyCheck.delete(repo);
      try {
        await this.stepLocks.of(repo).run(() => this.readyPass(repo, projectRef));
      } catch (error) {
        console.warn(`train: open PRs of ${repo} not read: ${error}`);
      }
    }
  }

  /** The number of the newest agent there was when the lead named the Change's writer: only one started later takes over. */
  private namedAt(change: Change): number {
    const override = this.records.wait(change.changeId, WRITER_OVERRIDE);
    return override && override.head === change.taskId ? numberOf(override.state) : 0;
  }

  /** The agent that last pushed to the Change's branch, and when, once another than its opener has. */
  pusher(change: Change) {
    return change.taskId === undefined ? undefined : pusher(this.records.db, change, this.namedAt(change));
  }

  /** The newest agent started for the Change's PR after the agent `after`, and after `sinceMs` when given. */
  newerWriter(change: Change, after: string, displaced?: string[], sinceMs?: number) {
    const key = prKey(change.prUrl);
    const cutoff = this.namedAt(change);
    let current = after;
    for (;;) {
      const matches = this.host.prWriters(change, numberOf(current)).filter(writer =>
        numberOf(writer.taskId) > cutoff && (sinceMs === undefined || Date.parse(writer.createdAt ?? "") > sinceMs) && [writer.pr, writer.prUrl].some(url => url && prKey(url) === key));
      const next = matches[0];
      if (!next) return current === after ? undefined : current;
      for (const other of matches.slice(1)) {
        if (numberOf(other.taskId) < numberOf(next.taskId)) displaced?.push(other.taskId);
      }
      if (current !== after) displaced?.push(current);
      current = next.taskId;
    }
  }

  assignWriter(change: Change, taskId: string, explicit = false, displaced: string[] = []) {
    const { changeId, taskId: previous } = change;
    return this.records.db.transaction(() => {
      const assigned = this.update(changeId, undefined, stored => ({ ...stored, taskId }));
      if (!assigned) return;
      if (explicit) {
        this.records.endWait(changeId, WRITER_OVERRIDE);
        const newest = this.host.prWriters(assigned, numberOf(taskId))[0];
        this.records.startWait(assigned, WRITER_OVERRIDE, taskId, this.nowMs(), newest?.taskId ?? taskId);
      }
      if (previous && previous !== taskId) {
        for (const former of [previous, ...displaced]) {
          this.records.startWait(assigned, `former_writer:${former}`, assigned.headSha, this.nowMs(), taskId);
        }
        this.transferWriterWaits(assigned);
      }
      return assigned;
    });
  }

  transferWriterWaits(change: Change) {
    const { taskId, prUrl } = change;
    if (!taskId) return;
    const waits = this.records.db.all<{ rowid: number; task_id: string; merging: number }>(
      `SELECT rowid, task_id, merged IS NOT NULL AS merging FROM ci_waits WHERE url = ? COLLATE NOCASE
       ORDER BY task_id = ? DESC`, [prUrl, taskId]);
    const writers = waits.filter(wait => {
      if (wait.task_id === taskId || this.records.wait(change.changeId, `former_writer:${wait.task_id}`)) return true;
      const task = this.host.task(wait.task_id);
      return task?.kind === "write" && task.workstreamId === change.workstreamId && sameRef(task.projectRef, change.projectRef) &&
        [task.pr, task.prUrl].some(url => url && prKey(url) === prKey(prUrl));
    });
    if (writers.every(wait => wait.task_id === taskId)) return;
    this.records.db.transaction(db => {
      const kept = new Set<number>();
      for (const wait of writers) {
        if (kept.has(wait.merging)) db.query("DELETE FROM ci_waits WHERE rowid = ?").run(wait.rowid);
        else if (wait.task_id !== taskId) db.query("UPDATE ci_waits SET task_id = ? WHERE rowid = ?").run(taskId, wait.rowid);
        kept.add(wait.merging);
      }
    });
  }

  /**
   * The Change with the agent that works on its PR now, which everything the train says about it goes to: the one that
   * opened it until another pushes to its branch, is started for it (`pr`), or is named by the lead.
   */
  withWriter(change: Change): Change {
    const current = this.records.get(change.changeId) ?? change;
    const displaced: string[] = [];
    const last = this.pusher(current);
    const from = last?.taskId ?? current.taskId;
    const writer = from && (this.newerWriter(current, from, displaced, last?.atMs) ?? from);
    if (writer && writer !== current.taskId) this.assignWriter(current, writer, false, displaced);
    return { ...change, taskId: writer };
  }

  /** The `pr.fix` prompt with `problem` to the task that wrote the PR, else to the lead as an event line. */
  tellAuthor(change: Change, problem: string): Promise<void> {
    return this.tellAuthorWith(change, problem, "");
  }

  private async tellAuthorWith(change: Change, problem: string, details: string): Promise<void> {
    change = this.withWriter(change);
    const set = this.promptSet(change);
    const open = openBlocking(this.records.db, change.prUrl);
    const all = [details.trim(), open].filter((d) => d !== "").join("\n\n");
    const text = fixYourPr(set, change, problem, all);
    if (change.taskId !== undefined) {
      const why = await back.tellWriter(this, change, change.taskId, text);
      if (why === undefined) return;
      this.warnHourly([`train: author ${change.taskId} of ${change.changeId} not messaged`], why, `train: author ${change.taskId} of ${change.changeId} not messaged: ${why}`);
    }
    await this.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text), change.workstreamId);
  }

  /** The prompt texts for a message about `change`: its author's pinned ones, else the project's. */
  promptSet(change: Change) {
    const ps = this.prompts;
    return change.taskId !== undefined ? ps.forTask(change.projectRef, change.taskId) : ps.current(change.projectRef);
  }

  /** The prompt texts it sends: the hub's prompts area (`HubHost` sets it), the shipped texts otherwise. */
  prompts: PromptsLike = SHIPPED_PROMPTS;

  private setReady(change: Change, reviews: ChangeReview[]): Change | undefined {
    const ready = this.update(change.changeId, ["queued", "reviewing", "needs_rebase", "ci_failed"], (c) => {
      const { lastError: _, ...rest } = c;
      const list = [...rest.reviews];
      for (const r of reviews) if (!list.some((x) => sameReview(x, r))) list.push(r);
      return { ...rest, state: "ready", reviews: list };
    });
    if (!ready) return undefined;
    this.emit(ready.projectRef, "change.ready", `${ready.changeId} ready for the train: ${ready.repo}#${ready.prNumber}`, {
      changeId: ready.changeId,
      workstreamId: ready.workstreamId,
    });
    this.kick(ready.repo);
    return ready;
  }

  /** Hands a Change in `reviewing` to the gate; a head that would undo work already on its base goes back first. */
  async toGate(change: Change): Promise<void> {
    const undoes = await this.undoesBase(change);
    if (undoes) return this.sendBack(change, undoes[0], `it ${undoes[0]}`, undoes[1]);
    const v = await this.gate.review(change);
    if (v.kind === "ready") this.setReady(change, v.reviews);
  }

  /** Whether the Change's head puts files back to older versions of its base's: a short why and the details. */
  private async undoesBase(change: Change): Promise<[string, string] | undefined> {
    try {
      const pull = await hostApi(this, change.repo).pull(change.repo, change.prNumber);
      if (reverts.deliberate(`${pull.title}\n${pull.body ?? ""}`)) return undefined;
      const found = await reverts.restores(hostApi(this, change.repo), change.repo, pull.base.ref, change.headSha);
      if (found.length === 0) return undefined;
      const commits = new Set(found.flatMap((r) => r.undone.map((v) => v.commit)));
      const base = pull.base.ref;
      const why = `would undo ${commits.size} ${commits.size === 1 ? "commit" : "commits"} of ${base}: rebuild it on origin/${base}`;
      return [why, reverts.details(found, base)];
    } catch (error) {
      this.warnHourly([`train: undone work not checked for ${change.changeId}`], ghMessage(error), `train: undone work not checked for ${change.changeId}: ${ghMessage(error)}`);
      return undefined;
    }
  }

  /** The PR's head and its patch id, from GitHub. */
  private async seen(change: Change, pull: Pull): Promise<[string, string]> {
    const head = pull.head.sha.toLowerCase();
    const patchId = await hostApi(this, change.repo).patchId(change.repo, pull.base.ref, head);
    this.patchBases.set(change.changeId, { base: pull.base.ref, headSha: head, patchId });
    return [head, patchId];
  }

  /**
   * Reads the PR branch's head and patch id: a new Change goes to the gate, a parked one with the same patch back. Its
   * base is taken in first, unless it is about to merge (restack.ts).
   */
  async admit(change: Change, pull: Pull, merging = false): Promise<void> {
    if (!merging) {
      const admitted = await takeBaseIn(this, change, pull);
      this.invalidatePull(change.repo, change.prNumber);
      keepBaseIn(this, change, admitted);
      pull = admitted.pull;
    }
    const [headSha, patchId] = await this.seen(change, pull);
    const stacked = await next.stack(this, change, pull);
    const samePatch = stacked.patchId === patchId && stacked.state !== "queued";
    // Stable patch ids discard whitespace. Only the gate can prove an approval covers another revision.
    if (samePatch && stacked.headSha === headSha) {
      const moved = this.update(stacked.changeId, [stacked.state], (c) => ({ ...c, headSha }));
      if (moved && moved.state !== "reviewing" && moved.state !== "ready") this.setReady(moved, []);
      return;
    }
    if (stacked.headSha !== headSha) this.records.endWait(stacked.changeId, WAIT_BLOCKED);
    const reviewing = this.update(stacked.changeId, [stacked.state], (c) => {
      if (heldFor(c) === "review") return { ...c, headSha, patchId, state: "reviewing" };
      const { lastError: _, ...rest } = c;
      return { ...rest, headSha, patchId, state: "reviewing" };
    });
    if (reviewing) await this.toGate(reviewing);
  }

  /** The `Fixes` lines of the Changes whose orders are GitHub issues' (hub/issues), for the squash that lands them. */
  fixesOf(changes: Change[]): string[] {
    const out: string[] = [];
    for (const c of changes) {
      let line: string | undefined;
      try {
        line = this.host.issueFixes?.(c.workstreamId, c.repo);
      } catch (error) {
        console.warn(`train: ${c.changeId}'s issue not read:`, error);
      }
      if (line !== undefined && !out.includes(line)) out.push(line);
    }
    return out;
  }

  /** When an order is stopped, its PRs not merged and not on their way in leave the train with `why`. */
  takeLeftovers(projectRef: ProjectRef, workstreamId: string, why: string): Change[] {
    const changes = this.records.unlanded(projectRef, workstreamId);
    return leftovers(changes, workstreamId)
      .map((c) => this.update(c.changeId, [c.state], (x) => ({ ...x, state: "abandoned", lastError: why })))
      .filter((c): c is Change => c !== undefined);
  }

  async abandon(change: Change, why: string): Promise<void> {
    const done = this.update(change.changeId, [change.state], (c) => ({ ...c, state: "abandoned", lastError: why }));
    if (!done) return;
    // Closed on its host: nobody can merge it any more.
    if (why.startsWith(CLOSED)) this.host.mergeOver?.(done.projectRef, done.prNumber, done.prUrl);
    await this.wakeLead(change.projectRef, prLeft(change.changeId, change.prUrl, why), change.workstreamId);
  }

  /**
   * Its PR closed unmerged. GitHub closes one itself when a PR or commit that landed names it with a closing keyword
   * ("product fix #821" in #820's description, fleetd-cloud 2026-11-23): nobody meant that, so the train reopens it
   * and it keeps its place. Any other close takes it off the train. Throws a GhError when GitHub doesn't answer.
   */
  async closed(change: Change): Promise<void> {
    const by = await hostApi(this, change.repo).closedBy(change.repo, change.prNumber);
    if (by === undefined) return this.abandon(change, CLOSED);
    try {
      await hostApi(this, change.repo).reopen(
        change.repo,
        change.prNumber,
        `GitHub closed this PR because ${by} names it with a closing keyword. It isn't merged: the merge train reopened it, and it stays on the train.`,
      );
    } catch (error) {
      if (error instanceof GhError && error.kind === "unavailable") throw error;
      return this.abandon(change, `${CLOSED} by GitHub for ${by}'s closing keyword, and not reopened (${githubWhy(error)})`);
    }
    console.info(`train: ${change.changeId}'s PR, closed by GitHub for ${by}'s closing keyword, reopened`);
  }

  /**
   * `texts` (a description, a commit message) with each closing keyword before another open PR made a plain mention:
   * GitHub closes what a landing PR or commit names so, an open PR too. `own`: the PRs landing now.
   */
  async unlinkOpen(repo: string, texts: string[], own: number[]): Promise<string[]> {
    const open = new Set<number>();
    for (const n of new Set(texts.flatMap((text) => closingRefs(text, repo)))) {
      if (own.includes(n)) continue;
      try {
        if ((await hostApi(this, repo).pull(repo, n)).state === "open") open.add(n);
      } catch {
        // An issue, which its keyword is for; a PR not read is reopened if GitHub closes it (`closed`).
      }
    }
    return open.size === 0 ? texts : texts.map((text) => unlinked(text, repo, open));
  }

  /**
   * A person merged it on GitHub: it counts as merged, as the train's own merge does, and its `pr.merged` says who
   * merged it, so Factory counts it as made by fleetd and merged by them. One the train had asked to merge is settled by
   * what landed instead (landing.ts `proven`). False while that can't be read: it stays where it is.
   */
  async mergedOnGitHub(change: Change, pull: Pull): Promise<boolean> {
    const own = await landing.proven(this, change);
    if (own !== "none") return own === "settled";
    const hand: Record<string, unknown> = { byHand: true, base: pull.base.ref, head: pull.head.ref };
    if (pull.merged_at) hand.mergedAt = pull.merged_at;
    if (pull.merged_by) Object.assign(hand, { mergedBy: pull.merged_by.login, mergedByKind: pull.merged_by.type === "Bot" ? "bot" : "human" });
    await this.finishMerged(change, pull.merge_commit_sha ?? undefined, undefined, undefined, hand);
    return true;
  }

  /**
   * `landed` is the batch PR it landed in with the others, when it did; `left`, what is left to do (its PR's close);
   * `hand`, what `mergedOnGitHub` adds to its event.
   */
  async finishMerged(change: Change, mergedSha: string | undefined, landed?: batch.Landed, left?: string, hand?: Record<string, unknown>): Promise<void> {
    const sha = mergedSha?.toLowerCase();
    const merged = this.update(change.changeId, undefined, (c) => {
      const { lastError: _, ...rest } = c;
      return {
        ...rest,
        state: "merged",
        ...(sha !== undefined ? { mergedSha: sha } : {}),
        ...(left !== undefined ? { lastError: left } : {}),
        ...(hand !== undefined ? { byHand: true } : {}),
      };
    });
    if (!merged) return;
    this.mergeRefusals.delete(change.changeId);
    const asSha = sha !== undefined ? ` as ${short(sha)}` : "";
    const data: Record<string, unknown> = { changeId: merged.changeId, workstreamId: merged.workstreamId, repo: merged.repo, prNumber: merged.prNumber };
    if (sha !== undefined) data.mergedSha = sha;
    if (merged.taskId !== undefined) data.taskId = merged.taskId;
    data.mergedAt = isoMs(this.nowMs());
    if (landed) data.batchPr = landed.prNumber;
    if (hand) Object.assign(data, hand);
    else if (askedToMerge(merged)) data.askedBy = merged.mergeAsked!.by;
    const note = landed ? ` in batch #${landed.prNumber}` : "";
    this.emit(merged.projectRef, "pr.merged", `${merged.changeId} merged: ${merged.repo}#${merged.prNumber}${asSha}${note}`, data);
    this.host.mergeOver?.(merged.projectRef, merged.prNumber, merged.prUrl);
    await this.wakeLead(merged.projectRef, prMerged(merged.changeId, merged.prUrl, asSha, merged.taskId), merged.workstreamId);
    // The PRs held for this one may go now, in whichever repo they are.
    for (const repo of this.records.afterRepos(merged.prUrl)) this.kick(repo);
  }

  /** `why` completes "it ...". From the train's own rebase, or from the queue when GitHub finds it conflicts. */
  async needsRebase(change: Change, why: string): Promise<void> {
    await this.sendBack(change, why, `the merge train could not rebase it: it ${why}`, "");
  }

  /** Parks the Change as needing a rebase with `why`, and tells its author `problem`. */
  private async sendBack(change: Change, why: string, problem: string, details: string): Promise<void> {
    const parked = this.update(change.changeId, ["rebasing", "queued", "reviewing", "ready"], (c) => {
      const out: Change = { ...c, state: "needs_rebase", lastError: errorText(why) };
      // Not reviewed yet: its next head goes to review even if its patch stays the same.
      if (c.state === "reviewing") delete out.patchId;
      return out;
    });
    if (!parked) return;
    this.emit(change.projectRef, "change.needs_rebase", `${change.changeId} needs a rebase: ${why}`, {
      changeId: change.changeId,
      workstreamId: change.workstreamId,
    });
    await this.tellAuthorWith(parked, problem, details);
  }

  /** `stall` when CI ran out of time rather than went red: the train keeps reading its head's checks. */
  async ciFailed(change: Change, failing: CheckRun[], stall?: Stall, own: Flaky[] = []): Promise<void> {
    const names = failing.map((r) => `${r.name} (${r.conclusion ?? r.status})`);
    const logUrl = failing.find((r) => r.html_url)?.html_url ?? undefined;
    let why: string;
    if (stall) {
      let what = stallWhy(stall, this.options);
      if (stall.kind === "no_checks") {
        // Commit statuses alone aren't the CI of a repo with workflows, whose check runs may still come, until named.
        const statuses = await hostApi(this, change.repo).statuses(change.repo, change.headSha).catch(() => []);
        const others = [...new Set(statuses.map((x) => x.context).filter((c) => c !== TRAIN_CONTEXT))];
        if (others.length > 0) {
          const one = others.length === 1;
          what +=
            `. ${others.join(", ")} reported as ${one ? "a commit status" : "commit statuses"}, which the train counts once the base requires ` +
            `${one ? "it" : "them"} or the repo's .fleetd/train.json names ${one ? "it" : "them"}`;
        } else what += `. ${await this.lastCheck(change)}`;
      }
      why = `${CI_TIMED_OUT} on ${short(change.headSha)}: ${what}`;
    } else {
      why = `${CI_FAILED}${short(change.headSha)}: ${names.join(", ")}${logUrl ? ` (log: ${logUrl})` : ""}`;
      if (own.length > 0) why += `; ${ownText(own)}`;
      const wont = wontRerun(this, change.repo, failing).filter((r) => r.conclusion === "cancelled");
      if (wont.length > 0) why += `; ${hostOf(change.repo).name} won't run ${wont.map((r) => r.name).join(", ")} again, so ${PUSH_AGAIN}`;
    }
    const parked = this.update(change.changeId, ["ci", "ci_failed"], (c) => ({ ...c, state: "ci_failed", lastError: errorText(why) }));
    if (!parked) return;
    if (!stall) this.records.startWait(parked, WAIT_CI, parked.headSha, this.nowMs(), failureEvidence(failing));
    const data: Record<string, unknown> = { changeId: change.changeId, workstreamId: change.workstreamId, checks: failing.map((r) => r.name) };
    if (logUrl) data.logUrl = logUrl;
    this.emit(change.projectRef, "change.ci_failed", `${change.changeId} ${why}`, data);
    if (stall?.kind === "queued" || stall?.kind === "running" || stall?.kind === "unsettled") {
      // Its checks are still coming, or none is missing or red, and a push would only start them again: the lead hears of it, and the author is left to work.
      await this.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, `${why}; ${CI_WATCHED}`), change.workstreamId);
      return;
    }
    // Checks that never ran or never reported start only on a push, and a removed job needs its tree changed: either
    // way it is its author's, as red CI is.
    const again = stall !== undefined && stall.kind !== "removed" ? `; ${PUSH_AGAIN}` : "";
    await this.tellAuthor(parked, `the merge train did not merge it: ${why}${again}`);
    // A misnamed check in the bot's train settings, or a rule only a repo admin changes: its lead hears too.
    if (stall?.kind === "never_ran" || stall?.kind === "removed") {
      await this.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, `${why}; its author was told too`), change.workstreamId);
    }
  }

  /** Whether the checks GitHub still waits for on `sha`, its merge first asked for at `sinceMs`, ran out of time (`stalled`). */
  private async checksStalled(repo: string, sha: string, base: string, sinceMs: number): Promise<boolean> {
    // Nothing is out of time before its shortest limit: no read until then.
    if (this.nowMs() - sinceMs < Math.min(this.options.ciTimeoutMs, this.options.ciQueueCeilingMs)) return false;
    const runs = await hostApi(this, repo).allCheckRuns(repo, sha, base).catch(() => undefined);
    return runs !== undefined && stalled(latest(runs), [], [], sinceMs, this.nowMs(), this.options) !== undefined;
  }

  /** Polls the check runs of `sha` until all are done, one is red, or the timeout passes. */
  async waitCi(change: Change, repo: string, sha: string, base: string, lone: next.Lone | undefined, noted: string[]): Promise<CiOutcome> {
    return (await this.watchCi(change, repo, sha, base, lone, noted)) ?? { kind: "timeout", stall: { kind: "unsettled" } };
  }

  /**
   * `waitCi`, given up once `until` passes with its checks not finished (undefined then), running `between`. `riding`:
   * every Change whose PR is in the head at `sha`; one that gets the `hold` label ends the wait.
   */
  async watchCi(
    change: Change,
    repo: string,
    sha: string,
    base: string,
    lone: next.Lone | undefined,
    noted: string[],
    until?: number,
    between?: Between,
    riding: Change[] = [change],
  ): Promise<CiOutcome | undefined> {
    const earlier = new Map<string, string | undefined>();
    let outcome: CiOutcome | undefined;
    try {
      outcome = await this.pollCi(change, repo, sha, base, lone, noted, earlier, until, between, riding);
    } catch (error) {
      if (!this.stopped.signal.aborted) this.records.endWait(change.changeId, WAIT_CI);
      throw error;
    }
    // Its CI's time ends with the wait; a wait cut short (`until`) goes on later.
    if (outcome !== undefined) this.records.endWait(change.changeId, WAIT_CI);
    next.runnerNote(this, noted, undefined, earlier);
    return outcome;
  }

  private async pollCi(
    change: Change,
    repo: string,
    sha: string,
    base: string,
    loneIn: next.Lone | undefined,
    noted: string[],
    earlier: Map<string, string | undefined>,
    until: number | undefined,
    between: Between | undefined,
    riding: Change[],
  ): Promise<CiOutcome | undefined> {
    const lone = loneIn ? { ...loneIn } : undefined;
    // CI's time on this head goes on from where it was before a workspace restart: restarts come often (each update),
    // and one that started it over kept fleetd-cloud #1037 waiting on checks that never started (2026-11-27).
    this.records.startWait(change, WAIT_CI, sha, this.nowMs(), WAITING);
    let start = this.records.wait(change.changeId, WAIT_CI)?.sinceMs ?? this.nowMs();
    const restart = (ms: number) => {
      start = ms;
      this.records.restartWait(change.changeId, WAIT_CI, sha, ms);
    };
    // The checks it waits on, and every one on the head beside them, as last read.
    let last: CheckRun[] = [];
    let own: CheckRun[] = [];
    let queuedSince: number | undefined;
    const reruns: next.Reruns = new Map();
    const failedReruns: next.Reruns = new Map();
    const flaky: Flaky[] = [];
    // Each check run the head showed, and the run of each the train re-ran: GitHub may leave a re-run job out of its
    // list until it starts (fleetd-cloud #824 merged on a red `check` so, 2026-11-23). Either stays pending until a run
    // of it newer than the one re-run is listed: the checks waited on never shrink. A commit status read in place of
    // check runs isn't kept: `requiredReported` judges statuses once check runs are listed.
    const seen = new Set<string>();
    const rerunOf = new Map<string, number>();
    const waiting = (name: string): CheckRun => ({ id: 0, name, status: "queued", conclusion: null });
    const expected = (judged: CheckRun[], runs: CheckRun[], checkRuns: boolean) => {
      const out = judged.map((r) => ((rerunOf.get(r.name) ?? -1) >= r.id ? waiting(r.name) : r));
      for (const name of seen) if (!runs.some((r) => r.name === name)) out.push(waiting(name));
      if (checkRuns) for (const r of out) seen.add(r.name);
      return out;
    };
    const noteReruns = (runs: CheckRun[]) => {
      for (const r of runs) if (next.reran(reruns, r) || next.reran(failedReruns, r)) rerunOf.set(r.name, Math.max(rerunOf.get(r.name) ?? -1, r.id));
    };
    // The PR's diff against its base, read once a failing test needs it.
    let diff: Promise<string> | undefined;
    const mine: Mine = {
      of: async (names) => {
        diff ??= hostApi(this, repo).diff(repo, base, sha);
        try {
          return ownTests(await diff, names);
        } catch (error) {
          diff = undefined;
          console.warn(`train: diff of ${repo}@${short(sha)} not read; its failing tests count as old flakes: ${ghMessage(error)}`);
          return [];
        }
      },
      tests: new Map(),
      own: [],
      failures: new Map(),
    };
    const cancelRead = { n: 0 };
    // Each workflow run's event on the head, once read: a red run a person or a schedule started is left out (prOwn).
    const events = new Map<number, string>();
    let triedLabel = start;
    let told = false;
    let finishedWithout: number | undefined;
    // A PR's own head, not a batch's: it merges alone, so the checks a batch skips are decided here (D204).
    const alone = change.headSha === sha;
    let refreshed = start;
    let asked = this.nowMs();
    for (;;) {
      let all: CheckRun[] = [];
      let unreported: string[] = [];
      let baseRequires: string[] = [];
      let removedRequired: string[] = [];
      let runsRead: CheckRun[] | undefined;
      try {
        const read = await hostApi(this, repo).allCheckRuns(repo, sha, base);
        all = await this.prOwn(repo, sha, read, events);
        // A check only such a run reports is no longer waited for, should an earlier read have counted it (seen).
        for (const r of read) if (!all.some((a) => a.name === r.name)) seen.delete(r.name);
        runsRead = [...latest(all), ...(await this.statusRuns(repo, sha, base, all.length > 0))];
      } catch (error) {
        const reset = limitReset(error);
        if (reset !== undefined) {
          // GitHub's rate limit is used up: waited out, said on the state line, and none of CI's time.
          next.runnerNote(this, noted, limitNote(reset, hostOf(repo).name), earlier);
          const waited = Math.max(reset - this.nowMs(), 0);
          await this.options.sleep(waited);
          restart(start + waited);
          refreshed += waited;
          continue;
        }
        this.warnHourly([`train: check runs not read (${repo}@${sha})`], ghMessage(error), `train: check runs not read (${repo}@${sha}): ${ghMessage(error)}`);
      }
      const fast = await this.fast(repo, base);
      const skips = alone ? ((await next.workflows(this, repo, base))?.batch ?? []) : [];
      if (runsRead) runsRead = next.provenRuns(runsRead, skips);
      const ruled = await this.ruledRuns(repo, base, sha, runsRead ?? []);
      const skippedByBatch = skips.map((b) => b.name);
      // A check the train re-ran for failing is waited for until that re-run is done, in the fast set or not: queued
      // or running, it isn't red, and `gated` would let the PR merge past it.
      const judge = (runs: CheckRun[]) => {
        const judged = gated(runs, fast);
        for (const r of runs) {
          const waited = skippedByBatch.some((n) => next.gatedName(n, r.name)) || flaky.some((f) => f.check === r.name) || ruled.checks.includes(r);
          if (waited && !judged.some((j) => j.name === r.name)) judged.push(r);
        }
        return judged;
      };
      if (runsRead) {
        const judged = judge(runsRead);
        const now = this.nowMs();
        const q = next.queued(judged);
        queuedSince = q > 0 ? (queuedSince ?? now) : undefined;
        const note = queuedSince !== undefined && now - queuedSince >= next.RUNNER_WAIT_MS ? `${next.WAITING_FOR_RUNNERS} (${q} queued)` : undefined;
        next.runnerNote(this, noted, note, earlier);
      }
      const runs = runsRead ?? [];
      const judgedRuns = expected(judge(runs), runs, all.length > 0);
      if (runsRead) {
        own = runs;
        if (judgedRuns.length > 0) last = judgedRuns;
        else if (runs.length > 0) last = runs;
      }
      let judged: Checks = checks(judgedRuns);
      if (judged.kind === "none" && runs.length > 0) judged = { kind: "green" };
      if (judged.kind === "red" && allCancelled(judged.runs)) {
        // A cancelled check is never a failure: the new head goes through instead, or the run is re-run (D191).
        if (await this.superseded(change, repo, sha, judged.runs, cancelRead)) return { kind: "moved" };
        if ((await this.rerunCancelled(repo, judged.runs, all, reruns)) === true) restart(this.nowMs());
        noteReruns(all);
        const wont = wontRerun(this, repo, judged.runs);
        if (wont.length > 0) {
          this.checkSpans(change, sha, runs);
          return { kind: "red", runs: wont };
        }
      } else if (judged.kind === "red" && alone) {
        const now = await rerunFailed(this, repo, sha, judged.runs, all, failedReruns, flaky, mine);
        noteReruns(all);
        if (now === undefined) {
          this.checkSpans(change, sha, runs);
          return mine.own.length > 0 ? { kind: "red", runs: judged.runs, own: mine.own } : { kind: "red", runs: judged.runs };
        }
        if (now) {
          // The re-run's time is its own, and it has had none yet.
          restart(this.nowMs());
          await this.options.sleep(this.busyWait(start, CI_FIRST_WAIT_MS));
          continue;
        }
      } else if (judged.kind === "red") {
        this.checkSpans(change, sha, runs);
        return { kind: "red", runs: judged.runs };
      } else if (judged.kind === "green" && lone && this.holdsForLabel(lone, runs, start)) {
        const now = this.nowMs();
        const unproven = next.unprovenSkips(runs, lone);
        if (lone.label.kind === "failed" && now - triedLabel >= next.LABEL_HOLD_MS) {
          triedLabel = now;
          lone.label = await next.label(this, repo, change.prNumber, false);
        }
        if (!told && now - next.loneSince(lone, start) >= next.LABEL_HOLD_MS) {
          told = true;
          const names = unproven.map((r) => r.name);
          const why = lone.label.kind === "failed" ? `the train could not put \`${NEXT_LABEL}\` on it` : "no run replaced them since the label went on";
          const text =
            `CI didn't start for the labelled PR: ${names.join(", ")} skipped, and ${why}. The train keeps waiting ` +
            "and won't merge it on a skipped check; check the repo's label workflow.";
          console.warn(`train: label run missing for ${change.changeId}: ${text}`);
          await this.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text), change.workstreamId);
        }
      } else if (judged.kind === "green") {
        const config = await this.ciConfigOk(repo, base);
        const required = config?.requiredChecks;
        let waits = mustReport(fast, required, await this.knownSettings(repo, base));
        for (const name of skippedByBatch) {
          waits ??= [];
          if (!waits.includes(name) && !runs.some((r) => next.gatedName(name, r.name))) waits.push(name);
        }
        baseRequires = required ? [...required] : [];
        if (waits) {
          const unrun = waits.filter((n) => !runs.some((r) => next.gatedName(n, r.name)));
          if (unrun.length > 0) {
            const gone = await next.undefinedAt(this, repo, base, sha, unrun);
            if (gone.length > 0) console.info(`train: checks the tree at ${repo}@${sha} doesn't define: ${gone.join(", ")}`);
            waits = waits.filter((n) => config?.requiredComplete === false || baseRequires.includes(n) || !gone.includes(n));
            removedRequired = gone.filter((n) => baseRequires.includes(n));
          }
        }
        const [reported, missing] = await this.requiredReported(repo, sha, runs, waits);
        // What the base's rules wait for without naming a check: the access the train merges with may bypass them.
        unreported = [...missing, ...ruled.missing];
        baseRequires.push(...ruled.missing);
        if (reported.kind === "red") {
          this.checkSpans(change, sha, runs);
          return { kind: "red", runs: reported.runs };
        }
        if (reported.kind === "green" && ruled.missing.length === 0) {
          const cancelled = cancelledRequired(all, config?.requiredComplete ? required : undefined);
          if (cancelled.length === 0) {
            this.checkSpans(change, sha, runs, flaky);
            await flakyNote(this, change, sha, flaky);
            return { kind: "green" };
          }
          if (await this.superseded(change, repo, sha, cancelled, cancelRead)) return { kind: "moved" };
          // Re-runs spent, it waits for the timeout: cancelled is no failure (D191).
          if ((await this.rerunCancelled(repo, cancelled, all, reruns)) === true) restart(this.nowMs());
          noteReruns(all);
          const wont = wontRerun(this, repo, cancelled);
          if (wont.length > 0) {
            this.checkSpans(change, sha, runs);
            return { kind: "red", runs: wont };
          }
        }
      } else if (judged.kind === "pending") {
        // A check GitHub left pending under a finished run never finishes by itself: its run goes again. The re-run's
        // time is its own.
        if ((await rerunStale(this, repo, sha, judgedRuns))?.now) restart(this.nowMs());
      }
      if (until !== undefined && this.nowMs() >= until) return undefined;
      const neverRan = unreported.filter((n) => !baseRequires.includes(n));
      const finished = all.length > 0 && all.every((r) => r.status === "completed");
      if (finished && removedRequired.length > 0) {
        this.checkSpans(change, sha, last);
        return { kind: "timeout", stall: { kind: "removed", names: removedRequired } };
      }
      const now = this.nowMs();
      finishedWithout = finished && neverRan.length > 0 ? (finishedWithout ?? now) : undefined;
      if (finishedWithout !== undefined && now - finishedWithout >= NEVER_RAN_WAIT_MS) {
        this.checkSpans(change, sha, last);
        return { kind: "timeout", stall: { kind: "never_ran", names: neverRan } };
      }
      const stall = stalled(own, last.filter((r) => r.status !== "completed"), unreported, start, now, this.options);
      if (stall) {
        this.checkSpans(change, sha, last);
        // What the base's rules want beyond named checks (`ruled`) is no check's name: a batch is judged on it by itself.
        const absent = unreported.filter((n) => !ruled.missing.includes(n));
        const needs = [...last.filter((r) => r.status !== "completed").map((r) => r.name), ...(lone ? next.unprovenSkips(own, lone).map((r) => r.name) : []), ...absent];
        return {
          kind: "timeout",
          stall: stall.kind === "unreported" ? { ...stall, all: unreported.every((n) => baseRequires.includes(n)) } : stall,
          ...(alone ? { onlyAlone: onlyAlone(own, skips), needs: [...new Set(needs)] } : {}),
        };
      }
      // A push while the train waits on CI: the PRs waiting in line take their new heads now.
      if (now - refreshed >= hostApi(this, repo).spread(this.options.pollIntervalMs, repo)) {
        refreshed = now;
        const moved = alone ? await this.headMoved(change, repo, sha) : false;
        if (moved === "head" || moved === "closed") return moved === "closed" ? { kind: "moved", closed: true } : { kind: "moved" };
        // A `hold` put on now gives the line to the next PR at once, not when this CI ends or times out.
        const ids = moved === "held" ? [change.changeId] : alone ? [] : await this.heldNow(riding);
        if (ids.length > 0) return { kind: "held", ids };
        // Nothing reported yet: a workflow still to start, or none that runs on it (GitHub didn't answer before).
        if (alone && last.length === 0 && now - asked >= NO_CI_RECHECK_MS) {
          asked = now;
          const gone = await this.goneChecks(change, base, true);
          if (gone) return { kind: "none", gone };
          if (runsRead && (await this.unstartedChecks(change, base, start))) return { kind: "missing" };
        }
        await this.refresh(repo);
      }
      // A pass waiting on CI is the train running: keep its source live and main CI read.
      this.options.fresh.touch(freshTrain(repo), this.nowMs());
      const train = this.records.train(repo);
      if (train) await this.mainCiPass(repo, train.projectRef);
      // A writer's PR opened meanwhile goes on now, not once this CI ends minutes later (#742, #743).
      // Never what ends this wait: a failed read is logged, and the next poll tries again.
      if (train) {
        try {
          await this.readyPass(repo, train.projectRef);
        } catch (error) {
          this.warnHourly([`train: ready pass of ${repo} in CI failed`], String(error), `train: ready pass of ${repo} in CI failed: ${error}`);
        }
      }
      if (between) await between();
      await this.options.sleep(this.busyWait(start, CI_FIRST_WAIT_MS));
    }
  }

  /** Those of `changes` whose PR has the `hold` label now; one that can't be read is asked about at the next look. */
  private async heldNow(changes: Change[]): Promise<string[]> {
    const ids: string[] = [];
    for (const c of changes) {
      try {
        const pull = await hostApi(this, c.repo).pull(c.repo, c.prNumber);
        if (pull.state === "open" && !pull.merged && isHeld(pull)) ids.push(c.changeId);
      } catch (error) {
        this.warnHourly([`train: PR of ${c.changeId} not read`], ghMessage(error), `train: PR of ${c.changeId} not read: ${ghMessage(error)}`);
      }
    }
    return ids;
  }

  /** A Change that got the `hold` label while the train had it: back in line, held, and the next PR goes. */
  stepAside(change: Change): void {
    console.info(`train: ${change.changeId} got the \`hold\` label while the train had it; it waits in line, held`);
    const updated = this.update(change.changeId, ["rebasing", "ci", "merging"], (c) => ({ ...c, state: batch.reviewed(c) ? "ready" : "reviewing", lastError: HELD }));
    if (updated && heldFor(updated) === "hold") {
      const now = this.nowMs();
      this.records.startWait(updated, WAIT_HOLD, String(now), now, WAITING);
    }
  }

  /** Sets or clears a person's urgent priority on an open PR in the merge train. */
  setUrgent(repo: string, prNumber: number, urgent: boolean): Change {
    const key = repo.toLowerCase();
    const current = this.records.openFor(key, prNumber);
    if (!current) {
      throw err("not_found", `${repo}#${prNumber} is not open on the merge train.`, "Only an open PR in the merge train can be marked urgent.");
    }
    const updated = this.update(current.changeId, [current.state], (c) => {
      if (urgent) return { ...c, urgent: true };
      const { urgent: _u, ...rest } = c;
      return rest;
    });
    const out = updated ?? current;
    this.kick(key);
    return out;
  }

  /**
   * A person pressed Merge on a PR that waits for one: the train takes it like any other, with every check it makes, and
   * stops short of its base's own rules (a `hold` label, an approval) as ever. It holds for this change alone
   * (`askedToMerge`): new work pushed to the PR waits for a person again. Pressed twice, it is asked once.
   */
  askMerge(repo: string, prNumber: number, person: PersonRef): Change {
    const key = repo.toLowerCase();
    const name = `${repo}#${prNumber}`;
    const change = this.records.openFor(key, prNumber);
    if (!change) throw err("not_found", `${name} isn't waiting to be merged.`, "It may have been merged or closed: reload it.");
    if (askedToMerge(change)) return change;
    const held = heldFor(change);
    if (held !== "person" || change.patchId === undefined) {
      const host = hostOf(repo).name;
      if (held === "approval") throw err("failed", `${name} needs an approval on ${host} first.`, `Approve it on ${host}: fleetd merges it then.`);
      if (held === "hold") throw err("failed", `${name} is on hold.`, `Take the \`hold\` label off it on ${host} first.`);
      throw err("failed", `${name} isn't ready to merge yet.`, "The chat says when it is.");
    }
    if (!this.records.mergeReady(change)) throw err("failed", `${name}'s checks haven't passed yet.`, "The chat says when it is ready to merge.");
    const { patchId } = change;
    const asked = this.update(change.changeId, ["ready"], (c) => {
      const { lastError: _, mergeRule: _rule, ...rest } = c;
      return { ...rest, mergeAsked: { by: person, at: this.nowIso(), patchId } };
    });
    if (!asked) throw err("failed", `${name} just changed.`, "Reload it and try again.");
    this.personChecks.delete(change.changeId);
    this.kick(key);
    return asked;
  }

  /** A green read of a PR merged alone still holds for a skipped check its label runs. */
  private holdsForLabel(lone: next.Lone, runs: CheckRun[], start: number): boolean {
    const unproven = next.unprovenSkips(runs, lone);
    // Workflows not read yet: the hold lasts `LABEL_HOLD_MS`, then the skips count.
    return unproven.length > 0 && (lone.gate.kind !== "unknown" || this.nowMs() - next.loneSince(lone, start) < next.LABEL_HOLD_MS);
  }

  /** Whether the checks `required` names have all reported green on `sha`, with those that reported nothing. */
  private async requiredReported(repo: string, sha: string, runs: CheckRun[], required: string[] | undefined): Promise<[Checks, string[]]> {
    const req = required ?? [];
    if (req.every((n) => n === TRAIN_CONTEXT || runs.some((r) => r.name === n))) return [{ kind: "green" }, []];
    try {
      const statuses = await hostApi(this, repo).statuses(repo, sha);
      const missing = req
        .filter((n) => n !== TRAIN_CONTEXT)
        .filter((n) => !runs.some((r) => r.name === n))
        .filter((n) => !statuses.some((s) => s.context === n));
      return [requiredChecks(runs, statuses, req), missing];
    } catch (error) {
      this.warnHourly([`train: commit statuses not read (${repo}@${sha})`], ghMessage(error), `train: commit statuses not read (${repo}@${sha}): ${ghMessage(error)}`);
      return [{ kind: "pending" }, []];
    }
  }

  /**
   * What `base`'s rules wait for on `sha` beyond its required checks (`Gates`): the checks among `runs` they come with,
   * and the workflows and scans not passed there yet. A workflow passed when its newest run for each event succeeded or
   * was skipped.
   */
  private async ruledRuns(repo: string, base: string, sha: string, runs: CheckRun[]): Promise<{ checks: CheckRun[]; missing: string[] }> {
    const gates = (await this.ciConfigOk(repo, base))?.gates;
    const passed = (r: { status?: string; conclusion?: string | null }) => r.status === "completed" && ["success", "skipped", "neutral"].includes(r.conclusion ?? "");
    const checks: CheckRun[] = [];
    const missing: string[] = [];
    for (const tool of gates?.scans ?? []) {
      const scan = runs.filter((r) => r.name === tool && r.app?.slug === "github-advanced-security");
      checks.push(...scan);
      if (scan.length === 0 || !scan.every(passed)) missing.push(`${tool} (a required scan)`);
    }
    const quality = gates?.quality ? runs.filter((r) => r.name.startsWith(QUALITY_CHECK)) : [];
    checks.push(...quality);
    if (!quality.every(passed)) missing.push(QUALITY_CHECK);
    if (!gates || (gates.runs.length === 0 && gates.quality !== "on")) return { checks, missing };
    let started: ShaRun[] = [];
    try {
      started = await hostApi(this, repo).shaRuns(repo, sha);
    } catch (error) {
      this.warnHourly([`train: workflow runs of ${repo}@${short(sha)} not read`], ghMessage(error), `train: workflow runs of ${repo}@${short(sha)} not read: ${ghMessage(error)}`);
    }
    const wait = (its: ShaRun[], workflows: number, name: string) => {
      const newest = its.filter((r) => !its.some((o) => o.workflow_id === r.workflow_id && o.event === r.event && o.id > r.id));
      checks.push(...runs.filter((r) => newest.some((n) => n.id === workflowRun(r))));
      if (new Set(newest.map((r) => r.workflow_id)).size < workflows || !newest.every(passed)) missing.push(name);
    };
    for (const path of new Set(gates.runs.map((w) => w.path))) {
      // GitHub starts a rule's workflow as one of its own, apart from the repo's of that path, even in the repo that
      // has the file. A run doesn't name the repo its file is from: two repos' workflows of one path are two to wait for.
      const its = started.filter((r) => r.path === path && r.workflow_url?.includes("/required_workflows/"));
      wait(its, new Set(gates.runs.filter((w) => w.path === path).map((w) => w.repository_id)).size, `${path} (a required workflow)`);
    }
    if (gates.quality === "on") wait(started.filter((r) => r.path === QUALITY_PATH), 1, "Code Quality (a required analysis)");
    return { checks, missing };
  }

  /** Whether the PR of a Change in CI alone at `sha` has moved to another head, read once per newer cancelled check. */
  private async superseded(change: Change, repo: string, sha: string, cancelled: CheckRun[], read: { n: number }): Promise<boolean> {
    const newest = cancelled.reduce((m, r) => Math.max(m, r.id), 0);
    if (change.headSha !== sha || newest <= read.n) return false;
    read.n = newest;
    return ["head", "closed"].includes((await this.headMoved(change, repo, sha)) || "");
  }

  /**
   * Whether the Change's PR has a head other than `sha` now, or is no longer open ("closed": closed or merged on GitHub
   * while the train waited on its CI), or has the `hold` label ("held"). False when it can't be read.
   */
  private async headMoved(change: Change, repo: string, sha: string): Promise<false | "head" | "closed" | "held"> {
    try {
      const pull = await hostApi(this, repo).pull(repo, change.prNumber);
      if (pull.merged || pull.state !== "open") return "closed";
      return pull.head.sha.toLowerCase() !== sha ? "head" : isHeld(pull) ? "held" : false;
    } catch (error) {
      this.warnHourly([`train: PR of ${change.changeId} not read`], ghMessage(error), `train: PR of ${change.changeId} not read: ${ghMessage(error)}`);
      return false;
    }
  }

  /**
   * `runs` on a PR's head without those of the workflow runs a person or a schedule started there (a Nightly tried on the
   * branch, W864): they check nothing of the PR's own CI, so the train neither waits on them nor re-runs them, as it
   * leaves them on the base (mergesOwn). A manual run of a workflow that also ran for the PR there counts (prRunEvents). Read when a red run is of a workflow run whose event `events` doesn't hold yet,
   * which keeps each one read; unread, every run counts.
   */
  private async prOwn(repo: string, sha: string, runs: CheckRun[], events: Map<number, string>): Promise<CheckRun[]> {
    const unknown = (r: CheckRun) => {
      const run = workflowRun(r);
      return run !== undefined && !events.has(run);
    };
    if (runs.some((r) => isRed(r) && unknown(r))) {
      try {
        for (const [id, event] of prRunEvents(await hostApi(this, repo).shaRuns(repo, sha))) events.set(id, event);
        // A run GitHub didn't list among the head's is the PR's, as far as anyone knows: not asked about again.
        for (const r of runs) if (unknown(r)) events.set(workflowRun(r) ?? 0, "");
      } catch (error) {
        this.warnHourly([`train: workflow runs of ${repo}@${short(sha)} not read`], ghMessage(error), `train: workflow runs of ${repo}@${short(sha)} not read: ${ghMessage(error)}`);
      }
    }
    return mergesOwn(runs, [...events]);
  }

  /** Re-runs each job whose required check reads cancelled, on its own: whether it re-ran any; undefined when it can't. */
  async rerunCancelled(repo: string, cancelled: CheckRun[], runs: CheckRun[], reruns: next.Reruns): Promise<boolean | undefined> {
    const r = await next.rerunJobs(this, repo, cancelled, runs, reruns, CANCELLED_RERUNS);
    return !r.unknown && !r.spent && !r.gaveUp ? r.now : undefined;
  }

  /**
   * The checks no longer waited for on `change`'s PR into `base`, or undefined where it gets CI: `base` requires a check
   * other than the train's own (or may), or its `.fleetd/train.json` waits for one, a rule of it waits for a run (an
   * organization's required workflow), a workflow file of `base` or of the PR's head (`heads[0]`) runs on it
   * (`prHasWorkflow`: one that only deploys on pushes to main doesn't), or another provider that reported in the repo
   * before isn't gone since (other_ci.ts, the cloud's rule too).
   * Throws while one of those can't be read.
   */
  private async ciGone(change: Change, base: string, heads: string[]): Promise<Seen[] | undefined> {
    const repo = change.repo;
    const ci = await this.ciConfig(repo, base);
    if (!ci.requiredComplete || ci.requiredChecks.some((c) => c !== TRAIN_CONTEXT)) return undefined;
    const settings = await repoChecks(this, repo, base);
    if (!settings || settings.fastChecks.length > 0) return undefined;
    if (ci.gates?.ruled === true || (await this.runsWorkflow(change, base, heads[0]!, ci))) return undefined;
    return (await otherCi(this.history(change, heads), this.nowMs())).gone;
  }

  /** Whether a workflow file of `base` or of the PR's head `sha` that isn't switched off runs on the Change's PR (`prHasWorkflow`). */
  private async runsWorkflow(change: Change, base: string, sha: string, ci: BaseConfig): Promise<boolean> {
    const repo = change.repo;
    const copies = await this.workflowCopies(repo, base, sha, ci);
    if (copies.head.length + copies.base.length === 0) return false;
    const pull = await hostApi(this, repo).pull(repo, change.prNumber);
    // A fork's pushes are its own repo's: not told here.
    const fork = pull.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase();
    const push = async () => (fork ? undefined : await hostApi(this, repo).headPush(repo, pull.head.ref, sha));
    return prHasWorkflow(copies, { base, head: pull.head.ref }, {
      paths: () => this.changePaths([change]),
      pushed: async () => {
        const made = await push();
        return made && hostApi(this, repo).pushedFiles(repo, base, sha, made.before);
      },
      acts: async () => {
        const made = await push();
        const opened = Date.parse(String(pull.created_at));
        const since = made && (await hostApi(this, repo).pullEvents(repo, change.prNumber, made.at - PUSH_SLACK_MS));
        if (!made || !since || Number.isNaN(opened)) return undefined;
        return new Set([...since.map(([act]) => act), ...(made.at <= opened + PUSH_SLACK_MS ? ["opened"] : []), ...(made.at >= opened - PUSH_SLACK_MS ? ["synchronize"] : [])]);
      },
    });
  }

  /** Workflow files cached by commit. With a CI config, exclude those switched off. */
  async workflowFilesAt(repo: string, commit: string, ci?: BaseConfig): Promise<[string, string][]> {
    const key = `${repo}@${commit}`;
    const files = this.workflowsAt.get(key) ?? (await hostApi(this, repo).workflowFiles(repo, commit));
    // The oldest goes as a new one comes: a commit's files never change, and a pass asks about the same few.
    this.workflowsAt.set(key, files);
    if (this.workflowsAt.size > WORKFLOWS_KEPT) this.workflowsAt.delete(this.workflowsAt.keys().next().value!);
    return files.filter(([path]) => !ci?.disabled?.includes(path));
  }

  /**
   * `base`'s own workflow files, not the repo's list of workflows, which has GitHub's Pages and Dependabot; and those at
   * `sha`, as a PR that adds the repo's first workflow is tested by it. None that is switched off.
   */
  private async workflowCopies(repo: string, base: string, sha: string, ci: BaseConfig): Promise<Copies> {
    const tip = await hostApi(this, repo).branchSha(repo, base);
    return { base: await this.workflowFilesAt(repo, tip, ci), head: await this.workflowFilesAt(repo, sha, ci), current: () => hostApi(this, repo).contains(repo, tip, sha) };
  }

  /**
   * Whether CI runs on the batch PR into `base` of `members`, in the order they merge into its branch, `name` in the
   * train's namespace: a workflow file takes it, a rule waits for a run, or another provider reports. A check the base
   * requires, which only the PRs' own branches start, isn't CI for the batch. `sha`: its head once built, whose
   * workflow files count; before, the first PR's stand in. Unread counts as CI, but not files GitHub doesn't list in
   * full: those PRs go alone, each by its own checks.
   */
  async batchHasCi(members: Change[], base: string, name: string, sha?: string): Promise<boolean> {
    const [first, last] = [members[0]!, members.at(-1)!];
    try {
      const ci = await this.ciConfig(first.repo, base);
      const branch = await batch.scratchBranch(this, first, name);
      if (ci.gates?.ruled || branch === undefined) return true;
      const copies = await this.workflowCopies(first.repo, base, sha ?? first.headSha, ci);
      let cut = false;
      const files = async (of: Change[]) => {
        const paths = await this.changePaths(of);
        cut ||= paths === undefined;
        return paths;
      };
      // Each PR merged into its branch is a push of its own: its head comes with the last one's files.
      const reads = { paths: () => files(members), pushed: () => files([last]), acts: async () => new Set(["opened"]) };
      if (await prHasWorkflow(copies, { base, head: branch }, reads)) return !cut;
      return (await otherCi(this.history(first, prHeads(first)), this.nowMs())).gone === undefined;
    } catch {
      return true;
    }
  }

  /**
   * What other_ci.ts reads of the Change's repo, for its PR with `heads`. What other commits than its current head show
   * is kept `CI_CONFIG_TTL_MS`.
   */
  private history(change: Change, heads: string[]): History {
    const repo = change.repo;
    const api = hostApi(this, repo);
    const kept = async <T>(what: string, read: () => Promise<T>): Promise<T> => {
      let known = this.ciHistory.get(repo);
      if (!known || this.nowMs() - known[0] >= CI_CONFIG_TTL_MS) this.ciHistory.set(repo, (known = [this.nowMs(), new Map()]));
      if (!known[1].has(what)) known[1].set(what, await read());
      return known[1].get(what) as T;
    };
    const checksOf = async (sha: string) => ({ runs: await api.allCheckRuns(repo, sha), statuses: await api.statuses(repo, sha) });
    const branch = () => kept("branch", () => api.defaultBranch(repo));
    return {
      repo,
      heads,
      pr: async () => {
        const pull = await api.pull(repo, change.prNumber);
        // A fork's pushes are its own repo's: not told here.
        return { pull, pushes: pull.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() ? (await api.pushes(repo, pull.head.ref)).pushes : [] };
      },
      acts: (n) => kept(`acts ${n}`, () => api.pullEvents(repo, n, 0)),
      main: () => kept("commits", async () => api.recentCommits(repo, await branch(), CI_HISTORY)),
      pulls: () => kept("pulls", () => api.recentPulls(repo)),
      open: () => kept("open", async () => (await api.openPulls(repo)).map((p) => p.head.sha.toLowerCase())),
      pushes: () => kept("pushes", () => api.pushes(repo)),
      known: () => this.github.reported.get(repo),
      checks: async (sha, quiet) => {
        if (quiet !== undefined && this.silentHeads.get(`${repo}@${sha}`) === quiet) return { runs: [], statuses: [] };
        const shown = sha === heads[0] ? await checksOf(sha) : await kept(`checks ${sha}`, () => checksOf(sha));
        if (quiet !== undefined && reports(shown).length === 0 && !mayLack(shown)) this.silentHeads.set(`${repo}@${sha}`, quiet);
        return shown;
      },
    };
  }

  /** What a note about the Change's silent head says of the check it waits for. */
  private async lastCheck(change: Change): Promise<string> {
    try {
      const wanted = await this.namedChecks(change.repo, (await hostApi(this, change.repo).pull(change.repo, change.prNumber)).base.ref);
      return seenText(await lastSeen(this.history(change, prHeads(change)), this.nowMs(), wanted), wanted);
    } catch {
      return "Its earlier checks couldn't be read";
    }
  }

  /** Whether no CI runs on the Change's PR into `base`: `goneChecks` says which it no longer waits for. */
  async withoutCi(change: Change, base: string, fresh = false): Promise<boolean> {
    return (await this.goneChecks(change, base, fresh)) !== undefined;
  }

  /**
   * Whether no CI is known to run on PRs into `base` of `repo`, before a PR exists (used when starting a writer):
   * `base` requires no check other than the train's own, `.fleetd/train.json` waits for none, no rule waits for a run,
   * no active workflow on `base` runs on PRs (or pushes to `branch`), and no external CI provider reported on recent
   * commits or PR heads. False when CI exists or when any of those can't be read.
   */
  async repoWithoutCi(repo: string, base: string, branch = "fleetd/branch"): Promise<boolean> {
    try {
      const ci = await this.ciConfig(repo, base);
      if (!ci.requiredComplete || ci.requiredChecks.some((c) => c !== TRAIN_CONTEXT)) return false;
      const settings = await repoChecks(this, repo, base);
      if (!settings || settings.fastChecks.length > 0) return false;
      if (ci.gates?.ruled === true) return false;
      const api = hostApi(this, repo);
      const tip = await api.branchSha(repo, base);
      const files = await this.workflowFilesAt(repo, tip, ci);
      if (files.length > 0 && runsOnPr(files, { base, head: branch }) !== false) return false;
      if ((this.github.reported.get(repo)?.size ?? 0) > 0) return false;
      const kept = async <T>(what: string, read: () => Promise<T>): Promise<T> => {
        let known = this.ciHistory.get(repo);
        if (!known || this.nowMs() - known[0] >= CI_CONFIG_TTL_MS) this.ciHistory.set(repo, (known = [this.nowMs(), new Map()]));
        if (!known[1].has(what)) known[1].set(what, await read());
        return known[1].get(what) as T;
      };
      const [commits, { pulls }] = await Promise.all([
        kept(`commits ${base}`, () => api.recentCommits(repo, base, CI_HISTORY)),
        kept("pulls", () => api.recentPulls(repo)),
      ]);
      const half = Math.ceil(CI_HISTORY / 2);
      const prShas = pulls.filter((p) => !p.head.ref.endsWith("train/batch")).slice(0, half).map((p) => p.head.sha);
      const baseShas = [tip, ...commits].slice(0, half);
      const shas = [...new Set([...prShas, ...baseShas])];
      const checks = await Promise.all(
        shas.map((sha) => kept(`checks ${sha}`, async () => ({ runs: await api.allCheckRuns(repo, sha), statuses: await api.statuses(repo, sha) }))),
      );
      return checks.every((shown) => reports(shown).length === 0 && !mayLack(shown));
    } catch {
      return false;
    }
  }

  /**
   * The checks no longer waited for on the Change's PR into `base` when no CI runs on it, none where it never had any
   * (`ciGone`, with what reports on the Change's head and on each head it was reviewed at: CI that reports only on PRs,
   * not yet on a fresh rebase, still counts): nothing will ever report on it, so it merges once its review approves it
   * (D642). Undefined when it has CI, or while that can't be read: an unread repo is never taken for one with no CI.
   * `fresh`: never on the base's rules as read up to `CI_CONFIG_TTL_MS` ago, for a merge with no CI, as the repo may just
   * have gained some; nor when anything is on the PR's head once all else is read, which its CI wait judges.
   */
  private async goneChecks(change: Change, base: string, fresh = false): Promise<Seen[] | undefined> {
    const repo = change.repo;
    const heads = prHeads(change);
    try {
      let gone = await this.ciGone(change, base, heads);
      if (!gone || !fresh) return gone;
      this.ciConfigs.delete(`${repo}\u0000${base}`);
      this.ciHistory.delete(repo);
      this.repoChecks.delete(`${repo}\u0000${base}`);
      gone = await this.ciGone(change, base, heads);
      if (!gone) return undefined;
      const api = hostApi(this, repo);
      const last = [...(await this.prOwn(repo, heads[0]!, await api.allCheckRuns(repo, heads[0]!, base), new Map())).map((r) => r.name), ...(await api.statuses(repo, heads[0]!)).map((s) => s.context)];
      return last.every((name) => name === TRAIN_CONTEXT) ? gone : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The commit statuses on `sha` as check runs, for a head no check run reports on: CI another provider reports. The
   * fast set's where there is one; else every status, in a repo with no workflow, whose check runs would still be to
   * come. None while the base's rules can't be read: known ones never make a status enough. While they don't name every
   * check the base requires, any status may be one: every status, `beside` check runs too, where known rules do as each
   * status is one more to wait for.
   */
  async statusRuns(repo: string, sha: string, base: string, beside = false): Promise<CheckRun[]> {
    const ci = beside ? await this.ciConfigOk(repo, base) : await this.ciConfig(repo, base).catch(() => undefined);
    if (ci && !ci.requiredComplete && (beside || ci.workflows.length === 0 || (await this.namedChecks(repo, base)).length > 0)) return statusRuns(await hostApi(this, repo).statuses(repo, sha), new Fast([], { fastChecks: [], afterMerge: [] }));
    if (beside) return [];
    const fast = await this.fast(repo, base);
    if (!fast || !ci || (fast.set.length === 0 && ci.workflows.length > 0)) return [];
    return statusRuns(await hostApi(this, repo).statuses(repo, sha), fast);
  }

  /**
   * `base`'s rules as the train follows them. While they can't be read, what it did before it read any stands in, and
   * `unread` says so: a squash, and no approval but one a refused merge taught it (`approvalBases`).
   */
  async rules(repo: string, base: string): Promise<BaseRules> {
    let rules: BaseRules;
    try {
      rules = (await this.ciConfig(repo, base)).rules;
    } catch (error) {
      rules = { approval: false, dismissStale: false, method: "squash", unread: [(error as Error).message] };
    }
    for (const what of rules.unread) {
      const then = holdsForRules(repo, rules.unread) === undefined ? "the train goes on as before it read them" : "its PRs wait";
      this.warnHourly([`train: rules of ${repo} ${base} not read`], what, `train: rules of ${repo} ${base} not read, so ${then}: ${what}`);
    }
    // Whether a learned base drops approvals on a push isn't known: the careful answer.
    return !rules.approval && this.approvalBases.has(`${repo}\u0000${base}`) ? { ...rules, approval: true, dismissStale: true } : rules;
  }

  /** Why PRs into `base` merge one at a time, never in a batch; undefined where they may batch. */
  async oneAtATime(repo: string, base: string): Promise<string | undefined> {
    const host = noBatches(repo);
    if (host !== undefined) return host;
    const rules = await this.rules(repo, base);
    if (rules.approval) return `PRs into ${base} merge one at a time, as it requires a person's approval of each`;
    if (rules.method !== "squash") return `PRs into ${base} merge one at a time, as the repo allows no squash merge`;
    return undefined;
  }

  /** The checks known to be waited for on a head into `base` while its fast set can't be told: those it is known to require and those the repo's file names. */
  async namedChecks(repo: string, base: string): Promise<string[]> {
    const names = mustReport(undefined, (await this.ciConfigOk(repo, base))?.requiredChecks, await this.knownSettings(repo, base));
    return (names ?? []).filter((n) => n !== TRAIN_CONTEXT);
  }

  /**
   * The fast set of a head into `base`; undefined while the base's rules or the repo's file can't be read in full.
   * `partial`: of the required checks it is known to have, for a look that lets nothing merge (the watch after a merge).
   */
  async fast(repo: string, base: string, partial = false): Promise<Fast | undefined> {
    // Never by rules read before: they may leave out a check the base requires by now.
    const ci = await this.ciConfig(repo, base).catch(() => undefined);
    if (!ci || !(ci.requiredComplete || partial)) return undefined;
    const settings = await repoChecks(this, repo, base);
    return settings ? new Fast(ci.requiredChecks, settings) : undefined;
  }

  /** `base`'s `.fleetd/train.json`; while it can't be read again, as it was last read. */
  private async knownSettings(repo: string, base: string): Promise<TrainSettings | undefined> {
    return (await repoChecks(this, repo, base)) ?? this.records.baseConfig(repo, base).settings;
  }

  /** `base`'s CI config, read at most every `CI_CONFIG_TTL_MS`; one that can't be read, at most once per pass. */
  async ciConfig(repo: string, base: string): Promise<BaseConfig> {
    const key = `${repo}\u0000${base}`;
    const now = this.nowMs();
    const cached = this.ciConfigs.get(key);
    if (cached && now < cached[0]) {
      if (cached[1] instanceof Error) throw cached[1];
      return cached[1];
    }
    try {
      const read = await hostApi(this, repo).ciConfig(repo, base, (config) => this.records.keepBaseConfig(repo, base, { config }));
      // Saved answers can add names, but only this refresh can establish that we have every requirement.
      const ci = read.requiredComplete ? read : { ...read, ...this.requirements(repo, base) };
      let ttl = CI_CONFIG_TTL_MS;
      if (ci.requiredComplete) {
        this.repoChecks.delete(key);
        if (!(await repoChecks(this, repo, base))) {
          ci.requiredComplete = false;
          ttl = this.options.pollIntervalMs;
        }
      }
      this.ciConfigs.set(key, [now + ttl, ci]);
      return ci;
    } catch (error) {
      this.ciConfigs.set(key, [now + this.options.pollIntervalMs, error as Error]);
      throw error;
    }
  }

  /** What `base` requires, each source as last read: what one said then, it still does while it can't be read. */
  private requirements(repo: string, base: string): Requirements | undefined {
    const known = this.records.baseConfig(repo, base).config;
    if (!known) return undefined;
    const { workflows = [], classicChecks = [], ruleChecks, gates } = known;
    return { workflows, requiredChecks: [...new Set([...classicChecks, ...(ruleChecks ?? [])])], requiredComplete: false, gates };
  }

  /** `base`'s CI config; while it can't be read in full, what is known of it, the same after a restart. */
  private async ciConfigOk(repo: string, base: string): Promise<Requirements | undefined> {
    try {
      return await this.ciConfig(repo, base);
    } catch {
      return this.requirements(repo, base);
    }
  }

  /**
   * One `ci.check` span per check run of the deciding poll, and `ci.queue` spans from the train's own push. A check in
   * `flaky` failed and passed when the train re-ran it, and says so (`reran`) for the Factory's figures.
   */
  private checkSpans(change: Change, sha: string, runs: CheckRun[], flaky: Flaky[] = []): void {
    const time = this.host.time();
    if (!time) return;
    const now = this.nowMs();
    const pushedAt = this.pushed.get(change.changeId);
    this.pushed.delete(change.changeId);
    const push = pushedAt && pushedAt[0] === sha ? pushedAt[1] : undefined;
    for (const r of runs) {
      const startMs = r.started_at ? parseMs(r.started_at) : undefined;
      if (startMs === undefined) continue;
      const end = r.completed_at ? parseMs(r.completed_at) : undefined;
      const status = end === undefined ? "incomplete" : ["success", "neutral", "skipped"].includes(r.conclusion ?? "") ? "ok" : r.conclusion === "cancelled" ? "cancelled" : "failed";
      const extra = {
        check: r.name.slice(0, 200),
        ...(r.html_url ? { url: r.html_url.slice(0, 500) } : {}),
        ...(flaky.some((f) => f.check === r.name) ? { reran: true } : {}),
      };
      const lane = `${changeLane(change)}/ci`;
      time.span({ srcKey: `check/${change.changeId}/${sha}/${r.name}`, kind: "ci.check", startMs, endMs: Math.max(end ?? now, startMs), ids: changeIds(change), lane, label: r.name, status, extra });
      if (push !== undefined && push <= startMs) {
        time.span({ srcKey: `ciqueue/${change.changeId}/${sha}/${r.name}`, kind: "ci.queue", startMs: push, endMs: startMs, ids: changeIds(change), lane, label: r.name, extra });
      }
    }
  }

  gateRereview(change: Change): boolean {
    return this.gate.rereview(change);
  }

  /** The gate recorded a verdict: a train waiting on a re-review reads it now. */
  reviewRecorded(): void {
    this.verdicts.notifyWaiters();
  }

  /** The clean `reviews` the gate bound to the Change's patch, added to it. */
  addReviews(change: Change, reviews: ChangeReview[]): Change | undefined {
    return this.update(change.changeId, undefined, (c) => {
      const list = [...c.reviews];
      for (const r of reviews) if (!list.some((x) => sameReview(x, r))) list.push(r);
      return { ...c, reviews: list };
    });
  }

  /** Out of the train and back to review, its place in line kept. */
  toReview(change: Change, why?: string): void {
    this.update(change.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "reviewing", ...(why !== undefined ? { lastError: errorText(why) } : {}) }));
  }

  /**
   * Pulls an unmerged Change (including `ci_failed`) back to `reviewing` and clears any stale clean review
   * recorded for `patchId`, so the train never merges past a late blocking or unreported council lane.
   */
  pullBackToReview(changeId: string, patchId: string, why?: string): Change | undefined {
    return this.update(changeId, ["ready", "rebasing", "ci", "merging", "ci_failed"], (c) => ({
      ...c,
      state: "reviewing",
      reviews: c.reviews.filter((r) => r.patchId !== patchId),
      ...(why !== undefined ? { lastError: errorText(why) } : {}),
    }));
  }

  /** Re-checks the review gate on `change`'s current patch right before merge. */
  reviewReady(change: Change): boolean {
    return this.gate.gateReady === undefined || this.gate.gateReady(change);
  }

  /** The Change's CI passed, but its re-review didn't finish within `reviewWait`: it waits in review. Why. */
  reviewOverdue(change: Change): string {
    if (change.patchId !== undefined) this.overdue.add(`${change.changeId}\u0000${change.patchId}`);
    return `CI passed on ${short(change.headSha)}, but its re-review didn't finish within ${Math.floor(this.options.reviewWaitMs / 60_000)} min; it waits in review, out of the line, and merges once the review is clean`;
  }

  /** Whether the Change's re-review of its current patch already outlasted `reviewWait` once in the train. */
  overdueReview(change: Change): boolean {
    return change.patchId !== undefined && this.overdue.has(`${change.changeId}\u0000${change.patchId}`);
  }

  /**
   * Waits for the re-reviews of `changes`, at most `reviewWait`: each one's outcome; stops at the first blocked, and at
   * once with the Changes `held` when one of `riding` (every PR that merges with them) gets the `hold` label.
   */
  async awaitReviews(changes: Change[], riding: Change[] = changes): Promise<ReviewWait[] | { held: string[] }> {
    const since = this.nowMs();
    let looked = since;
    const out: (ReviewWait | undefined)[] = changes.map(() => undefined);
    const done = () => out.map((o) => o ?? ({ kind: "waiting" } as ReviewWait));
    for (;;) {
      // Registered before the reads, so a verdict recorded during them is not missed.
      const recorded = this.verdicts.notified();
      for (let i = 0; i < changes.length; i++) {
        if (out[i]) continue;
        const v = await this.gate.again(changes[i]!);
        if (v.kind === "ready") out[i] = { kind: "clean", reviews: v.reviews };
        else if (v.kind === "blocked") {
          out[i] = { kind: "blocked" };
          return done();
        }
      }
      const left = this.options.reviewWaitMs - (this.nowMs() - since);
      if (out.every((o) => o !== undefined) || left <= 0) return done();
      this.options.fresh.touch(freshTrain(changes[0]!.repo), this.nowMs());
      await Promise.race([this.options.sleep(Math.min(this.options.pollIntervalMs, left)), recorded]);
      if (this.nowMs() - looked < this.options.pollIntervalMs) continue;
      looked = this.nowMs();
      const held = await this.heldNow(riding);
      if (held.length > 0) return { held };
    }
  }

  /** A pass that could not finish: the Change goes back to ready in its place in line with the reason. */
  putBack(change: Change, why: string): void {
    this.warnHourly([`train: pass failed for ${change.changeId}`], why, `train: pass failed for ${change.changeId}: ${why}`);
    this.update(change.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "ready", lastError: errorText(why) }));
  }

  /**
   * A Change whose PR moved while the train waited on its CI: a new head goes back in line, and a PR closed or merged on
   * GitHub leaves the train now (refresh), not after CI's time ran out: the cloud's train sat on a closed #1037.
   */
  private async leftCi(change: Change, moved: { closed?: true }): Promise<void> {
    if (!moved.closed) return this.putBack(change, CI_SUPERSEDED);
    this.putBack(change, onHost(CI_PR_LEFT, change.repo));
    await this.refresh(change.repo);
  }

  /** The wait before the next read of a Change the train holds: `first`, then an eighth of the time waited so far. */
  private busyWait(sinceMs: number, first: number): number {
    const waited = Math.max(this.nowMs() - sinceMs, 0);
    return Math.min(Math.max(Math.floor(waited / 8), first), this.github.spread(this.options.pollIntervalMs));
  }

  /** The PR after `update-branch` rebased it, once GitHub shows its new head. */
  async rebasedPull(change: Change): Promise<Pull> {
    const start = this.nowMs();
    for (;;) {
      const pull = await hostApi(this, change.repo).pull(change.repo, change.prNumber);
      if (pull.head.sha.toLowerCase() !== change.headSha) return pull;
      if (this.nowMs() - start >= this.options.ciTimeoutMs) {
        throw GhError.failed(`it still shows its old head ${short(change.headSha)} after the rebase`);
      }
      await this.options.sleep(this.busyWait(start, REBASE_FIRST_WAIT_MS));
    }
  }

  /**
   * Git can't bring the Change's branch up to date now, as `why` says: no machine is online with the repo, or it moved
   * meanwhile. It waits in its place in line, and after `ciTimeoutMs` at one head goes to its writer.
   */
  private async cantRebase(change: Change, why: string): Promise<void> {
    const now = this.nowMs();
    this.records.startWait(change, WAIT_REBASE, change.headSha, now, WAITING);
    const since = this.records.wait(change.changeId, WAIT_REBASE)?.sinceMs ?? now;
    if (now - since >= this.options.ciTimeoutMs) {
      this.records.endWait(change.changeId, WAIT_REBASE);
      return this.needsRebase(change, `is behind its base, and git couldn't rebase it for ${Math.round((now - since) / 60_000)} min: ${why}`);
    }
    this.putBack(change, `waiting to be rebased: ${why}`);
    // Its place is tried again at the pace of the line's reads.
    await this.options.sleep(hostApi(this, change.repo).spread(this.options.pollIntervalMs, change.repo));
  }

  /** Rebase on GitHub, CI, status, pinned merge: one ready Change. */
  async take(change: Change): Promise<void> {
    try {
      await this.takeInner(change);
      if (this.records.get(change.changeId)?.state === "merged") this.hostTook(change.repo);
    } catch (error) {
      if (!(error instanceof GhError)) throw error;
      this.hostRefused(change.repo);
      this.putBack(change, githubWhy(error, change.repo));
    }
  }

  /**
   * The repo's host refused what the train took, which goes back in line and would be taken again at once: past
   * `REFUSALS_AT_ONCE` in a row the next pass waits the pause out first, so a host that keeps refusing isn't asked
   * without end.
   */
  hostRefused(repo: string): void {
    const n = (this.refusals.get(repo) ?? 0) + 1;
    this.refusals.set(repo, n);
    if (n > REFUSALS_AT_ONCE) this.pauses.add(repo);
  }

  /** What the train took merged: the next refusal is the first again. A step short of that proves nothing of the next one. */
  hostTook(repo: string): void {
    this.refusals.delete(repo);
  }

  /** Whether the repo's next pass waits the pause out first: a pass at work takes nothing more. */
  pausing(repo: string): boolean {
    return this.pauses.has(repo);
  }

  private async takeInner(change: Change): Promise<void> {
    const repo = change.repo;
    const pull = await this.readPull(repo, change.prNumber);
    this.guardBase(repo, pull.base.ref);
    if (pull.merged) return void (await this.mergedOnGitHub(change, pull));
    if (pull.state !== "open") return this.closed(change);
    if (pull.head.sha.toLowerCase() !== change.headSha) return this.admit(change, pull);
    if (isHeld(pull)) {
      this.update(change.changeId, ["ready"], (c) => ({ ...c, lastError: HELD }));
      return;
    }
    if (await restack(this, change, pull, "merge")) {
      this.invalidatePull(repo, change.prNumber);
      return;
    }
    this.invalidatePull(repo, change.prNumber);
    // A Change in review goes only as a re-review, which runs alongside its CI.
    const rebasing = this.update(change.changeId, ["ready", "reviewing"], (c) => ({ ...c, state: "rebasing" }));
    if (!rebasing) return;
    const base = pull.base.ref;
    // Already tested on the base as it is now: no label, no rebase, and no second CI run on the same tree.
    const tested = await batch.testedAlone(this, change, pull);
    let label: next.Labelled;
    if (tested) {
      console.info(`train: ${change.changeId}'s own CI already passed on the current base`);
      label = { kind: "before" };
    } else label = await next.label(this, repo, change.prNumber, hasLabel(pull, NEXT_LABEL));
    const asItIs = await goesAsItIs(this, change, pull);
    if (asItIs === "unknown") return this.cantRebase(rebasing, "the host is still checking whether the branch merges into its base");
    // Where a push drops a person's approval, GitHub merges the base into the branch instead: none of its commits change.
    // So it does where GitHub can't rebase the branch (merge commits in it).
    const rules = await this.rules(repo, base);
    const update = tested || asItIs ? "current" : rebasesWithGit(repo) ? await updateWithGit(this, rebasing, pull) : supported(await hostApi(this, repo).updateBranch(repo, change.prNumber, !(rules.approval && rules.dismissStale) && pull.rebaseable !== false), "bring a PR's branch up to date");
    if (typeof update === "object") return this.cantRebase(rebasing, update.why);
    this.records.endWait(change.changeId, WAIT_REBASE);
    let rebased: Pull;
    if (update === "conflict") {
      const why = `conflicts with ${base}`;
      if ((await conflicted(this, rebasing, pull, why)) === "regenerating") {
        // Back in its place, out of the line until its new head shows.
        this.update(change.changeId, ["rebasing"], (c) => ({ ...c, state: batch.reviewed(c) ? "ready" : "reviewing" }));
      }
      return;
    } else if (update === "current") rebased = pull;
    else rebased = await this.rebasedPull(change);
    let headSha = change.headSha;
    let patchId = change.patchId;
    if (rebased.head.sha.toLowerCase() !== change.headSha) {
      [headSha, patchId] = await this.seen(change, rebased);
      this.pushed.set(change.changeId, [headSha, this.nowMs()]);
    }
    // Only the update made before review expires. Its replacement goes through ordinary CI once, however long it takes.
    if (!asItIs) this.records.endWait(change.changeId, WAIT_BASE_IN);
    // The gate checks whether the approved diff survived the rebase unchanged, alongside CI.
    const moved = patchId !== rebasing.patchId || headSha !== rebasing.headSha;
    let inCi = this.update(change.changeId, ["rebasing"], (c) => {
      const out: Change = { ...c, headSha, state: "ci" };
      if (moved) {
        if (patchId !== undefined) out.patchId = patchId;
        out.lastError = `the rebase onto ${base} changed the head; its re-review runs alongside CI`;
      }
      return out;
    });
    if (!inCi) return;
    if (moved || !batch.reviewed(inCi)) {
      const v = await this.gate.review(inCi);
      if (v.kind === "ready") inCi = this.addReviews(inCi, v.reviews) ?? inCi;
      else if (v.kind === "blocked") {
        this.toReview(inCi);
        return;
      }
    }
    await this.ciAndMerge(inCi, rebased, base, label);
  }

  /**
   * From CI on the Change's head, in `ci`, to merged: waits for its fast set, posts `fleetd/train` and merges pinned to
   * that head. While its CI runs, ready PRs green on their own heads go in a batch stacked on its head.
   */
  async ciAndMerge(inCi: Change, rebased: Pull, base: string, label: next.Labelled): Promise<void> {
    const repo = inCi.repo;
    const headSha = inCi.headSha;
    const gate = await next.labelGate(this, repo, base);
    const lone = gate.kind === "checks" && gate.names.length === 0 ? undefined : { label, gate };
    const noted = [inCi.changeId];
    const started = this.nowMs();
    const chain: batch.Stage[] = [{ pr: inCi.prNumber, sha: headSha, title: rebased.title, members: [{ change: inCi, pull: rebased }], added: 1, lone: true }];
    // No batch stacks behind it where each PR merges as itself, or when it is urgent.
    const stack = inCi.urgent !== true && (await this.oneAtATime(repo, base)) === undefined && !repoVerifying(this, repo, inCi.projectRef) ? batch.stacker(this, repo, base, chain) : undefined;
    // A PR no CI runs on goes on its review alone. One whose checks exist but haven't started waits for them, its
    // writer told after `checksStartWaitMs` (`unstartedChecks`).
    const without = await this.goneChecks(inCi, base, true);
    const outcome: CiOutcome = without
      ? { kind: "none", gone: without }
      : ((await this.watchCi(inCi, repo, headSha, base, lone, noted, undefined, stack)) ?? { kind: "timeout", stall: { kind: "unsettled" } });
    if (outcome.kind === "missing") return batch.dropBehind(this, chain, "its checks never started", base);
    let gone = outcome.kind === "none" ? outcome.gone : undefined;
    const failed =
      outcome.kind === "green" || gone
        ? undefined
        : outcome.kind === "red"
          ? "didn't pass: its CI red"
          : outcome.kind === "timeout"
            ? `didn't pass: its CI timed out: ${stallWhy(outcome.stall, this.options)}`
            : outcome.kind === "held"
              ? GOT_HOLD
              : "was pushed to during its CI";
    // Out of time alone: the batch stacked on it has this PR in it, and lands both if it can still pass, unless this
    // PR still needs a check no batch runs.
    if (outcome.kind === "timeout" && timeAlone(outcome.stall) && !outcome.onlyAlone?.length) {
      return batch.withBehind(this, repo, base, chain, started, stallWhy(outcome.stall, this.options), () => this.ciFailed(inCi, [], outcome.stall), outcome.needs);
    }
    if (failed) await batch.dropBehind(this, chain, failed, base);
    if (outcome.kind === "red") return this.ciFailed(inCi, outcome.runs, undefined, outcome.own);
    if (outcome.kind === "timeout") return this.ciFailed(inCi, [], outcome.stall);
    if (outcome.kind === "moved") return this.leftCi(inCi, outcome);
    if (outcome.kind === "held") return this.stepAside(inCi);
    // CI passed: the merge also waits for a re-review still at work.
    const current = this.records.get(inCi.changeId);
    if (current && !batch.reviewed(current)) {
      const waits = await this.awaitReviews([current]);
      if ("held" in waits) {
        await batch.dropBehind(this, chain, GOT_HOLD, base);
        return this.stepAside(current);
      }
      const wait = waits[0]!;
      if (wait.kind !== "clean") await batch.dropBehind(this, chain, "was sent back to review", base);
      if (wait.kind === "clean") this.addReviews(current, wait.reviews);
      else if (wait.kind === "blocked") return this.toReview(current);
      else return this.toReview(current, this.reviewOverdue(current));
      if (gone && !(gone = await this.goneChecks(current, base, true))) {
        await batch.dropBehind(this, chain, "goes again", base);
        this.update(current.changeId, ["ci"], (c) => ({ ...c, state: "ready", lastError: GAINED_CI }));
        return;
      }
    }
    // With none to wait for it never waits for a batch's CI: what this look found would be old by then.
    if (gone) await batch.dropBehind(this, chain, "merges alone, as no CI runs on it", base);
    else if (chain.length > 1) return batch.landChain(this, repo, base, chain, started);
    await this.mergeAlone(this.records.get(inCi.changeId) ?? inCi, rebased, base, gone);
  }

  /** A Change in `ci` whose CI passed, reviewed clean, to merged alone; `gone`: no CI runs on it, so on its review alone, by this `goneChecks`. */
  async mergeAlone(inCi: Change, rebased: Pull, base: string, gone?: Seen[]): Promise<void> {
    // Where a landing not as checked stops the repo's line, one merge at a time: each is known before the next is asked for.
    const turn = new Turn(readsMergeBack(inCi.repo) ? this.mergeLocks.of(inCi.repo) : undefined);
    try {
      await this.mergeInTurn(inCi, rebased, base, gone, turn);
    } finally {
      turn.leave();
    }
  }

  /** `mergeAlone`, holding `turn` from its last look at the base to the merge's answer, and not while it waits for CI. */
  private async mergeInTurn(inCi: Change, rebased: Pull, base: string, gone: Seen[] | undefined, turn: Turn): Promise<void> {
    const repo = inCi.repo;
    const headSha = inCi.headSha;
    const noted = [inCi.changeId];
    // Asked again right before the merge: its bot may have come to people merging, or its rules changed, while it
    // was in CI. Then it waits in line for a person, as any such PR does.
    const decided = await this.mergeDecision(inCi);
    this.noteDecision(inCi, decided);
    if (decided.by === "person") {
      this.update(inCi.changeId, ["ci"], (c) => ({ ...c, state: "ready", lastError: peopleNote(repo) }));
      return;
    }
    const merging = this.update(inCi.changeId, ["ci"], (c) => ({ ...c, state: "merging" }));
    if (!merging) return;
    // Final pre-merge guard: re-check all review council lanes on the head before posting fleetd/train or merging.
    if (!this.reviewReady(merging)) {
      if (merging.patchId !== undefined) this.pullBackToReview(merging.changeId, merging.patchId);
      return;
    }
    const said = () => (gone?.length ? goneText(gone) : undefined);
    const passed = () => (gone ? `reviewed; ${said() ?? "no CI runs on it"}` : "CI green");
    const post = () => hostApi(this, repo).postTrainStatus(repo, headSha, `${inCi.changeId}: rebased onto ${base}, ${passed()}`);
    await post();
    const method = (await this.rules(repo, base)).method;
    // The squash message GitHub would write by the repo's settings, with the Change's trailer added. A merge commit
    // carries the PR's title and the trailer; a rebase lands the PR's own commits as they are.
    let title = "";
    const fixes = this.fixesOf([merging]);
    let body = batch.withTrailers(rebased.title.trim(), [merging], fixes);
    if (method === "squash") {
      const [squashTitle, body0] = await hostApi(this, repo).squashMessage(repo, rebased);
      title = squashTitle;
      body = batch.withTrailers(body0, [merging], fixes);
    }
    // A keyword naming another open PR ("fix #821") would make GitHub close it once this merges.
    const description = rebased.body ?? "";
    let unlinkedText: string;
    [title, body, unlinkedText] = (await this.unlinkOpen(repo, [title, body, description], [inCi.prNumber])) as [string, string, string];
    if (unlinkedText !== description) {
      try {
        await hostApi(this, repo).editPull(repo, inCi.prNumber, [["body", unlinkedText]]);
      } catch (error) {
        console.warn(`train: ${inCi.changeId}'s description keeps its closing keywords: ${ghMessage(error)}`);
      }
    }
    const mergingSince = this.nowMs();
    let retryWait = MERGE_RETRY_FIRST_MS;
    let status: number;
    let message: string;
    for (;;) {
      await turn.take();
      const checked = gone ? NOT_CHECKED : await this.baseSinceCi(merging, base);
      if (checked === MOVED) return;
      // Where the host leaves the base's rules to the train, and where a merge that went wrong stopped the line.
      const held = provesApproval(repo) || readsMergeBack(repo) ? await person.ruled(this, merging, base, true) : undefined;
      if (held !== undefined) {
        this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: errorText(held) }));
        return;
      }
      // Where every merge names its base, one that landed without a check on it names where it stands now.
      const at = checked === NOT_CHECKED && namesBase(repo) ? await hostApi(this, repo).branchSha(repo, base) : checked;
      // Read again right before the merge: a `hold` label, a close or a push since its CI started keeps it out.
      if (await this.leftBeforeMerge(merging, base)) return;
      if (checked === NOT_CHECKED && baseTooOld(this, merging)) {
        const host = hostApi(this, repo);
        const tip = at === NOT_CHECKED ? await host.branchSha(repo, base) : at;
        if (!(await host.contains(repo, tip, headSha))) {
          this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: errorText(`${BASE_MOVED}${base}`) }));
          return;
        }
      }
      // Re-check immediately before github.merge (after all awaits) so a late blocking verdict during baseSinceCi stops the merge.
      const latest = this.records.get(merging.changeId);
      if (!latest || latest.state !== "merging" || !this.reviewReady(latest)) {
        if (latest && latest.state === "merging" && latest.patchId !== undefined) this.pullBackToReview(latest.changeId, latest.patchId);
        return;
      }
      const checkedBase = at === NOT_CHECKED ? undefined : { ref: base, sha: at };
      if (checkedBase && readsMergeBack(repo)) landing.asking(this, merging, checkedBase);
      const out = await hostApi(this, repo).merge(repo, inCi.prNumber, headSha, [title, body], method, checkedBase);
      if (out.kind === "refused" && !out.unclear) landing.answered(this, merging);
      if (out.kind === "merged") {
        // A person's merge to the base after the check above lands it on that merge all the same: a tree no CI ran on.
        const untested = checked !== NOT_CHECKED && (await landedUntested(this, repo, out.sha, checked, headSha));
        watchMerge(this, repo, base, out.sha, merging.prUrl, untested);
        await this.finishMerged(merging, out.sha);
        landing.answered(this, merging);
        if (gone) this.tellPerson(merging.projectRef, noCiMerged(merging.prUrl, repo, said()));
        return;
      }
      status = out.status;
      message = out.message;
      if (status === UNEXPECTED_LANDING && readsMergeBack(repo)) return landing.stray(this, merging, message);
      if (readsMergeBack(repo) && !parentFirst(message)) {
        // Refused as something moved: a new head or a closed PR goes its own way, and a new base is read anew.
        if (await this.leftBeforeMerge(merging, base)) return;
        if (at !== (await hostApi(this, repo).branchSha(repo, base)) && this.nowMs() - mergingSince < this.options.ciTimeoutMs) continue;
      }
      const waitsThere = awaitsHostChecks(repo, message);
      if (awaitsChecks(message, true) || waitsThere) {
        // Green runs on the commit (such as a manual dispatch) may not satisfy the PR's required check.
        const now = this.nowMs();
        this.records.startWait(merging, WAIT_EXPECTED, headSha, now, WAITING);
        const first = this.records.wait(merging.changeId, WAIT_EXPECTED)!;
        if (now - first.sinceMs >= this.options.checksStartWaitMs) {
          // A green manual job can hide a queued PR run that hasn't reported a job yet.
          const runs = await hostApi(this, repo).shaRuns(repo, headSha).catch(() => undefined);
          if (runs && !runs.some(r => r.event === "pull_request" && r.status !== "completed")) {
            return this.missingChecks(merging, `${hostOf(repo).name} still refuses the merge for a missing required check (${oneLine(message)})`);
          }
        }
      } else this.records.endWait(merging.changeId, WAIT_EXPECTED);
      if (!(awaitsChecks(message) || waitsThere) || (await this.checksStalled(repo, headSha, base, mergingSince))) break;
      // GitHub still waits on a required check for this head: wait for it too and merge again.
      console.info(`train: merge of ${inCi.changeId} refused until checks report: ${message}`);
      const why = `${mergeRefused(repo, status, message)}; the train waits for those checks`;
      turn.leave();
      const backInCi = this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ci", lastError: errorText(why) }));
      if (!backInCi) return;
      // Its `hold` label still counts between two tries, however far apart they are.
      for (let left = retryWait; left > 0; ) {
        const wait = Math.min(left, hostApi(this, repo).spread(this.options.pollIntervalMs, repo));
        await this.options.sleep(wait);
        left -= wait;
        if ((await this.heldNow([backInCi])).length > 0) return this.stepAside(backInCi);
      }
      retryWait = Math.min(retryWait * 2, MERGE_RETRY_MAX_MS);
      // GitHub may require a check the cached config doesn't name yet: read the base's rules again.
      this.ciConfigs.delete(`${repo}\u0000${base}`);
      const o = await this.waitCi(backInCi, repo, headSha, base, undefined, noted);
      if (o.kind === "missing") return;
      if (o.kind === "red") return this.ciFailed(backInCi, o.runs, undefined, o.own);
      if (o.kind === "timeout") return this.ciFailed(backInCi, [], o.stall);
      if (o.kind === "moved") return this.leftCi(backInCi, o);
      if (o.kind === "held") return this.stepAside(backInCi);
      if (!this.update(inCi.changeId, ["ci"], (c) => ({ ...c, state: "merging" }))) return;
      // This look is the one it merges by now, whatever the one before the refusal found.
      const before = passed();
      gone = o.kind === "none" ? o.gone : undefined;
      if (passed() !== before) await post();
    }
    // The rules may have changed since they were read: the next try reads them again.
    this.ciConfigs.delete(`${repo}\u0000${base}`);
    const why = mergeRefused(repo, status, oneLine(message));
    // No approval yet: it waits for one in line, however long. That is no failed try.
    if (await person.refusedUnapproved(this, merging, base)) {
      this.mergeRefusals.delete(inCi.changeId);
      console.info(`train: merge of ${inCi.changeId} refused until a person approves it: ${oneLine(message)}`);
      return;
    }
    const parent = parentFirst(message);
    if (parent || ruleRefusal(message)) {
      // A rule no retry satisfies: said once, with GitHub's words, and left with its author.
      this.mergeRefusals.delete(inCi.changeId);
      // The note keeps its end however long GitHub's words are: an enqueue reads it (`enqueueFrom`).
      const rule = `${[...why].slice(0, 1800).join("")}${parent ? PARENT_HELD : RULE_HELD}`;
      this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ci_failed", lastError: errorText(rule) }));
      await this.wakeLead(inCi.projectRef, prNote(inCi.changeId, inCi.prUrl, `not merged: ${rule}. The train won't try again by itself; once ${parent ? "its parent has merged" : "the rule or the PR has changed"}, call \`change_enqueue\` for it again`), inCi.workstreamId);
      return;
    }
    if (repoVerifying(this, repo, inCi.projectRef) && behind(message)) {
      // Its base requires it up to date, and another PR merged during its CI: rebased and tested again, no failed try.
      console.info(`train: merge of ${inCi.changeId} refused, its branch behind ${base}; rebasing it again`);
      this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: errorText(`${BEHIND}${base}`) }));
      return;
    }
    const refusals = (this.mergeRefusals.get(inCi.changeId) ?? 0) + 1;
    this.mergeRefusals.set(inCi.changeId, refusals);
    if (refusals < this.options.mergeAttempts) {
      // Usually the base moved between CI and the merge: rebase again. It never left its place in line.
      this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: errorText(why) }));
      return;
    }
    this.mergeRefusals.delete(inCi.changeId);
    this.update(inCi.changeId, ["merging"], (c) => ({ ...c, state: "ci_failed", lastError: errorText(`${why}; gave up after ${refusals} tries`) }));
    await this.wakeLead(inCi.projectRef, prGaveUp(inCi.changeId, inCi.prUrl, why, refusals), inCi.workstreamId);
  }

  /**
   * Whether the PR of `change`, in `merging`, left it since its CI started: held by its `hold` label (back in line,
   * held), turned back into a draft (back in line as a draft, `DRAFT`, until it is marked ready), closed or merged on
   * GitHub, or pushed to (leftCi). Thrown when GitHub doesn't answer: no merge unread.
   */
  private async leftBeforeMerge(change: Change, base: string): Promise<boolean> {
    const pull = await hostApi(this, change.repo).pull(change.repo, change.prNumber);
    if (pull.merged || pull.state !== "open") await this.leftCi(change, { closed: true });
    else if (pull.head.sha.toLowerCase() !== change.headSha) await this.leftCi(change, {});
    else if (pull.draft) {
      // Teams keep a PR a draft until a stronger review has seen it (money, sign-in): Orvo's #287 merged as a draft.
      console.info(`train: ${change.changeId} was turned back into a draft during its CI; it waits until it is marked ready`);
      this.update(change.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: DRAFT }));
    } else if (isHeld(pull)) {
      this.stepAside(change);
    } else {
      const main = await next.defaultBase(this, change.repo, pull);
      if (pull.base.ref === main && base === main) return false;
      const why = pull.base.ref !== main ? waitingForBase(pull.base.ref, main) : `${BASE_MOVED}${base}`;
      this.update(change.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: errorText(why) }));
    }
    return true;
  }

  /**
   * In "Test, then merge": where `base` is, read right before the merge of `change`, in `merging`; MOVED when it moved
   * past the head since its CI ran there: then it goes back in line, its place kept, to be rebased and tested again
   * (take). GitHub refuses such a merge only where the base requires branches up to date; elsewhere it would squash the
   * head onto the new base, a tree no CI ran on. "Merge, then verify" lands it as it is (NOT_CHECKED), and its base's
   * own CI finds what the two break together. Thrown when GitHub doesn't answer: no merge unread.
   */
  private async baseSinceCi(change: Change, base: string): Promise<string> {
    if (repoVerifying(this, change.repo, change.projectRef)) return NOT_CHECKED;
    const baseSha = await hostApi(this, change.repo).branchSha(change.repo, base);
    if (await hostApi(this, change.repo).contains(change.repo, baseSha, change.headSha)) return baseSha;
    console.info(`train: ${base} of ${change.repo} moved to ${short(baseSha)} after ${change.changeId}'s CI passed; rebasing it again`);
    this.update(change.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: errorText(`${BASE_MOVED}${base}`) }));
    return MOVED;
  }

  /** Changes waiting on something outside the train: a patch id to read, reviews, or the author's next push. */
  async refresh(repo: string): Promise<void> {
    const changes = this.records.inTrain(repo, ["queued", "reviewing", "ready", "needs_rebase", "ci_failed"]);
    const ids = new Set(changes.map((c) => c.changeId));
    this.records.keepWaits(repo, [WAIT_BLOCKED, WAIT_PERSON, WAIT_BACK, WAIT_OWN_RED, STRANDED, WRITER_UNSTARTED, WAIT_HOLD, WAIT_FIXING], [...ids]);
    for (const id of [...this.lateReruns.keys()]) if (!ids.has(id)) this.lateReruns.delete(id);
    const taken = this.records.inTrain(repo, ["rebasing", "ci", "merging"]).map((c) => c.changeId);
    person.forget(this, repo, ids, new Set(taken));
    const live = [...taken, ...ids];
    this.records.keepWaits(repo, [WAIT_CI, WAIT_SCREENS, WAIT_UNSTARTED, WAIT_EXPECTED, WAIT_REBASE, WAIT_RULES, WAIT_LANDING, WAIT_MERGE, WAIT_BASE_IN], live);
    forgetRegens(this, repo, live);
    for (const change of changes) {
      // Landed, but not as checked: never read as merged. Its lead has to look first.
      if (landing.strayed(this, change)) {
        await landing.strayTold(this, change);
        continue;
      }
      let pull: Pull;
      const readAt = this.nowMs();
      if (landing.unsettled(this, change)) this.invalidatePull(repo, change.prNumber);
      try {
        pull = await this.readPull(repo, change.prNumber);
      } catch (error) {
        this.warnHourly([`train: refresh of ${change.changeId} failed`], ghMessage(error), `train: refresh of ${change.changeId} failed: ${ghMessage(error)}`);
        continue;
      }
      this.guardBase(repo, pull.base.ref);
      if (!pull.merged) landing.stillOpen(this, change, readAt);
      const moved = pull.head.sha.toLowerCase() !== change.headSha;
      if (moved || pull.merged || pull.state !== "open") this.records.endWait(change.changeId, STRANDED);
      const inLine = !moved && !pull.draft && ["queued", "reviewing", "ready"].includes(change.state);
      let blocked = change.state === "needs_rebase" || change.state === "ci_failed";
      if (pull.merged) {
        this.invalidatePull(repo, change.prNumber);
        await this.mergedOnGitHub(change, pull);
      } else if (pull.state !== "open") {
        this.invalidatePull(repo, change.prNumber);
        await this.closed(change).catch((error: unknown) => {
          this.warnHourly([`train: the close of ${change.changeId}'s PR not read`], ghMessage(error), `train: the close of ${change.changeId}'s PR not read: ${ghMessage(error)}`);
        });
      }
      // On a branch that landed: pointed at its base and rebased onto it first, never bounced for the old branch's conflict.
      else if (await restack(this, change, pull, "refresh")) {
        this.invalidatePull(repo, change.prNumber);
        this.records.endWait(change.changeId, STRANDED);
        continue;
      }
      else if (change.state === "queued" && pull.draft) this.holdDraft(change, pull);
      else if (inLine && conflicts(pull) && pull.base.ref === this.sync.base(repo)) {
        await conflicted(this, change, pull, `conflicts with ${pull.base.ref}, so GitHub runs no CI on it`);
      }
      else if (change.state === "ready") {
        // The train takes it from here, and reads a moved head then.
        if (inLine) await this.unstartedChecks(change, pull.base.ref);
      } else if (change.state === "queued" || moved) {
        try {
          await this.admit(change, pull);
        } catch (error) {
          if (!(error instanceof GhError)) throw error;
          const why = errorText(githubWhy(error, change.repo));
          this.update(change.changeId, [change.state], (c) => ({ ...c, lastError: why }));
        }
      } else if (change.state === "reviewing") {
        const v = await this.gate.again(change);
        blocked = v.kind === "blocked";
        if (v.kind === "ready") this.setReady(change, v.reviews);
        else if (heldFor(change) !== "review") {
          await this.stillBlocked(change, v.kind === "blocked");
          if (v.kind === "blocked") await back.stillBack(this, change);
          if (inLine) await this.unstartedChecks(change, pull.base.ref);
        }
      } else if (timedOut(change) || failedChecks(change)) {
        await this.recheckCi(change, pull);
        const still = this.records.get(change.changeId);
        blocked = still?.state === "ci_failed";
        if (still && timedOut(still)) await back.stillBack(this, still);
      }
      else if (inLine) await this.unstartedChecks(change, pull.base.ref);
      else if (change.state === "needs_rebase" || change.state === "ci_failed") await back.stillBack(this, change);
      if (!moved && !pull.merged && pull.state === "open" && back.isBack(change)) {
        const current = this.records.get(change.changeId);
        if (current?.headSha === change.headSha) await observeStranded(this, current, pull, blocked);
      }
      await observeUnstarted(this, change.changeId, pull, blocked && !moved && !pull.merged && pull.state === "open");
    }
  }

  /** A Change its review's findings have held at one head for `BLOCKED_WAKE`: the lead hears once per head. */
  private async stillBlocked(change: Change, isBlocked: boolean): Promise<void> {
    const head = change.headSha;
    const now = this.nowMs();
    if (!isBlocked) {
      this.records.endWait(change.changeId, WAIT_BLOCKED);
      return;
    }
    this.records.startWait(change, WAIT_BLOCKED, head, now, WAITING);
    const wait = this.records.wait(change.changeId, WAIT_BLOCKED);
    if (!wait || wait.state !== WAITING || now - wait.sinceMs < BLOCKED_WAKE_MS) return;
    this.records.setWait(change.changeId, WAIT_BLOCKED, head, "told");
    const text =
      `its review's blocking findings have held it at ${short(head)} for ${BLOCKED_WAKE_MS / 60_000} min with no new push. If you dispute them, ` +
      "call `change_enqueue` for an independent recheck of all open findings. Otherwise check on its writer.";
    await this.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text), change.workstreamId);
  }

  /** The same 15-minute wait in line and in CI. A queued workflow may not have a check run yet. */
  private async unstartedChecks(change: Change, base: string, ciStart?: number): Promise<boolean> {
    const { repo, headSha, changeId } = change;
    if (base !== this.sync.base(repo)) return false;
    const now = this.nowMs();
    this.records.startWait(change, WAIT_UNSTARTED, headSha, ciStart ?? now, WAITING);
    const wait = this.records.wait(changeId, WAIT_UNSTARTED);
    if (!wait || wait.state !== WAITING || now - wait.sinceMs < this.options.checksStartWaitMs) return false;
    if (!(await this.ciConfigOk(repo, base))?.requiredComplete) return false;
    // The CI loop just checked this before calling us.
    if (ciStart === undefined && (await this.withoutCi(change, base))) return false;
    let live = this.records.get(changeId);
    if (live?.headSha !== headSha) return false;
    if (!batch.reviewed(live) && live.state === "ci") {
      const verdict = await this.gate.again(live);
      if (verdict.kind !== "ready") return false;
      live = this.addReviews(live, verdict.reviews);
    }
    if (!live || live.headSha !== headSha || !batch.reviewed(live)) return false;
    try {
      const [runs, statuses, workflows] = await Promise.all([
        hostApi(this, repo).checkRuns(repo, headSha, base), hostApi(this, repo).statuses(repo, headSha), hostApi(this, repo).shaRuns(repo, headSha),
      ]);
      if (runs.length || statuses.some(s => s.context !== TRAIN_CONTEXT) || workflows.length) {
        this.records.setWait(changeId, WAIT_UNSTARTED, headSha, "read");
        return false;
      }
    } catch (error) {
      this.warnHourly([`train: checks of ${changeId} not read`], ghMessage(error), `train: checks of ${changeId} not read: ${ghMessage(error)}`);
      return false;
    }
    await this.missingChecks(live, `no check, commit status or workflow run appeared. ${await this.lastCheck(live)}`);
    return true;
  }

  /** Watch for late checks after a timeout. After a merge refusal the head already looks green, so wait for a push. */
  private async missingChecks(change: Change, reason: string): Promise<void> {
    const { changeId, headSha } = change;
    const min = Math.floor(this.options.checksStartWaitMs / 60_000);
    const why = `After ${min} min on ${short(headSha)}, ${reason}.`;
    if (this.records.get(changeId)?.headSha !== headSha) return;
    const parked = this.update(changeId, ["ready", "ci", "merging"], c => ({
      ...c, state: "ci_failed", lastError: errorText(c.state === "merging" ? why : `${CI_TIMED_OUT}. ${why}`),
    }));
    if (!parked) return;
    const kind = `checks_told:${headSha}`;
    if (this.records.forPr(change.repo, change.prNumber, -1).some(c => this.records.wait(c.changeId, kind))) return;
    this.records.startWait(parked, kind, headSha, this.nowMs(), "told");
    this.emit(change.projectRef, "change.ci_failed", `${changeId} ${why}`, { changeId, workstreamId: change.workstreamId, checks: [] });
    const text = `${why} Make sure the PR base is main. Rebase onto origin/main only if it conflicts. ` +
      "Run \`git commit --amend --no-edit\`, then \`git push --force-with-lease\` so GitHub starts the normal PR checks.";
    const writer = this.withWriter(parked);
    if (writer.taskId) {
      try {
        await this.host.messageTask(writer.projectRef, TRAIN_BY, writer.taskId, `Your PR ${writer.prUrl}: ${text}`);
        return;
      } catch (error) {
        this.warnHourly([`train: author ${writer.taskId} not messaged`], ghMessage(error), `train: author ${writer.taskId} not messaged: ${ghMessage(error)}`);
      }
    }
    await this.wakeLead(change.projectRef, prNote(changeId, change.prUrl, text), change.workstreamId);
  }

  /**
   * A queued Change whose PR is a draft waits there, saying so, until the PR is marked ready: at its PR's head, so a
   * draft pushed to shows the head it is at, and is reviewed there once it is ready.
   */
  private holdDraft(change: Change, pull: Pull): void {
    const headSha = pull.head.sha.toLowerCase();
    if (isDraft(change) && change.headSha === headSha) return;
    this.update(change.changeId, ["queued"], (c) => ({ ...c, headSha, lastError: DRAFT }));
  }

  /**
   * A queued PR read before the next sweep. A close by a person takes it off now. Leave a closing keyword to the
   * sweep (which may reopen it): reading the queue or closing an order must never write to GitHub. On a failed
   * read it still counts against its order.
   */
  private async readQueued(change: Change): Promise<Pull | undefined> {
    if (this.host.moved?.() !== undefined) return;
    try {
      const pull = await hostApi(this, change.repo).pull(change.repo, change.prNumber);
      if (pull.merged) return;
      if (pull.state === "open") return pull;
      if (pull.state === "closed" && (await hostApi(this, change.repo).closedBy(change.repo, change.prNumber)) === undefined) {
        await this.abandon(change, CLOSED);
      }
    } catch (error) {
      this.warnHourly([`train: reread of ${change.changeId} failed`], ghMessage(error), `train: reread of ${change.changeId} failed: ${ghMessage(error)}`);
    }
  }

  /** Only reconcile closures: an order close must not admit or start reviews on the PRs it reads. */
  async reconcileQueued(changes: Change[]): Promise<void> {
    for (const change of changes) if (change.state === "queued") await this.readQueued(change);
  }

  /** Enqueued again: still a draft, it waits at its new head; marked ready, it goes on to review. */
  private async rereadQueued(change: Change): Promise<void> {
    const pull = await this.readQueued(change);
    const now = this.records.get(change.changeId);
    if (!pull || now?.state !== "queued") return;
    if (pull.draft) return this.holdDraft(now, pull);
    try {
      await this.admit(now, pull);
    } catch (error) {
      if (!(error instanceof GhError)) throw error;
      const why = errorText(githubWhy(error, change.repo));
      this.update(now.changeId, ["queued"], (c) => ({ ...c, lastError: why }));
    }
  }

  /** A late result or rerun on a parked head. Refresh already read the PR. An explicit enqueue reads it now. */
  private async recheckCi(change: Change, pull?: Pull): Promise<string> {
    const { repo, headSha, changeId } = change;
    const timeout = timedOut(change);
    const refresh = pull !== undefined;
    let all: CheckRun[];
    let runs: CheckRun[];
    let base: string;
    let fast: Fast | undefined;
    let judged: Checks;
    try {
      pull ??= await hostApi(this, repo).pull(repo, change.prNumber);
      if (pull.merged || pull.state !== "open") return "The PR is no longer open.";
      if (pull.head.sha.toLowerCase() !== headSha) return "The head moved. The train will check the new head.";
      if (pull.draft || isHeld(pull)) return pull.draft ? "The PR is a draft." : "The PR is on hold.";
      base = pull.base.ref;
      // GitHub revalidates this GET with its ETag. While the job is still red, don't fetch statuses or report it again.
      all = await hostApi(this, repo).allCheckRuns(repo, headSha, base);
      runs = latest(all);
      if (all.some(r => r.head_sha && r.head_sha.toLowerCase() !== headSha)) return "Waiting for checks on the current head.";
      fast = await this.fast(repo, base);
      judged = checks(gated(runs, fast));
      if (timeout || judged.kind === "green" || judged.kind === "none" || (judged.kind === "red" && allCancelled(judged.runs))) {
        const statuses = await this.statusRuns(repo, headSha, base, runs.length > 0);
        if (statuses.length) {
          all = [...all, ...statuses];
          runs = [...runs, ...statuses];
          judged = checks(gated(runs, fast));
        }
      }
    } catch (error) {
      this.warnHourly([`train: CI of ${changeId} not read`], ghMessage(error), `train: CI of ${changeId} not read: ${ghMessage(error)}`);
      return "Could not read the PR or its checks. The train will try again.";
    }
    const wait = this.records.wait(changeId, WAIT_CI);
    const failed = timeout ? [] : failedJobs(wait?.head === headSha ? wait.state : undefined, change.lastError === CI_CANCELLED ? "" : change.lastError ?? "", runs);
    const noCi = runs.length === 0 && (await this.withoutCi(change, base, true));
    if (judged.kind === "none" && runs.length > 0) judged = { kind: "green" };
    if (judged.kind === "green") {
      // A failed job outside the fast set counts while red. Its running retry mustn't look like a pass.
      if (!timeout && runs.some(r => r.status !== "completed")) return "CI is still running.";
      const required = (await this.ciConfigOk(repo, base))?.requiredChecks;
      const waits = mustReport(fast, required, await this.knownSettings(repo, base)) ?? [];
      // Required commit statuses can be absent from runs. requiredReported reads those separately.
      for (const job of failed) {
        const retry = checks(latest(all.filter(r => sameJob(job, r))));
        if (retry.kind === "none" && !job.id && waits.includes(job.name)) continue;
        if (retry.kind !== "green") return `Waiting for ${job.name} to pass.`;
      }
      judged = (await this.requiredReported(repo, headSha, runs, waits))[0];
      if (judged.kind === "green" && (await this.ruledRuns(repo, base, headSha, runs)).missing.length) judged = { kind: "pending" };
    }
    // A concurrent refresh, push or review may have taken it out of this wait during the reads.
    const current = this.records.get(changeId);
    if (current?.state !== "ci_failed" || current.headSha !== headSha || current.lastError !== change.lastError) return "The Change moved during the recheck.";
    if (noCi || judged.kind === "green") {
      this.records.endWait(changeId, WAIT_CI);
      this.setReady(change, []);
      if (timeout) await this.wakeLead(change.projectRef, prNote(changeId, change.prUrl, noCi ? NO_CI_REQUEUED : CI_FINISHED_LATE), change.workstreamId);
      return noCi ? "No CI runs on this PR. Back in the queue." : "CI passed. Back in the queue.";
    }
    if (judged.kind === "red") {
      if (allCancelled(judged.runs)) {
        if (change.lastError !== CI_CANCELLED) await this.lateCancelled(change, judged.runs, runs);
        return "CI was cancelled. The train is watching for a rerun.";
      }
      if (timeout) await this.ciFailed(change, judged.runs);
      else if (refresh) {
        const red = judged.runs.filter(r => r.conclusion !== "cancelled" && failed.some(job => sameJob(job, r)));
        if (red.length) {
          const names = red.map(r => `${r.name} (${r.conclusion ?? r.status})`);
          await back.stillBack(this, { ...current, lastError: `${CI_FAILED}${short(headSha)}: ${names.join(", ")}` });
        }
      }
      return `CI still fails on ${judged.runs.map(r => r.name).join(", ")}.`;
    }
    return runs.some(r => r.status !== "completed") ? "CI is still running." : "The train is waiting for checks to report.";
  }

  /** Re-run cancelled jobs. Only a timeout can still need its first send-back to the writer. */
  private async lateCancelled(change: Change, cancelled: CheckRun[], runs: CheckRun[]): Promise<void> {
    const reruns = this.lateReruns.get(change.changeId) ?? new Map();
    const rerun = await this.rerunCancelled(change.repo, cancelled, runs, reruns);
    this.lateReruns.set(change.changeId, reruns);
    if (rerun !== undefined || !timedOut(change)) return;
    if (this.update(change.changeId, ["ci_failed"], (c) => ({ ...c, lastError: errorText(CI_CANCELLED) }))) {
      this.records.startWait(change, WAIT_CI, change.headSha, this.nowMs(), failureEvidence(cancelled));
      await this.tellAuthor(change, `the merge train did not merge it: ${CI_CANCELLED}; ${PUSH_AGAIN}`);
    }
  }

  /** Enqueues each PR GitHub was unavailable for again. */
  private async unreadPass(repo: string): Promise<void> {
    const mine = [...this.unread].filter(([url]) => this.parsePr(url)?.repo.toLowerCase() === repo.toLowerCase());
    for (const [prUrl, [projectRef, input, result]] of mine) {
      this.enqueuing.add(prUrl);
      this.unread.delete(prUrl);
      try {
        const change = await this.enqueueFrom(projectRef, input, result);
        console.info(`train: ${change.changeId} (${prUrl}) read once GitHub answered`);
      } catch (error) {
        const e = error as TrainError;
        if (e.code === "unavailable" || e.code === MERGED) continue;
        await this.wakeLead(projectRef, prRefused(prUrl, input.taskId ?? "the lead", e.message, e.fix), input.workstreamId ?? (input.taskId ? this.host.task(input.taskId)?.workstreamId : undefined));
      } finally {
        this.enqueuing.delete(prUrl);
      }
    }
  }

  /**
   * A writer's ready PR is a slice: an open, non-draft PR from one of its branches (`writersBranch`) in the repo goes on
   * the train at once, as its task's, once per head. The writers are those of the train's project and of every other
   * project that has the repo.
   */
  private async readyPass(repo: string, projectRef: ProjectRef): Promise<void> {
    const now = this.nowMs();
    const last = this.lastReadyCheck.get(repo);
    if (last !== undefined && now - last < this.options.readyEveryMs) return;
    const projects = [projectRef, ...this.host.repoProjects(repo).filter((p) => !sameRef(p, projectRef))];
    const writers = projects.flatMap((p) => this.host.writers(p).map(([taskId, branch]) => [p, taskId, branch] as const));
    // A PR labelled `fleetd-train` goes too (label.ts), writers or not, where the hub can open its order.
    const byLabel = this.host.openBriefedOrder !== undefined;
    if (writers.length === 0 && !byLabel) return;
    this.lastReadyCheck.set(repo, now);
    let pulls;
    try {
      pulls = await hostApi(this, repo).openPulls(repo);
    } catch (error) {
      return this.warnHourly([`train: open PRs of ${repo} not read`], ghMessage(error), `train: open PRs of ${repo} not read: ${ghMessage(error)}`);
    }
    for (const pull of pulls.filter((p) => !p.draft)) {
      const writer = writers.find(([, taskId, branch]) => writersBranch(taskId, branch, pull.head.ref));
      if (!writer) {
        if (byLabel && trainLabelled(pull.labels)) await this.labelReady(repo, projectRef, pull);
        continue;
      }
      // A fork's PR is a person's, whatever its branch is called.
      if (pull.head.repo?.full_name.toLowerCase() !== repo) continue;
      if (this.records.openFor(repo, pull.number)) continue;
      // Landed in a batch, its PR not closed yet: reconcile closes it.
      if (this.records.landedAt(repo, pull.number, pull.head.sha)) continue;
      const key = `${repo}\u0000${pull.number}\u0000${pull.head.sha.toLowerCase()}`;
      if (this.readyHeads.has(key)) continue;
      this.readyHeads.add(key);
      const prUrl = buildPrUrl(repo, pull.number);
      try {
        const change = await sliceReady(this, writer[0], writer[1], prUrl);
        console.info(`train: a writer's ready PR is a slice: ${change.changeId} ${prUrl}`);
      } catch (error) {
        const e = error as TrainError;
        // GitHub didn't answer: nothing is wrong with the PR, and a later pass slices it.
        if (e.code === "unavailable") {
          this.readyHeads.delete(key);
          continue;
        }
        await this.wakeLead(writer[0], prRefused(prUrl, writer[1], e.message, e.fix), this.host.task(writer[1])?.workstreamId);
      }
    }
  }

  /**
   * A ready PR no task opened, labelled `fleetd-train` (label.ts): its own order, its brief made from the PR, opened in
   * the train's bot once per PR, then the PR on the train under it, once per head. A fork's PR never goes.
   */
  private async labelReady(repo: string, projectRef: ProjectRef, pull: OpenPull): Promise<void> {
    if (pull.head.repo?.full_name.toLowerCase() !== repo) return;
    if (this.records.openFor(repo, pull.number)) return;
    if (this.records.landedAt(repo, pull.number, pull.head.sha)) return;
    const key = `${repo}\u0000${pull.number}\u0000${pull.head.sha.toLowerCase()}`;
    if (this.readyHeads.has(key)) return;
    this.readyHeads.add(key);
    const prUrl = buildPrUrl(repo, pull.number);
    let workstreamId: string | undefined;
    try {
      const text = `${pull.title.trim() || prUrl}\n\nA ready pull request labelled ${TRAIN_LABEL}: ${prUrl}`;
      const opened = await this.host.openBriefedOrder!(projectRef, text, `train-label:${repo}#${pull.number}`, labelBrief(pull, prUrl));
      // Its order was stopped by a person: final. The label comes off with one comment saying why, so neither a later
      // pass nor a restarted hub reads it again, and the lead hears of it this once.
      if (opened.stopped) {
        await hostApi(this, repo).commentOnce(repo, pull.number, stoppedComment(opened.workstreamId));
        await hostApi(this, repo).removeLabel(repo, pull.number, TRAIN_LABEL);
        await this.wakeLead(projectRef, prRefused(prUrl, `its ${TRAIN_LABEL} label`, `Its order ${opened.workstreamId} was stopped, so it stays off the train; its label was taken off.`, "nothing: a new PR with the label goes on the train in an order of its own"));
        return;
      }
      workstreamId = opened.workstreamId;
      const change = await this.enqueue(projectRef, { prUrl, workstreamId });
      console.info(`train: a PR labelled ${TRAIN_LABEL} goes on the train under ${workstreamId}: ${change.changeId} ${prUrl}`);
    } catch (error) {
      const e = error as TrainError;
      // GitHub away for a moment, in the train's enqueue (a TrainError's code) or in its own calls here, the comment
      // and the label's removal (a GhError's kind): nothing is wrong with the PR, and the next pass takes it again.
      if (e.code === "unavailable" || (error instanceof GhError && error.kind === "unavailable")) {
        this.readyHeads.delete(key);
        return;
      }
      // An order opened for a PR the train then refused is left open by nothing: it closes now, saying why.
      if (workstreamId !== undefined && !this.records.openFor(repo, pull.number)) {
        await this.host.closeOrder?.(projectRef, workstreamId, `${prUrl} didn't go on the train: ${e.message}`).catch(() => {});
      }
      await this.wakeLead(projectRef, prRefused(prUrl, "its fleetd-train label", e.message, e.fix));
    }
  }

  /** A labelled PR's order (label.ts) closes once its Change ends: merged, or its PR closed. Never throws. */
  private closeLabelled(change: Change): void {
    if (!this.host.closeOrder) return;
    const w = this.host.workstream(change.workstreamId);
    if (!w?.fromLabel || !w.open) return;
    // Its PR closed: reopened at the same head, it goes on the train again, under a new order. Any other end (its order
    // stopped, the train's refusal) keeps it off at that head.
    if (change.state === "abandoned" && change.lastError?.startsWith(CLOSED)) {
      this.readyHeads.delete(`${change.repo}\u0000${change.prNumber}\u0000${change.headSha.toLowerCase()}`);
    }
    const why = change.state === "merged" ? `${change.prUrl} merged` : `${change.prUrl} left the train (${change.state}${change.lastError ? `: ${change.lastError}` : ""})`;
    this.host.closeOrder(change.projectRef, change.workstreamId, why).catch((error: unknown) => {
      console.warn(`train: ${change.workstreamId}, ${change.prUrl}'s order, not closed: ${(error as Error).message}`);
    });
  }

  /** After a restart: a Change being merged is finished if GitHub merged it, else put back. CI in flight goes on. */
  private async recover(repo: string): Promise<void> {
    // Where a landing not as checked stops the line, a merge in flight is settled before any CI goes on to one.
    if (readsMergeBack(repo)) await this.recoverMerging(repo);
    const inCi = this.records.inTrain(repo, ["ci"]);
    let resumed = false;
    const train = this.records.train(repo);
    if (train && verifying(this, this.trainProject(repo, train.projectRef)) && inCi.length > 0) {
      // Side by side, each in its own place: its CI watched again, or back in line.
      for (const change of inCi) {
        lanes.start(this, repo, change, async () => {
          if (!(await this.resumeCi(change))) this.putBack(change, "the workspace restarted while the train worked on it");
        });
      }
      resumed = true;
    } else if (inCi.length === 1) resumed = (await this.resumeCi(inCi[0]!)) || (await batch.resumeBatch(this, repo, inCi));
    else if (inCi.length > 1) resumed = await batch.resumeBatch(this, repo, inCi);
    for (const change of this.records.inTrain(repo, HEAD_STATES)) {
      if (resumed && inCi.some((c) => c.changeId === change.changeId)) continue;
      let pull: Pull | undefined;
      try {
        pull = await hostApi(this, repo).pull(repo, change.prNumber);
        this.guardBase(repo, pull.base.ref);
      } catch {
        pull = undefined;
      }
      if (pull && pull.merged && change.state === "merging") {
        // The train's own merge, its watch not begun: a landing on a base that moved after the check is untested.
        if (pull.merge_commit_sha) await watchFinished(this, repo, pull.base.ref, pull.merge_commit_sha, change.prUrl, change.headSha);
        await this.finishMerged(change, pull.merge_commit_sha ?? undefined);
      } else if (pull && change.state === "merging" && pull.state === "open") {
        const landed = await batch.landedInBatch(this, change);
        if (landed) await batch.finishBatchMember(this, change, landed);
        else this.putBack(change, "the workspace restarted while the train worked on it");
      } else this.putBack(change, "the workspace restarted while the train worked on it");
    }
    this.recovered.add(repo);
  }

  /** After a restart: each merge asked for and not known goes back in line, or is settled by what landed. */
  private async recoverMerging(repo: string): Promise<void> {
    for (const change of this.records.inTrain(repo, ["merging"])) {
      this.putBack(change, "the workspace restarted while the train worked on it");
      const back = this.records.get(change.changeId)!;
      try {
        const pull = await hostApi(this, repo).pull(repo, change.prNumber);
        this.guardBase(repo, pull.base.ref);
        if (pull.merged) await this.mergedOnGitHub(back, pull);
      } catch (error) {
        // Read again on each pass (`refresh`).
        console.warn(`train: ${change.changeId}'s merge not read after the restart: ${ghMessage(error)}`);
      }
    }
  }

  /** A Change alone in `ci` at a restart, its PR open at the head it took: its CI is watched again. */
  private async resumeCi(change: Change): Promise<boolean> {
    let pull: Pull;
    try {
      pull = await hostApi(this, change.repo).pull(change.repo, change.prNumber);
    } catch {
      return false;
    }
    if (pull.merged || pull.state !== "open" || pull.head.sha.toLowerCase() !== change.headSha) return false;
    // A batch member's head is in CI on the batch's PR, not its own.
    for (const name of batch.batchNames(this.options.pipelineDepth)) {
      const branch = await batch.scratchBranch(this, change, name);
      if (branch === undefined) continue;
      try {
        const open = await hostApi(this, change.repo).pullsFor(change.repo, branch, "open");
        if (open.some((b) => batchHeads(b.body ?? "").some(([n]) => n === change.prNumber))) return false;
      } catch {}
    }
    console.info(`train: the workspace restarted; watching ${change.changeId}'s CI again`);
    this.guardBase(change.repo, pull.base.ref);
    const label = await next.label(this, change.repo, change.prNumber, hasLabel(pull, NEXT_LABEL));
    try {
      await this.ciAndMerge(change, pull, pull.base.ref, label);
    } catch (error) {
      if (!(error instanceof GhError)) throw error;
      this.putBack(change, githubWhy(error, change.repo));
    }
    return true;
  }

  guardBase(repo: string, base: string): void {
    const key = repo.toLowerCase();
    let set = this.bases.get(key);
    if (!set) {
      set = new Set();
      this.bases.set(key, set);
    }
    set.add(base);
  }

  /** PRs merged without the train into the default branch or a base its Changes target: each reported once. */
  private async checkMergedOutside(repo: string, watchSinceMs: number, projectRef: ProjectRef): Promise<void> {
    const now = this.nowMs();
    const last = this.lastBypassCheck.get(repo);
    if (last !== undefined && now - last < this.options.bypassEveryMs) return;
    this.lastBypassCheck.set(repo, now);
    const failed = (e: unknown) => this.warnHourly([`train: merged PRs of ${repo}`], ghMessage(e), `train: merged PRs of ${repo} not read: ${ghMessage(e)}`);
    let merged;
    try {
      merged = await hostApi(this, repo).mergedPulls(repo, watchSinceMs);
    } catch (e) {
      return failed(e);
    }
    let def = this.sync.base(repo);
    if (def === undefined) {
      try {
        def = await hostApi(this, repo).defaultBranch(repo);
        this.sync.setBase(repo, def);
      } catch (e) {
        return failed(e);
      }
    }
    // Unknown while the owner's policy can't be read: the scan waits rather than report a batch of the train's.
    const scratch = await batch.scratchPrefix(this, repo);
    if (scratch === undefined) return;
    const guarded = this.bases.get(repo) ?? new Set();
    let newest = watchSinceMs;
    for (const pr of merged) {
      const at = parseMs(pr.mergedAt);
      if (at === undefined || at <= watchSinceMs) continue;
      newest = Math.max(newest, at);
      if ((pr.base !== def && !guarded.has(pr.base)) || pr.head.startsWith(scratch)) continue;
      const change = this.records.latestFor(repo, pr.number);
      // Merged by the train, its Change about to say so: one in its own place in the line merges beside this pass.
      if (change?.state === "merged" || change?.state === "merging" || (change && landing.strayed(this, change))) continue;
      const owner = change?.projectRef ?? projectRef;
      const data: Record<string, unknown> = { repo, prNumber: pr.number, mergedAt: isoMs(at), head: pr.head, base: pr.base };
      if (pr.mergeSha !== undefined) data.mergedSha = pr.mergeSha.toLowerCase();
      const created = pr.createdAt !== undefined ? parseMs(pr.createdAt) : undefined;
      if (created !== undefined) data.prCreatedAt = isoMs(created);
      if (pr.authorBot !== undefined) data.authorKind = pr.authorBot ? "bot" : "human";
      try {
        const by = (await hostApi(this, repo).pull(repo, pr.number)).merged_by;
        if (by) {
          data.mergedByKind = by.type === "Bot" ? "bot" : "human";
          data.mergedBy = by.login;
        }
      } catch {}
      if (change) data.changeId = change.changeId;
      const line = `${repo}#${pr.number} was merged into ${pr.base} without the merge train.`;
      this.emit(owner, "pr.merged_outside", line, data);
      this.host.mergeOver?.(owner, pr.number, change?.prUrl ?? buildPrUrl(repo, pr.number));
      // Where the landing scanner watches, its `work.landed` line tells the lead, once.
      if (!this.host.landingsWatched(repo, pr.base)) await this.wakeLead(owner, line);
    }
    if (newest > watchSinceMs) this.records.watchPast(repo, newest);
  }

  /** One pass of the repo's loop. True when it took a Change. */
  async step(rawRepo: string): Promise<boolean> {
    const repo = rawRepo.toLowerCase();
    const took = await this.stepLocks.of(repo).run(() => this.stepInner(repo));
    this.options.fresh.touch(freshTrain(repo), this.nowMs());
    return took;
  }

  private async stepInner(repo: string): Promise<boolean> {
    const train = this.records.train(repo);
    if (!train) return false;
    // A workspace that moved to the cloud runs its trains there: this one never acts on GitHub again (a moved hub
    // kept taking `fleetd:next` off PRs the cloud's train had labelled).
    const moved = this.host.moved?.();
    if (moved !== undefined) {
      this.warnHourly([`train: ${repo} held`], moved, `train: ${repo} held: ${moved}`);
      return false;
    }
    if (!this.connectedTo(repo)) {
      const why = `fleetd isn't connected to ${hostOf(repo).name}`;
      this.warnHourly([`train: ${repo} held`], why, `train: ${repo} held: ${why}`);
      return false;
    }
    if (!this.recovered.has(repo)) await this.recover(repo);
    this.passPulls.set(repo, new Map());
    try {
      // Before refresh: a member of a batch that landed is merged, never read as a waiting PR that conflicts.
      await batch.reconcileBatches(this, repo);
      await this.refresh(repo);
      // A revert of the train's own whose check is green again on main is dropped before it is reviewed or lands.
      await dropHealed(this, repo);
      await this.unreadPass(repo);
      await this.readyPass(repo, train.projectRef);
      await this.mainCiPass(repo, train.projectRef);
      // While main is red, what tells its fix on the train apart: the status and the line go by it.
      await readFixes(this, repo);
      await watchPass(this, repo);
      await scheduledPass(this, repo, train.projectRef);
      await this.checkMergedOutside(repo, train.watchSinceMs, train.projectRef);
      await batch.sweepScratch(this, repo);
      await stopRuns(this, repo);
      await next.afterPass(this, repo);
      return await (verifying(this, this.trainProject(repo, train.projectRef)) ? lanes.laneNext(this, repo) : batch.next(this, repo));
    } finally {
      this.passPulls.delete(repo);
    }
  }

  ensureLoop(repo: string): void {
    if (!this.options.autoRun || this.loops.has(repo)) return;
    this.loops.add(repo);
    this.expectSources(repo);
    let notify = this.kicks.get(repo);
    if (!notify) {
      notify = new Notify();
      this.kicks.set(repo, notify);
    }
    const kick = notify;
    void (async () => {
      const pause = () => this.options.sleep((this.connectedTo(repo) ? hostApi(this, repo) : undefined)?.spread(this.options.pollIntervalMs, repo) ?? this.options.pollIntervalMs);
      while (!this.stopped.signal.aborted) {
        let took = false;
        // Not cut short by a kick: a PR refused in its own place in the line kicks as it ends (lanes.ts).
        // The train may have stopped meanwhile, or a place refused once more.
        if (this.pauses.delete(repo)) {
          await pause();
          continue;
        }
        try {
          took = await this.step(repo);
        } catch (error) {
          console.warn(`train: pass of ${repo} failed:`, error);
        }
        // A dropped train's loop ends.
        if (!this.records.train(repo)) {
          this.loops.delete(repo);
          this.options.fresh.forget(freshGithub(repo));
          this.options.fresh.forget(freshTrain(repo));
          return;
        }
        // GitHub's rate limit used up: the next pass runs once it resets, holding nothing meanwhile.
        const host = this.connectedTo(repo) ? hostApi(this, repo) : undefined;
        const reset = host?.limitedUntil(repo);
        if (reset !== undefined) await this.options.sleep(reset - this.nowMs());
        else if (!took) await Promise.race([pause(), kick.notified()]);
      }
    })();
  }

  /** The repo's status sources: GitHub answers and train passes. */
  private expectSources(repo: string): void {
    const now = this.nowMs();
    this.options.fresh.expect(freshGithub(repo), GITHUB_STALE_MS, now);
    this.options.fresh.expect(freshTrain(repo), TRAIN_STALE_MS, now);
  }

  /** Reads main-branch CI when due: `ci.main` on a state change. */
  async mainCiPass(repo: string, projectRef: ProjectRef): Promise<void> {
    if (!this.sync.takeDue(repo, this.nowMs())) return;
    let base = this.sync.base(repo);
    if (base === undefined) {
      try {
        base = await hostApi(this, repo).defaultBranch(repo);
        this.sync.setBase(repo, base);
      } catch (error) {
        return this.warnHourly([`train: default branch of ${repo} not read`], ghMessage(error), `train: default branch of ${repo} not read: ${ghMessage(error)}`);
      }
    }
    let runs: CheckRun[];
    const readAt = this.nowMs();
    try {
      const host = hostApi(this, repo);
      // GitHub takes the branch's name for its last commit; the other hosts only a commit's id.
      runs = await host.checkRuns(repo, tokenHostOf(repo) ? await host.branchSha(repo, base) : base, base);
    } catch (error) {
      return this.warnHourly([`train: main CI of ${repo} not read`], ghMessage(error), `train: main CI of ${repo} not read: ${ghMessage(error)}`);
    }
    const sha = (runs.find((r) => r.head_sha)?.head_sha ?? "").toLowerCase();
    let pushes: Set<number> | undefined;
    // A red check of a run a person or a schedule started there (a release build, a nightly) isn't the base's CI.
    if (sha !== "" && runs.some(isRed)) {
      try {
        const workflows = await hostApi(this, repo).shaRuns(repo, sha);
        runs = mergesOwn(runs, workflows.map((run) => [run.id, run.event]));
        pushes = new Set(workflows.filter((run) => run.event === "push" && (!run.head_branch || run.head_branch === base)).map((run) => run.id));
      } catch (error) {
        this.warnHourly([`train: main CI's runs of ${repo} not read`], ghMessage(error), `train: main CI's runs of ${repo} not read: ${ghMessage(error)}`);
      }
    }
    const [state, failing] = ciState(runs);
    const watched = sha !== "" ? this.records.watches(repo).find((w) => w.sha === sha && w.base === base) : undefined;
    const observedMs = watched ? Math.min(readAt, watched.sinceMs) : readAt;
    if (this.sync.record(repo, sha, state, failing, this.nowMs(), runs, observedMs)) {
      const failingText = failing.length === 0 ? "" : `: ${failing.join(", ")}`;
      this.emit(projectRef, "ci.main", `main CI ${state} on ${repo}${failingText}`, {
        repo,
        sha,
        state,
        failing: failing.map((f) => [...f].slice(0, 120).join("")).filter((f) => f !== ""),
      });
    }
    try {
      await healFixOrders(this, repo, base);
    } catch (error) {
      this.warnHourly(["train.heal_fix_orders", repo], ghMessage(error), `train: fix order healing for ${repo} deferred: ${ghMessage(error)}`);
    }
    try {
      await this.mainRed.observe(repo, base, sha, runs, pushes);
    } catch (error) {
      this.warnHourly(["train.main_red", repo], ghMessage(error), `train: main CI advisory for ${repo} deferred: ${ghMessage(error)}`);
    }
  }

  /** Main-branch CI as last read, for the status view. */
  mainCi(repo: string): MainCi | undefined {
    return this.sync.mainCi(repo.toLowerCase());
  }

  /**
   * While main-branch CI is red, a note for the status view: which checks, and whether a fix is under way (an open fix
   * order for the check, a PR or task the watch found naming it, or a PR on the train that fixes the red: red_fix.ts) or
   * the watch re-runs them once; while it waits on
   * that re-run, which checks. The train doesn't hold merges for it, so it is a warning, not a block.
   */
  mainCiNote(rawRepo: string): string | undefined {
    const repo = rawRepo.toLowerCase();
    const ci = this.sync.mainCi(repo);
    if (!ci) return undefined;
    const base = this.sync.base(repo) ?? "main";
    // A check the watch re-runs once after it failed on the merged commit: said while main waits for it.
    const again = rerunning(this, repo, ci.sha);
    if (ci.state !== "red") {
      return ci.state === "pending" && again.length > 0 ? `${again.map((n) => `\`${n}\``).join(", ")} failed on ${base} after the merge, re-running once` : undefined;
    }
    const linked = fixing(this, repo, ci.sha);
    const fixed = ci.failing.filter((name) => {
      const order = this.records.fixOrder(repo, name)?.order;
      return linked.includes(name) || (order !== undefined && this.host.workstream(order)?.open === true);
    });
    const quoted = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");
    const onTrain = redFixes(this, repo).map((c) => `#${c.prNumber}`);
    const what =
      ci.failing.length === 0 ? `CI is red on ${base}` : ci.failing.length === 1 ? `${quoted(ci.failing)} is red on ${base}` : `${quoted(ci.failing)} are red on ${base}`;
    const fix =
      onTrain.length > 0
        ? `fix in progress: ${onTrain.join(", ")}`
        : fixed.length === 0 && ci.failing.some((n) => again.includes(n))
          ? "re-running once"
          : fixed.length === 0
            ? "no fix under way"
            : fixed.length === ci.failing.length ? "fix in progress" : `fix in progress for ${quoted(fixed)}`;
    return `${what}, ${fix}`;
  }

  /** Every repo with a train, and the project it belongs to. */
  repos(): [string, ProjectRef][] {
    return this.records.trains().map((t) => [t.repo, t.projectRef]);
  }

  private refuse(projectRef: ProjectRef, prUrl: string, refusal: Refusal, row?: Change): TrainError {
    if (row) {
      const at = this.nowIso();
      this.records.create({ ...row, state: "refused", lastError: errorText(`${refusal.message} Fix: ${refusal.fix}`), createdAt: at, updatedAt: at });
    }
    this.emit(projectRef, "change.refused", `Refused ${prUrl}: ${refusal.message}`, { prUrl, fix: refusal.fix });
    return err("invalid", `The train refused ${prUrl}: ${refusal.message}`, refusal.fix);
  }

  /** The PR `url` names, on GitHub or another host fleetd is connected to. */
  parsePr(url: string) {
    const pr = parsePrUrl(url) ?? parseAnyPr(url);
    return pr && this.connectedTo(pr.repo) ? pr : undefined;
  }

  /** Validates the PR and puts it on its repo's train; the same open PR returns its Change. Throws a TrainError. */
  enqueue(projectRef: ProjectRef, input: EnqueueCall): Promise<Change> {
    return this.enqueueFrom(projectRef, input, false);
  }

  /** A writer can retry its own submission, never exercise a lead's override of a held PR. */
  enqueueTaskPr(projectRef: ProjectRef, input: EnqueueCall): Promise<Change> {
    return this.enqueueFrom(projectRef, input, true);
  }

  /** `enqueue`, for a task's result when `result`: a PR that already merged is a quiet `MERGED` error. */
  private async enqueueFrom(projectRef: ProjectRef, input: EnqueueCall, result: boolean): Promise<Change> {
    const parsed = this.parsePr(input.prUrl);
    const elsewhere = parsed ? undefined : parseAnyPr(input.prUrl);
    if (elsewhere) {
      const { name } = hostOf(elsewhere.repo);
      throw err("invalid", `fleetd isn't connected to ${name}, so ${input.prUrl} can't go on the train.`, `connect ${name} first, then enqueue it again.`);
    }
    if (!parsed) throw err("invalid", `${input.prUrl} is not a github.com pull request URL.`, `Pass ${githubPrExample}.`);
    const repo = parsed.repo.toLowerCase();
    const prNumber = parsed.number;
    const prUrl = buildPrUrl(repo, prNumber);
    const repos = this.host.githubRepos(projectRef);
    // Only a project with several repos is held to them.
    if (repos.length >= 2 && !repos.some(([r]) => r === repo)) {
      throw this.refuse(projectRef, prUrl, {
        message: `${repo} is not one of this bot's repos (${repos.map(([r]) => r).join(", ")}).`,
        fix: "enqueue a PR of one of its repos, or have a person add the repo to the bot",
      });
    }
    const after = next.upstreams(input.after ?? []);
    if (after.includes(prUrl)) throw this.refuse(projectRef, prUrl, { message: "It names itself in `after`.", fix: "drop it from `after`" });
    // One enqueue with `after` at a time, from the loop check until its Change records them.
    const releaseOrder = after.length === 0 ? undefined : await this.afterLock.lock();
    try {
      const upstream = next.loopsBack(this, prUrl, after);
      if (upstream !== undefined) {
        throw this.refuse(projectRef, prUrl, { message: `${upstream} already waits on it, so neither could merge.`, fix: `drop ${upstream} from \`after\`` });
      }
      const task = input.taskId !== undefined ? this.host.task(input.taskId) : undefined;
      if (input.taskId !== undefined && !(task && sameRef(task.projectRef, projectRef))) {
        throw err("not_found", `No task ${input.taskId} in this bot.`, "Call `agents`.");
      }
      const releasePr = await this.enqueueLocks.of(`${repo}#${prNumber}`).lock();
      let held = true;
      try {
        const existing0 = this.records.openFor(repo, prNumber);
        if (existing0) {
          // Another project's Change is its lead's alone.
          if (!sameRef(existing0.projectRef, projectRef)) {
            throw err("invalid", `${prUrl} is already on the merge train for another bot.`, "leave it to that bot's lead; enqueue a PR of your own bot's work");
          }
          input.authorizeExisting?.(existing0);
          if (HEAD_STATES.includes(existing0.state) && after.some((u) => !(existing0.after ?? []).includes(u))) {
            releasePr();
            held = false;
            throw this.refuse(projectRef, prUrl, {
              message: "It is already being merged (rebasing, in CI or merging), so it can't wait on another PR now.",
              fix: "to keep it from landing first, add the `hold` label to it, and remove the label once the other PR merges",
            });
          }
          const reassigned = !result && task && task.taskId !== existing0.taskId;
          if (reassigned && (task.kind !== "write" || task.state === "cancelled" || task.state === "failed")) {
            throw err("invalid", `${task.taskId} cannot take over this PR.`, "Choose a live writer.");
          }
          const bound = reassigned ? this.assignWriter(existing0, task.taskId, true) : undefined;
          const existing = next.addAfter(this, bound ?? existing0, after);
          // Enqueued again while it waits queued (a draft, or GitHub not answering its admit): read from GitHub now.
          if (existing.state === "queued") await this.rereadQueued(existing);
          // Enqueued again while its review's findings block it, or after its reviewers stalled: the lead resolved them
          // without a new patch.
          const resolved = !result && existing.state === "reviewing" ? await this.gate.resolved(existing, reassigned) : undefined;
          if (resolved !== undefined) {
            this.note(existing.changeId, resolved);
            this.records.endWait(existing.changeId, WAIT_BLOCKED);
          }
          // Enqueued again after it landed not as checked: its lead has looked, and its repo's line goes on.
          if (!result) this.records.endWait(existing.changeId, WAIT_LANDING);
          // Enqueued again after its CI timed out: its lead asks the train to try it again (CI fixed, or a repo found
          // to have none). Its review stands: ready for the train, CI's clock starting over.
          if (!result && existing.state === "ci_failed" && timedOut(existing)) this.setReady(existing, []);
          if (!result && failedChecks(existing)) {
            const report = await this.recheckCi(existing);
            input.onRecheck?.(report);
          }
          // Enqueued again after a merge GitHub refused by a rule: the rule or the PR has changed, so it is tried again.
          if (!result && existing.state === "ci_failed" && (existing.lastError?.endsWith(RULE_HELD) || existing.lastError?.endsWith(PARENT_HELD))) {
            const v = await this.gate.again(existing);
            if (v.kind === "ready") this.setReady(existing, v.reviews);
          }
          this.kick(repo);
          return this.one(this.records.get(existing.changeId) ?? existing);
        }
        const workstreamId = input.workstreamId ?? task?.workstreamId;
        if (workstreamId === undefined) {
          throw this.refuse(projectRef, prUrl, { message: "It names no workstream.", fix: "pass taskId T<n> (the write task that opened it) or workstreamId W<n>" });
        }
        const ws = this.host.workstream(workstreamId);
        if (!ws || !sameRef(ws.projectRef, projectRef)) {
          throw err("not_found", `No workstream ${workstreamId} in this bot.`, "Use a workstream id from your digest.");
        }
        if (!ws.hasBrief) {
          throw this.refuse(projectRef, prUrl, { message: `${workstreamId} has no brief yet.`, fix: `register its brief with \`brief\` for ${workstreamId} first` });
        }
        let pull: Pull;
        try {
          pull = await hostApi(this, repo).pull(repo, prNumber);
        } catch (error) {
          if (error instanceof GhError && error.kind === "unavailable") {
            const reset = limitReset(error);
            // GitHub's rate limit is waited out: the PR is kept for the pass after its reset, on a repo new to the
            // train too, whose loop starts for it.
            if (reset !== undefined && !this.records.train(repo)) {
              this.records.ensureTrain(repo, projectRef, this.nowMs());
              this.ensureLoop(repo);
            }
            // Nothing is wrong with the PR: its repo's next pass reads it again, or the caller does.
            const again = this.records.train(repo) !== undefined;
            if (again) this.unread.set(prUrl, [projectRef, input, result]);
            if (reset !== undefined) {
              throw err(
                "unavailable",
                `${limitText(reset, hostOf(repo).name)}, so ${prUrl} isn't read yet. Nothing is wrong with the PR.`,
                "nothing: the train reads it once the limit resets, and it goes to review then",
              );
            }
            throw err(
              "unavailable",
              `${hostOf(repo).name} was unavailable for ${prUrl} through ${READ_TRIES} reads: ${error.message}. Nothing is wrong with the PR.`,
              again ? "nothing: the train reads it again on its next pass" : "enqueue it again in a minute",
            );
          }
          throw err("invalid", `Could not read ${prUrl} from ${hostOf(repo).name}: ${ghMessage(error)}`, "Check the URL; the workspace reads PRs with its own `gh` login.");
        }
        this.guardBase(repo, pull.base.ref);
        const now = this.nowIso();
        const row: Change = {
          changeId: "X0",
          projectRef,
          repo,
          prNumber,
          prUrl,
          branch: pull.head.ref,
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          workstreamId,
          headSha: pull.head.sha.toLowerCase(),
          state: "queued",
          reviews: [],
          ...(after.length > 0 ? { after } : {}),
          createdAt: now,
          updatedAt: now,
        };
        if (pull.merged && result) throw err(MERGED, `${prUrl} is already merged.`);
        if (pull.merged || pull.state !== "open") {
          throw this.refuse(projectRef, prUrl, { message: `It is ${pull.merged ? "already merged" : pull.state}.`, fix: "enqueue an open PR" }, row);
        }
        // A batch landed this head, and its PR isn't closed yet: nothing of it is left to merge or review.
        const landed = this.records.landedAt(repo, prNumber, row.headSha);
        if (landed && result) throw err(MERGED, `${prUrl} already landed at its head.`);
        if (landed) {
          const as = landed.mergedSha !== undefined ? ` (${short(landed.mergedSha)})` : "";
          throw this.refuse(projectRef, prUrl, {
            message: `Its head ${short(row.headSha)} already landed as ${landed.changeId}${as}, so nothing of it is left to merge; the train closes it.`,
            fix: "nothing for this head; push new commits to the PR for new work",
          });
        }
        if (pull.head.repo?.full_name.toLowerCase() !== repo) {
          throw this.refuse(projectRef, prUrl, { message: "Its branch lives in another repository.", fix: `push the branch to ${repo} and open the PR from there` }, row);
        }
        this.records.ensureTrain(repo, projectRef, this.nowMs());
        this.trainProject(repo, projectRef);
        const at = this.nowIso();
        const change = this.records.create({ ...row, state: "queued", createdAt: at, updatedAt: at });
        // The row exists: a racing enqueue of this PR now finds it.
        releasePr();
        held = false;
        this.stateSpan(undefined, change);
        this.emit(projectRef, "change.queued", `${change.changeId} queued: ${repo}#${change.prNumber}`, {
          changeId: change.changeId,
          workstreamId: change.workstreamId,
          repo,
          prNumber: change.prNumber,
        });
        if (pull.draft) this.holdDraft(change, pull);
        else {
          try {
            await this.admit(change, pull);
          } catch (error) {
            if (!(error instanceof GhError)) throw error;
            const why = errorText(githubWhy(error, change.repo));
            this.update(change.changeId, ["queued"], (c) => ({ ...c, lastError: why }));
          }
        }
        this.ensureLoop(repo);
        this.kick(repo);
        return this.one(this.records.get(change.changeId)!);
      } finally {
        if (held) releasePr();
      }
    } finally {
      releaseOrder?.();
    }
  }

  /** A clean review is bound to the Change's current patch id; it may be taken. For the review gate. */
  markReady(changeId: string, reviews: ChangeReview[]): Change {
    const change = this.records.get(changeId);
    if (!change) throw err("not_found", `No change ${changeId}.`);
    if (change.state !== "reviewing") throw err("invalid", `${changeId} is ${change.state}, not reviewing.`);
    const stale = reviews.filter((r) => r.patchId !== change.patchId);
    if (stale.length > 0) {
      const at = change.patchId !== undefined ? short(change.patchId) : "(unread)";
      throw err("invalid", `${stale.map((r) => r.taskId).join(", ")} reviewed patch ${short(stale[0]!.patchId)}, but ${changeId} is at patch ${at}.`, "Review the current head.");
    }
    const ready = this.setReady(change, reviews);
    if (!ready) throw err("invalid", `${changeId} changed state while it was marked ready; read it again.`);
    return this.one(ready);
  }

  private async onTaskCompleted(data: unknown): Promise<void> {
    const taskId = (data as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId === "string") await this.onTaskPr(taskId);
  }

  /** A write task whose result names its PR puts it on the train (M7 auto-enqueue). */
  async onTaskPr(taskId: string): Promise<void> {
    const task = this.host.task(taskId);
    if (!task || task.kind !== "write") return;
    if (task.prUrl === undefined) return this.writerOpenedPr(task.projectRef);
    const key = this.prKey(task.prUrl);
    this.enqueuing.add(key);
    try {
      await this.enqueueFinished(task, task.prUrl);
    } finally {
      this.enqueuing.delete(key);
    }
  }

  /** The PR's URL as the train keys it (`unread`, a Change): its repo lowercased, however it was reported. */
  private prKey(prUrl: string): string {
    return next.upstreams([prUrl])[0] ?? prUrl;
  }

  /** Whether the PR is still being read for the train: it has no Change here yet. */
  entering(prUrl: string): boolean {
    const key = this.prKey(prUrl);
    return this.enqueuing.has(key) || this.unread.has(key);
  }

  private async enqueueFinished(task: NonNullable<ReturnType<TrainHost["task"]>>, prUrl: string): Promise<void> {
    await this.writerOpenedPr(task.projectRef);
    if (!this.parsePr(prUrl)) return;
    try {
      await this.enqueueTaskPr(task.projectRef, { taskId: task.taskId, prUrl });
    } catch (error) {
      const e = error as TrainError;
      if (e.code === MERGED) return;
      // Kept for the train's next pass (`unread`): no refusal.
      if (e.code === "unavailable" && this.unread.has(this.prKey(prUrl))) {
        console.info(`train: ${prUrl} of ${task.taskId} is read on a later pass: ${e.message}`);
        return;
      }
      await this.wakeLead(task.projectRef, prRefused(prUrl, task.taskId, e.message, e.fix), task.workstreamId);
    }
  }

  get(changeId: string): Change | undefined {
    const c = this.records.get(changeId);
    return c ? this.one(c) : undefined;
  }

  /** Newest first. */
  list(filter: ListFilter): Change[] {
    return this.records.positioned(this.records.list(filter));
  }

  state(repo: string) {
    return this.records.trainState(repo);
  }

  /** Sets the Change's `lastError` and nothing else; its time in review goes to its writer's fixing or back by it. */
  note(changeId: string, text: string): void {
    const was = this.records.get(changeId);
    this.records.note(changeId, text);
    const now = this.records.get(changeId);
    if (was === undefined || now === undefined) return;
    if (beingFixed(now) && was.lastError !== now.lastError) {
      this.records.endWait(changeId, WAIT_FIXING);
      this.records.startWait(now, WAIT_FIXING, now.headSha, this.nowMs(), WAITING);
    }
    this.stateSpan(was, now);
  }
}

/** `change_enqueue`'s call (contracts `ChangeEnqueueCall`). */
export type EnqueueCall = { taskId?: string; prUrl: string; workstreamId?: string; after?: string[]; authorizeExisting?: (change: Change) => void; onRecheck?: (report: string) => void };

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const sameReview = (a: ChangeReview, b: ChangeReview) =>
  a.taskId === b.taskId && a.prHeadSha === b.prHeadSha && a.patchId === b.patchId && a.blocking === b.blocking && a.nonBlocking === b.nonBlocking;

/** The order's Changes that are neither merged nor being rebased, checked or merged now. */
export function leftovers(changes: Change[], workstreamId: string): Change[] {
  return changes.filter((c) => c.workstreamId === workstreamId && leavesTheTrain(c.state));
}

/** Not merged, and not already on its way in (rebasing, in CI or merging): a Change its order or project going takes off the train. */
const leavesTheTrain = (state: ChangeState) => ["queued", "reviewing", "ready", "needs_rebase", "ci_failed"].includes(state);

/** The host's `projectRemoved`, else a project with no checkout left. */
const projectRemoved = (host: TrainHost, r: ProjectRef) => (host.projectRemoved ? host.projectRemoved(r) : host.projectRoot(r) === undefined);

const changeLane = (c: Change) => `change:${c.repo}#${c.prNumber}`;
const changeIds = (c: Change) => ({
  machineId: c.projectRef.machineId,
  projectId: c.projectRef.projectId,
  workstreamId: c.workstreamId,
  ...(c.taskId !== undefined ? { taskId: c.taskId } : {}),
});

/** A writer's ready PR (a slice): it goes on the train now, as its task's. */
export async function sliceReady(train: Train, projectRef: ProjectRef, taskId: string, prUrl: string): Promise<Change> {
  const writer = train.host.task(taskId);
  if (!writer || !sameRef(writer.projectRef, projectRef) || writer.kind !== "write") {
    throw err("invalid", `${taskId} is not a write task, and only a writer's PR is a slice.`);
  }
  return train.enqueue(projectRef, { taskId, prUrl });
}

export { GhError, isHeld, writersBranch };

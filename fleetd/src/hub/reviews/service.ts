// The merge train's review gate. Each time a Change enters `reviewing` the
// train hands it over with its current patch id; the gate runs one reviewer (low-risk PRs) or a council of one model
// per connected company (risky PRs, via panel.ts), merges findings deterministically (panel_rules.ts), enforces the
// round limit (3 rounds), holds until `review_choose`, sends follow-ups to the lead as tasks, and keeps notes folded off the writer.
import type { Database } from "bun:sqlite";
import type { AiCompany, Change, ChangeReview, PrCouncil } from "../../shared/contracts.ts";
import { autoModel, companyOf, COMPANIES } from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";
import { tellWriter } from "../train/back.ts";
import { prNote, prReviewNotRecorded, prReviewStalled } from "../train/events.ts";
import type { Pull, TrainGitHub } from "../train/github.ts";
import type { EventView, TrainHost } from "../train/host.ts";
import { Mutex } from "../train/mutex.ts";
import { short } from "../train/rules.ts";
import { reviewed } from "../train/batch.ts";
import { fixYourPr, RESOLVED, RESTARTED, type ReviewGate, type Train, type Verdict } from "../train/service.ts";
import { findingsText, FRESH_MS, holdWhy, PEOPLE_HOLD, People, type PersonFinding, POLL_MS, WATCHED } from "./people.ts";
import { Screens } from "./screens.ts";
import { postVerdict } from "./post.ts";
import { limitStop, providerUnavailable } from "./endings.ts";
import { compare, type Rebase } from "./rebase.ts";
import { checkAfterMs } from "../usage/state.ts";
import { isoMs } from "../store/time.ts";
import {
  conflictsPrompt,
  findingsMessage,
  oneLine,
  reviewPrompt,
  reviewTitle,
  TOOLS_FAILED,
  toolsFailed,
  unreportedMessage,
} from "./rules.ts";
import { carries, carryOutcome, filesOf, outcomeOfRow, type Rebased, RETRIES, TOOLS_RETRIES, toolsWait } from "./carry.ts";
import { checkFindingsText, findingText, findingsText as listText, where } from "./finding_text.ts";
import { ROUND_LIMIT_PREFIX } from "../train/notes.ts";
import { droppedCompanies, heldLine, markOut, Panel, panelHead } from "./panel.ts";
import { chosenMembers } from "./second.ts";
import {
  attributionOf,
  blockedCompanies,
  changedLinesBetweenDiffs,
  checkBatchTitle,
  type CheckTarget,
  type CouncilLaneStatus,
  type CouncilStartOpts,
  type CouncilState,
  findingFingerprint,
  followupsOf,
  forWriter,
  type Lane,
  LANE_WORDS,
  type LaneVerdict,
  MAX_ROUNDS,
  mergeCouncil,
  type MergeCouncilOptions,
  type Merged,
  needsProof,
  notesOf,
  parseDiffRanges,
  planChecks,
  type ProofAnswer,
  resolveCheckVerdicts,
  UNCHECKED,
  verdictCompany,
} from "./panel_rules.ts";
import { assignMustFixIds, buildCouncil, followupTitle, limitCopy, toStoredFinding } from "./council_view.ts";
import {
  getCouncil,
  listFollowups,
  listRounds,
  putRound,
  recordChoice,
  recordFollowup,
  reviewCommentUrl,
  setNeedsYou,
  setRound,
  setSnapshot,
} from "./council_store.ts";
import { prKey, type Repro, type ReviewFinding, type ReviewVerdict } from "./verdict_input.ts";

export { carries, carryOutcome, filesOf, outcomeOfRow, type Rebased, RETRIES, TOOLS_RETRIES, TOOLS_RETRY_FIRST_MS, TOOLS_RETRY_MAX_MS, toolsWait } from "./carry.ts";

/** Recorded as the spawner of review tasks and the sender of findings. */
export const REVIEWS_BY = "hub:reviews";
/** The start of a Change's `lastError` while must-fix findings on its patch hold it in review until a new head. */
export const BLOCKED = "waiting for a new head: ";
/** The start of a Change's `lastError` while its reviewer waits out a usage or rate limit. */
export const LIMITED = "review limited";
/** `resolved`'s note when its lead's enqueue starts a held lane again. */
export const RETRIED_LANE = "the review council's lane that couldn't run starts again; the PR merges once it reports";

const LANDED_MAX = 100;

/** Hard round limit before stopping and asking via `needs-you` (`review_choose`). */
export const CAP_ROUNDS = MAX_ROUNDS;

export const FOLLOWED = ["review.verdict", "task.completed", "task.failed", "task.cancelled"];

/** Optional council hooks implemented by panel.ts (council lanes PR); fallback runs cleanly before it lands. */
type CouncilPanel = Panel & {
  startCouncil?(change: Change, patchId: string, opts: CouncilStartOpts): Promise<boolean>;
  advanceCouncil?(change: Change, patchId: string, opts?: MergeCouncilOptions): Promise<void>;
  stateCouncil?(changeId: string, patchId: string, opts?: MergeCouncilOptions): CouncilState | undefined;
};

/** How a patch's reviewer that ended without a verdict counts: a try, its tools failing, or a usage or rate limit. */
type Ending = "reviewer" | "tools_failed" | "limited";

/** A review task the gate spawned: its Change, the patch its round was for, its lane, and whether it counts no more. */
/** A review task's place: `council` when its patch's council (panel.ts) started it, a single reviewer included. */
type Round = { changeId: string; patchId: string; lane: Lane; company?: AiCompany; model?: string; ignored: boolean; council: boolean };

const ended = (state: string) => state === "done" || state === "failed" || state === "cancelled";

const parseLane = (v: string | null | undefined): Lane =>
  v === "breaker" || v === "second" || v === "check" || v === "claude" || v === "google" || v === "openai" ? v : "reviewer";

const parseCompany = (v: string | null | undefined): AiCompany | undefined =>
  v === "claude" || v === "google" || v === "openai" ? v : undefined;

/** Counts added + deleted lines in a unified diff (excluding file header lines `+++`/`---`). */
export function countDiffLines(diff: string): number {
  let n = 0;
  for (const line of diff.split(/\r?\n/)) {
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) n++;
  }
  return n;
}

export class Reviews implements ReviewGate {
  private readonly lock = new Mutex();
  /** When each reviewer whose tools failed ended, as this hub saw it. */
  private readonly brokenAt = new Map<string, number>();
  /** When the next reviewer may start after each one a usage or rate limit stopped, as this hub saw it. */
  private readonly limitedUntil = new Map<string, number>();
  /** When a verdict was last bound, on any Change. */
  private verdictAt = 0;
  /** The patches whose lead heard that their reviewer's tools failed. */
  private readonly toldBroken = new Set<string>();
  private readonly stopped = new AbortController();
  readonly people: People;
  /** The check on screens beside the reviews: its order's user steps, tried on the PR's app (screens.ts). */
  private readonly screens: Screens;
  readonly panel: CouncilPanel;
  /** The patches whose settled verdict was posted, as this hub saw it. */
  private readonly panelPosted = new Set<string>();
  /** Cached diff line counts per `(changeId, headSha)`. */
  private readonly diffSizes = new Map<string, number>();
  /** Cached round-1-to-head changed line ranges per `(changeId, round1Head, headSha)`. */
  private readonly deltaRanges = new Map<string, Map<string, [number, number][]>>();
  /** The verdicts being posted on their PRs, one after another. */
  private posting: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: TrainHost,
    private readonly train: Train,
  ) {
    this.people = new People(train);
    this.screens = new Screens(train, host, train.records.db.conn);
    this.panel = new Panel({
      db: train.records.db.conn,
      host,
      train,
      by: REVIEWS_BY,
      note: (id, text) => this.note(id, text),
      lastError: (id) => this.train.records.get(id)?.lastError,
      wakeLead: (change, text) => this.host.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text)),
    });
  }

  private get db(): Database {
    return this.train.records.db.conn;
  }

  private note(changeId: string, text: string): void {
    this.train.note(changeId, text);
  }

  stop(): void {
    this.stopped.abort();
  }

  /** Follows verdicts and review tasks ending, from now on. */
  start(): void {
    const from = this.host.eventsHead();
    void (async () => {
      let cursor = from;
      while (!this.stopped.signal.aborted) {
        let page;
        try {
          page = await this.host.eventsWait(cursor, FOLLOWED, 300, this.stopped.signal);
        } catch (error) {
          console.warn("reviews: events not read:", error);
          await this.train.options.sleep(1000);
          continue;
        }
        cursor = page.cursor;
        for (const event of page.events) {
          try {
            await this.handle(event);
          } catch (error) {
            console.warn(`reviews: event ${event.seq} not handled:`, error);
          }
        }
      }
    })();
    void (async () => {
      while (!this.stopped.signal.aborted) {
        try {
          await this.peoplePass();
        } catch (error) {
          console.warn("reviews: people's reviews pass failed:", error);
        }
        await this.train.options.sleep(POLL_MS);
      }
    })();
  }

  /** Reads people's reviews on every train's PRs that are due, and acts on what each read found. */
  async peoplePass(): Promise<void> {
    for (const t of this.train.records.trains()) {
      if (!(await this.people.read(t.repo, FRESH_MS))) continue;
      for (const change of this.train.records.inTrain(t.repo, WATCHED)) {
        await this.lock.run(() => this.afterPeopleRead(change.changeId));
      }
    }
  }

  private async afterPeopleRead(changeId: string): Promise<void> {
    const change = this.train.records.get(changeId);
    if (!change || !WATCHED.includes(change.state)) return;
    const open = this.people.open(change.prUrl);
    if (open.length > 0 && ["ready", "rebasing", "ci", "merging"].includes(change.state) && reviewed(change)) {
      this.train.toReview(change, `${PEOPLE_HOLD}${holdWhy(open)}`);
    }
    await this.sendPeople(change, open);
    if (open.length === 0 && change.state === "reviewing" && change.lastError?.startsWith(PEOPLE_HOLD)) {
      this.note(change.changeId, "people's reviews on GitHub are answered");
      await this.evaluate(change.changeId);
    }
  }

  private async sendPeople(change: Change, open: PersonFinding[]): Promise<void> {
    const fresh = this.people.unsent(change.prUrl, open);
    if (fresh.length === 0) return;
    const why = `${PEOPLE_HOLD}${holdWhy(open)}`;
    const author = change.taskId;
    if (author === undefined) {
      this.people.markSent(change.prUrl, fresh);
      return this.holdNote(change, `${why}; no author task to send them to`);
    }
    const problem = `people reviewed it on GitHub: ${holdWhy(fresh)}`;
    const text = fixYourPr(this.train.prompts.forTask(change.projectRef, author), change, problem, findingsText(change, fresh));
    const failed = await tellWriter(this.train, change, author, text, REVIEWS_BY);
    if (failed !== undefined) return this.holdNote(change, `${why}; sending them to ${author} failed: ${failed}`);
    this.people.markSent(change.prUrl, fresh);
    this.holdNote(change, `${why}; sent to ${author}`);
  }

  private holdNote(change: Change, text: string): void {
    const now = this.train.records.get(change.changeId);
    if (now?.state === "reviewing" && !now.lastError?.startsWith(BLOCKED) && !now.lastError?.startsWith(ROUND_LIMIT_PREFIX)) {
      this.note(change.changeId, text);
    }
  }

  private async unlessHeld(change: Change, v: Verdict): Promise<Verdict> {
    await this.people.read(change.repo, FRESH_MS);
    const open = this.people.open(change.prUrl);
    if (open.length === 0) return this.unlessScreens(change, v);
    await this.sendPeople(change, open);
    const why = `${PEOPLE_HOLD}${holdWhy(open)}`;
    if (!this.train.records.get(change.changeId)?.lastError?.startsWith(why)) this.holdNote(change, why);
    const state = this.train.records.get(change.changeId)?.state ?? change.state;
    return state === "reviewing" ? { kind: "pending" } : { kind: "blocked" };
  }

  /**
   * A Change its review passed, as its check on screens has it: on, with a check still at work (a while, only before it
   * joins the line), and back to its writer once a step failed twice.
   */
  private async unlessScreens(change: Change, v: Verdict): Promise<Verdict> {
    let hold: "go" | "wait" | "blocked";
    try {
      hold = await this.screens.hold(change);
    } catch (error) {
      console.warn(`reviews: check on screens of ${change.changeId} not read: ${(error as Error).message}`);
      return v;
    }
    if (hold === "blocked") return { kind: "blocked" };
    if (hold === "wait" && (this.train.records.get(change.changeId)?.state ?? change.state) === "reviewing") return { kind: "pending" };
    return v;
  }

  /** Whether the review gate spawned this task. */
  isReviewer(taskId: string): boolean {
    return this.roundOf(taskId) !== undefined;
  }

  private roundOf(taskId: string): Round | undefined {
    const row = this.db
      .query<{ change_id: string; patch_id: string; role: string; lane: string | null; company: string | null; model: string | null }, [string]>(
        "SELECT change_id, patch_id, role, lane, company, model FROM review_tasks WHERE task_id = ?1",
      )
      .get(taskId);
    if (!row) return undefined;
    const lane = parseLane(row.lane);
    const company = parseCompany(row.company);
    return {
      changeId: row.change_id,
      patchId: row.patch_id,
      lane,
      ...(company !== undefined ? { company } : {}),
      ...(row.model !== null ? { model: row.model } : {}),
      ignored: row.role === "superseded" || row.role === "resolved" || row.role === "dropped",
      council: row.lane !== null,
    };
  }

  private reviewers(changeId: string, patchId: string): string[] {
    return this.db
      .query<{ task_id: string }, [string, string]>(
        "SELECT task_id FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'reviewer' ORDER BY rowid",
      )
      .all(changeId, patchId)
      .map((r) => r.task_id);
  }

  private rounds(changeId: string, patchId: string): [string, Ending][] {
    return this.db
      .query<{ task_id: string; role: Ending }, [string, string]>(
        `SELECT task_id, role FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2
           AND role IN ('reviewer', 'tools_failed', 'limited') ORDER BY rowid`,
      )
      .all(changeId, patchId)
      .map((r) => [r.task_id, r.role]);
  }

  private nowMs(): number {
    return this.train.nowMs();
  }

  private live(taskId: string): boolean {
    const t = this.host.task(taskId);
    return t === undefined || !ended(t.state);
  }

  private putPatch(changeId: string, sha: string, patchId: string): void {
    this.db.query("INSERT OR REPLACE INTO review_patch_ids (change_id, head_sha, patch_id) VALUES (?1, ?2, ?3)").run(changeId, sha, patchId);
  }

  private async patchFor(change: Change, sha: string): Promise<string> {
    const known = this.db
      .query<{ patch_id: string }, [string, string]>("SELECT patch_id FROM review_patch_ids WHERE change_id = ?1 AND head_sha = ?2")
      .get(change.changeId, sha);
    if (known) return known.patch_id;
    const pull = await this.train.github.pull(change.repo, change.prNumber);
    const patchId = await this.train.github.patchId(change.repo, pull.base.ref, sha);
    this.putPatch(change.changeId, sha, patchId);
    return patchId;
  }

  private resolvedOn(changeId: string, patchId: string, headSha?: string): boolean {
    if (headSha !== undefined) {
      return (
        this.db
          .query(
            "SELECT 1 FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'resolved' AND (head_sha = ?3 OR head_sha IS NULL) LIMIT 1",
          )
          .get(changeId, patchId, headSha) !== null
      );
    }
    return (
      this.db.query("SELECT 1 FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'resolved' LIMIT 1").get(changeId, patchId) !== null
    );
  }

  /** The companies that review `change` on `patchId`, one per model the person picked (`TrainHost.reviewModels`) whose
   * lane wasn't dropped as it couldn't run, falling back to the verdicts'. */
  private connectedCompaniesFor(change: Change, patchId: string, verdicts: readonly LaneVerdict[]): AiCompany[] {
    const out = droppedCompanies(this.db, change.changeId, patchId);
    const picked = chosenMembers(this.host.reviewModels?.(change.projectRef, change.workstreamId) ?? []).filter((m) => !out.has(m.company));
    if (picked.length > 0) return picked.map((m) => m.company);
    const seen = new Set<AiCompany>();
    for (const v of verdicts) if (v.lane !== "breaker" && v.lane !== "check") seen.add(verdictCompany(v));
    return seen.size > 0 ? [...seen] : ["claude"];
  }

  /** Computes the PR's changed-line count at `change.headSha` (from pull detail, or counting unified diff lines). */
  private async diffSizeOf(change: Change, pull?: Pull): Promise<number | undefined> {
    const key = `${change.changeId}\u0000${change.headSha}`;
    const cached = this.diffSizes.get(key);
    if (cached !== undefined) return cached;
    let p = pull;
    if (!p) {
      try {
        p = await this.train.github.pull(change.repo, change.prNumber);
      } catch {
        return undefined;
      }
    }
    let size: number | undefined;
    if (typeof p.additions === "number" && typeof p.deletions === "number") {
      size = Math.max(p.additions + p.deletions, 0);
    } else {
      try {
        const baseSha = await this.train.github.branchSha(change.repo, p.base.ref);
        const diff = await this.train.github.diff(change.repo, baseSha, change.headSha);
        size = countDiffLines(diff);
      } catch {
        size = undefined;
      }
    }
    if (size !== undefined) this.diffSizes.set(key, size);
    return size;
  }

  /** Changed line ranges since round 1's head, for enforcing no new blockers on unchanged code in rounds 2+. */
  private async changedSinceRound1Of(change: Change, patchId: string): Promise<Map<string, [number, number][]> | undefined> {
    const rounds = listRounds(this.db, change.changeId);
    if (rounds.length === 0) return undefined;
    const round1 = rounds[0]!;
    if (round1.patchId === patchId) return undefined;
    const key = `${change.changeId}\u0000${round1.headSha}\u0000${change.headSha}`;
    const cached = this.deltaRanges.get(key);
    if (cached !== undefined) return cached;
    try {
      // Compare each round's PR-vs-base diff so amends, force-pushes, rebases and reverted files are handled accurately.
      const pull = await this.train.github.pull(change.repo, change.prNumber);
      const baseSha = await this.train.github.branchSha(change.repo, pull.base.ref);
      const [beforeDiff, afterDiff] = await Promise.all([
        this.train.github.diff(change.repo, baseSha, round1.headSha),
        this.train.github.diff(change.repo, baseSha, change.headSha),
      ]);
      const ranges = changedLinesBetweenDiffs(beforeDiff, afterDiff);
      this.deltaRanges.set(key, ranges);
      return ranges;
    } catch {
      try {
        const diff = await this.train.github.diff(change.repo, round1.headSha, change.headSha);
        const ranges = parseDiffRanges(diff);
        this.deltaRanges.set(key, ranges);
        return ranges;
      } catch {
        return undefined;
      }
    }
  }

  /** Builds `MergeCouncilOptions` for `patchId`. */
  private mergeOptions(
    change: Change,
    patchId: string,
    verdicts: readonly LaneVerdict[],
    changedSinceRound1?: Map<string, [number, number][]>,
  ): MergeCouncilOptions {
    const stored = listRounds(this.db, change.changeId);
    const rebasedRow = this.rebased(change.changeId, patchId);
    const isCarried = rebasedRow !== undefined && carries(rebasedRow.outcome);
    const existingIdx = isCarried
      ? stored.findIndex((r) => r.headSha === rebasedRow.fromHead)
      : stored.findIndex((r) => r.patchId === patchId && r.headSha === change.headSha);
    const resolvedHere = this.resolvedOn(change.changeId, patchId, change.headSha);
    const round = existingIdx >= 0 ? stored[existingIdx]!.round : isCarried ? 1 : stored.length + 1;
    const prior = existingIdx >= 0 ? (resolvedHere ? stored : stored.slice(0, existingIdx)) : isCarried ? [] : stored;
    const earlierMustFixes = prior.at(-1)?.findings.filter((f) => f.bucket === "must") ?? [];
    const connected = this.connectedCompaniesFor(change, patchId, verdicts).length;
    return {
      round,
      connectedCompanies: connected,
      ...(round >= 2 && changedSinceRound1 !== undefined ? { changedSinceRound1 } : {}),
      ...(earlierMustFixes.length > 0 ? { earlierMustFixes } : {}),
    };
  }

  /** Reads all non-check verdicts bound to `patchId`, each tagged with company and model. */
  private boundVerdicts(changeId: string, patchId: string): LaneVerdict[] {
    const rows = this.db
      .query<{ task_id: string; lane: string | null; company: string | null; model: string | null; pr_head_sha: string; blocking: number }, [string, string]>(
        `SELECT DISTINCT t.task_id, t.lane, t.company, t.model, b.pr_head_sha, b.blocking
           FROM review_tasks t JOIN review_bindings b ON b.task_id = t.task_id
           WHERE t.change_id = ?1 AND b.patch_id = ?2
             AND t.role NOT IN ('resolved', 'superseded')
             AND COALESCE(t.lane, 'reviewer') != 'check'
           ORDER BY t.rowid`,
      )
      .all(changeId, patchId);
    // Exclude tasks spawned purely as proof breakers (tracked in review_checks.check_task).
    const proofTasks = new Set(
      this.db
        .query<{ check_task: string | null }, []>("SELECT check_task FROM review_checks WHERE check_task IS NOT NULL")
        .all()
        .flatMap((r) => (r.check_task ? [r.check_task] : [])),
    );
    const out: LaneVerdict[] = [];
    for (const r of rows) {
      if (proofTasks.has(r.task_id)) continue;
      // A carried approval binds `(task_id, sha2, patch2)` while `review_verdicts` is keyed by the original `sha1`;
      // fall back to the task's latest verdict when no row matches `pr_head_sha` directly.
      const vRow =
        this.db
          .query<{ data: string }, [string, string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 AND sha = ?2 ORDER BY n DESC LIMIT 1")
          .get(r.task_id, r.pr_head_sha) ??
        this.db
          .query<{ data: string }, [string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 ORDER BY n DESC LIMIT 1")
          .get(r.task_id);
      let v: ReviewVerdict | undefined;
      try {
        v = vRow ? (JSON.parse(vRow.data) as ReviewVerdict) : undefined;
      } catch {}
      const taskInfo = this.host.task(r.task_id);
      const model = v?.model ?? r.model ?? taskInfo?.model;
      const company = v?.company ?? parseCompany(r.company) ?? taskInfo?.company ?? (model ? companyOf(model) : undefined);
      let findings: ReviewFinding[] = [];
      if (Array.isArray(v?.findings)) findings = v.findings;
      else if ((v?.blocking ?? r.blocking) > 0) findings = [{ severity: "blocking", claim: oneLine(v?.summary ?? "", 1000) || "(no summary)" }];
      out.push({
        taskId: r.task_id,
        lane: parseLane(r.lane),
        ...(company !== undefined ? { company } : {}),
        ...(model !== undefined ? { model } : {}),
        findings,
        ...(Array.isArray(v?.resolved) && v.resolved.length > 0 ? { resolved: v.resolved } : {}),
      });
    }
    return out;
  }

  /** Reads all proof answers (`review_checks`) for tasks in `taskIds`. */
  private proofsOf(taskIds: readonly string[]): ProofAnswer[] {
    if (taskIds.length === 0) return [];
    const set = new Set(taskIds);
    return this.db
      .query<
        {
          task_id: string;
          n: number;
          kind: string | null;
          company: string | null;
          model: string | null;
          outcome: string | null;
          blocking: number | null;
          out_of_scope: number | null;
          duplicate_of: string | null;
          why: string | null;
          repro: string | null;
        },
        []
      >("SELECT task_id, n, kind, company, model, outcome, blocking, out_of_scope, duplicate_of, why, repro FROM review_checks")
      .all()
      .filter((r) => set.has(r.task_id))
      .map((r) => {
        let repro: Repro | undefined;
        if (r.repro) {
          try {
            repro = JSON.parse(r.repro) as Repro;
          } catch {}
        }
        const company = parseCompany(r.company);
        return {
          taskId: r.task_id,
          n: r.n,
          ...(r.kind === "breaker" || r.kind === "check" ? { kind: r.kind } : {}),
          ...(company !== undefined ? { company } : {}),
          ...(r.model !== null ? { model: r.model } : {}),
          ...(r.outcome === "upheld" || r.outcome === "refuted" ? { outcome: r.outcome } : {}),
          ...(r.blocking !== null ? { blocking: r.blocking !== 0 } : {}),
          ...(r.out_of_scope === 1 ? { outOfScope: true } : {}),
          ...(r.duplicate_of !== null ? { duplicateOf: r.duplicate_of } : {}),
          ...(r.why !== null ? { why: r.why } : {}),
          ...(repro !== undefined ? { repro } : {}),
        };
      });
  }

  /** Computes the current patch's `CouncilState` (using `panel.stateCouncil` when present, else built-in merge pass). */
  private councilState(change: Change, patchId: string, changedSinceRound1?: Map<string, [number, number][]>): CouncilState {
    const verdicts = this.boundVerdicts(change.changeId, patchId);
    const opts = this.mergeOptions(change, patchId, verdicts, changedSinceRound1);
    const fromPanel = this.panel.stateCouncil?.(change.changeId, patchId, opts);
    if (fromPanel !== undefined) return fromPanel;

    const proofs = this.proofsOf(verdicts.map((v) => v.taskId));
    const merged = mergeCouncil(verdicts, proofs, opts);
    const waitingProof = needsProof(merged).length > 0;
    const panelRow = this.panel.row(change.changeId, patchId);
    const legacyPanel = panelRow ? this.panel.state(change.changeId, patchId) : undefined;
    const reviewerBound = this.reviewerBoundRows(change.changeId, patchId).length > 0;
    const settled = reviewerBound && !waitingProof && (legacyPanel === undefined || legacyPanel.settled);
    const missing = legacyPanel?.missing ?? [];
    const complete = settled && missing.length === 0;

    // Build per-lane chips (one per distinct company/task on this patch, excluding breaker/check internal lanes).
    const lanes = this.buildLanes(change, patchId, verdicts, merged);
    const mode: "council" | "single" = panelRow !== undefined || lanes.length > 1 ? "council" : "single";
    return {
      mode,
      settled,
      complete,
      missing,
      lanes,
      merged,
      blocks: merged.some((m) => m.counts),
      ...(panelRow?.why !== undefined ? { why: panelRow.why } : {}),
      ...(panelRow?.note !== undefined ? { note: panelRow.note } : {}),
    };
  }

  /** Builds per-member lane chips for the PR's current patch (never listing internal breaker/check lanes). */
  private buildLanes(change: Change, patchId: string, verdicts: readonly LaneVerdict[], merged: readonly Merged[]): CouncilLaneStatus[] {
    const proofTasks = new Set(
      this.db
        .query<{ check_task: string | null }, []>("SELECT check_task FROM review_checks WHERE check_task IS NOT NULL")
        .all()
        .flatMap((r) => (r.check_task ? [r.check_task] : [])),
    );
    const rows = this.db
      .query<{ task_id: string; lane: string | null; company: string | null; model: string | null }, [string, string]>(
        `SELECT task_id, lane, company, model FROM review_tasks
           WHERE change_id = ?1 AND patch_id = ?2
             AND role IN ('reviewer', 'panel', 'panel_limited')
             AND COALESCE(lane, 'reviewer') NOT IN ('check', 'breaker')
           ORDER BY rowid`,
      )
      .all(change.changeId, patchId);

    const byKey = new Map<string, CouncilLaneStatus>();
    for (const r of rows) {
      if (proofTasks.has(r.task_id)) continue;
      const lane = parseLane(r.lane);
      const bound = verdicts.find((v) => v.taskId === r.task_id);
      const taskInfo = this.host.task(r.task_id);
      const model = bound?.model ?? r.model ?? taskInfo?.model ?? this.defaultModelId(change);
      const company = bound?.company ?? parseCompany(r.company) ?? taskInfo?.company ?? companyOf(model);
      const key = `${company}:${model}`;
      let verdict: "approved" | "blocked" | "reviewing" = "reviewing";
      if (bound) {
        const blocked = merged.some(
          (m) => m.bucket === "must" && (m.members.some((mem) => mem.taskId === r.task_id) || m.companies.includes(company)),
        );
        verdict = blocked ? "blocked" : "approved";
      }
      byKey.set(key, { lane, company, model, taskId: r.task_id, verdict });
    }
    return [...byKey.values()];
  }

  private defaultModelId(change: Change): string {
    const offered = this.host.offeredModels?.(change.projectRef, change.workstreamId);
    if (offered && offered.length > 0) {
      const companies = COMPANIES.filter((c) => offered.some((m) => m.company === c && m.fast !== true && m.refused === undefined));
      if (companies.length > 0) return autoModel(companies).model;
    }
    return "claude-opus-5-5";
  }

  /**
   * Spawns one proof task (breaker failing test or cross-company model check) for all single-company blockers waiting on
   * proof (`why === "checking"`). Used when `panel.advanceCouncil` is not yet provided.
   */
  private async ensureProofs(change: Change, patchId: string, merged: readonly Merged[]): Promise<boolean> {
    let settledAny = false;
    const set = this.train.prompts.current(change.projectRef);
    // Never a company whose lane on the patch was dropped as it couldn't run: its proof would wait on it as long.
    const out = droppedCompanies(this.db, change.changeId, patchId);
    const picked = chosenMembers(this.host.reviewModels?.(change.projectRef, change.workstreamId) ?? []).filter((m) => !out.has(m.company));

    const fresh: ReturnType<typeof needsProof> = [];
    for (const m of needsProof(merged)) {
      const existing = this.db
        .query<{ check_task: string | null; outcome: string | null }, [string, number]>(
          "SELECT check_task, outcome FROM review_checks WHERE task_id = ?1 AND n = ?2",
        )
        .get(m.taskId, m.n);
      if (existing) {
        if (existing.outcome === null && existing.check_task !== null && !this.live(existing.check_task) && !this.isBound(existing.check_task, patchId)) {
          const until = this.proofLimitUntil(existing.check_task);
          if (until !== undefined) {
            if (this.nowMs() < until) continue;
            this.db
              .query("DELETE FROM review_checks WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL AND check_task = ?3")
              .run(m.taskId, m.n, existing.check_task);
          } else {
            this.answerProof(m.taskId, m.n, "refuted", "its proof task ended without an answer");
            settledAny = true;
            continue;
          }
        } else {
          continue;
        }
      }
      fresh.push(m);
    }
    if (fresh.length === 0) return settledAny;
    if (picked.length === 0) {
      // No picked model is left to check them: they stand.
      for (const m of fresh) {
        this.db.query("INSERT OR IGNORE INTO review_checks (task_id, n) VALUES (?1, ?2)").run(m.taskId, m.n);
        this.answerProof(m.taskId, m.n, "upheld", UNCHECKED, { blocking: true });
      }
      return true;
    }

    const goal = this.host.workstreamGoal?.(change.workstreamId);
    for (const batch of planChecks(fresh, picked)) {
      const inserted: typeof batch.items = [];
      for (const item of batch.items) {
        const ok =
          this.db
            .query("INSERT OR IGNORE INTO review_checks (task_id, n, kind, company, model, check_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
            .run(item.taskId, item.n, batch.kind, batch.member.company, batch.member.model, item.checkId).changes === 1;
        if (ok) inserted.push(item);
      }
      if (inserted.length === 0) continue;

      const batchFindings = inserted.map((item) => ({ id: item.checkId, finding: item.finding }));
      const lane: Lane = batch.kind;
      const spawnModel = batch.member.model;
      const spawnCompany = batch.member.company;
      const title = checkBatchTitle(batch.kind, inserted.length, change.prNumber);
      const prompt =
        batch.kind === "check"
          ? [
              set.render("review.check", {
                prUrl: change.prUrl,
                repo: change.repo,
                prNumber: change.prNumber,
                headSha: change.headSha,
                finding: checkFindingsText(batchFindings),
              }),
              ...(goal !== undefined
                ? [`The order's goal (judge scope against this; real bugs outside it are outOfScope: true, not blockers): ${oneLine(goal, 600)}`]
                : []),
            ].join("\n\n")
          : [
              set.render("review.breaker", { prUrl: change.prUrl, repo: change.repo, prNumber: change.prNumber, headSha: change.headSha }),
              ...(goal !== undefined ? [`The order's goal: ${oneLine(goal, 600)}`] : []),
              `Focus on proving whether each of these single-reviewer findings is a real bug at this head by writing and running a failing test (\`repro\`). Finish with the \`report\` tool passing one entry per finding id in \`checks\` (\`id\`, \`verdict\`: \`"upheld"\` or \`"refuted"\`, \`blocking\`: true or false, \`evidence\`, \`repro\` when reproduced, \`duplicateOf\` when two findings are the same bug, and \`outOfScope: true\` if real but outside the brief's goal). A finding blocks only when reproduced with a failing test.\n\n${checkFindingsText(batchFindings)}`,
            ].join("\n\n");

      let task;
      try {
        task = await this.host.spawnReview({
          projectRef: change.projectRef,
          by: REVIEWS_BY,
          workstreamId: change.workstreamId,
          title,
          prompt,
          pr: change.prUrl,
          model: spawnModel,
          company: spawnCompany,
          lane,
        });
      } catch {
        for (const item of inserted) this.answerProof(item.taskId, item.n, "upheld", UNCHECKED, { blocking: true });
        settledAny = true;
        continue;
      }
      if (task.state === "failed" || task.taskId === "") {
        for (const item of inserted) this.answerProof(item.taskId, item.n, "upheld", UNCHECKED, { blocking: true });
        settledAny = true;
        continue;
      }
      const actualModel = task.model ?? spawnModel;
      const actualCompany = task.company ?? spawnCompany ?? (actualModel ? companyOf(actualModel) : undefined);
      this.db
        .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model, head_sha) VALUES (?1, ?2, 'panel', ?3, ?4, ?5, ?6, ?7)")
        .run(task.taskId, change.changeId, patchId, lane, actualCompany ?? null, actualModel ?? null, change.headSha);
      for (const item of inserted) {
        this.db
          .query("UPDATE review_checks SET check_task = ?3, kind = ?4, company = ?5, model = ?6 WHERE task_id = ?1 AND n = ?2")
          .run(item.taskId, item.n, task.taskId, batch.kind, actualCompany ?? null, actualModel ?? null);
      }
    }
    return settledAny;
  }

  private isBound(taskId: string, patchId: string): boolean {
    return this.db.query("SELECT 1 FROM review_bindings WHERE task_id = ?1 AND patch_id = ?2 LIMIT 1").get(taskId, patchId) !== null;
  }

  private proofLimitUntil(checkTask: string): number | undefined {
    const known = this.limitedUntil.get(checkTask);
    if (known !== undefined) return known;
    const role = this.db
      .query<{ role: string }, [string]>("SELECT role FROM review_tasks WHERE task_id = ?1")
      .get(checkTask)?.role;
    if (role === "panel_limited") return 0;
    const stop = limitStop(this.finalText(checkTask), this.nowMs());
    if (stop === undefined) return undefined;
    const until = stop.resetMs ?? 0;
    this.limitedUntil.set(checkTask, until);
    return until;
  }

  private answerProof(
    taskId: string,
    n: number,
    outcome: "upheld" | "refuted",
    why: string,
    extra?: { company?: AiCompany; model?: string; repro?: Repro; blocking?: boolean; outOfScope?: boolean; duplicateOf?: string },
  ): void {
    this.db
      .query(
        `UPDATE review_checks SET
           outcome = ?3,
           why = ?4,
           at_ms = ?5,
           company = COALESCE(?6, company),
           model = COALESCE(?7, model),
           repro = COALESCE(?8, repro),
           blocking = COALESCE(?9, blocking),
           out_of_scope = COALESCE(?10, out_of_scope),
           duplicate_of = COALESCE(?11, duplicate_of)
         WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL`,
      )
      .run(
        taskId,
        n,
        outcome,
        why,
        this.nowMs(),
        extra?.company ?? null,
        extra?.model ?? null,
        extra?.repro !== undefined ? JSON.stringify(extra.repro) : null,
        extra?.blocking !== undefined ? (extra.blocking ? 1 : 0) : null,
        extra?.outOfScope !== undefined ? (extra.outOfScope ? 1 : 0) : null,
        extra?.duplicateOf ?? null,
      );
  }

  private findingOf(taskId: string, n: number): ReviewFinding | undefined {
    const vRow = this.db
      .query<{ data: string }, [string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 ORDER BY n DESC LIMIT 1")
      .get(taskId);
    if (!vRow) return undefined;
    try {
      const parsed = JSON.parse(vRow.data) as ReviewVerdict;
      return Array.isArray(parsed.findings) ? parsed.findings[n - 1] : undefined;
    } catch {
      return undefined;
    }
  }

  /** Records a proof task's verdict (check or proof breaker) across every finding in its batch. Returns true if it was a proof task. */
  private recordProofVerdict(
    checkTaskId: string,
    sha: string,
    blocking: number,
    summary: string,
    company: AiCompany | undefined,
    model: string | undefined,
  ): boolean {
    const rows = this.db
      .query<{ task_id: string; n: number; kind: string | null; check_id: string | null }, [string]>(
        "SELECT task_id, n, kind, check_id FROM review_checks WHERE check_task = ?1 ORDER BY rowid",
      )
      .all(checkTaskId);
    if (rows.length === 0) return false;
    const vRow = this.db
      .query<{ data: string }, [string, string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 AND sha = ?2 ORDER BY n DESC LIMIT 1")
      .get(checkTaskId, sha);
    let parsed: ReviewVerdict | undefined;
    try {
      parsed = vRow ? (JSON.parse(vRow.data) as ReviewVerdict) : undefined;
    } catch {}
    const checks = Array.isArray(parsed?.checks) ? parsed.checks : undefined;
    const findings = Array.isArray(parsed?.findings) ? parsed.findings : undefined;
    const targets: CheckTarget[] = rows.map((r) => ({
      taskId: r.task_id,
      n: r.n,
      ...(r.kind === "breaker" || r.kind === "check" ? { kind: r.kind } : {}),
      ...(r.check_id !== null ? { checkId: r.check_id } : {}),
      ...(checks === undefined && rows.length > 1 ? { finding: this.findingOf(r.task_id, r.n) } : {}),
    }));
    const resolved = resolveCheckVerdicts(targets, {
      blocking,
      summary,
      ...(findings !== undefined ? { findings } : {}),
      ...(checks !== undefined ? { checks } : {}),
    });
    for (const ans of resolved) {
      this.answerProof(ans.taskId, ans.n, ans.outcome, ans.why, {
        company,
        model,
        blocking: ans.blocking,
        outOfScope: ans.outOfScope,
        ...(ans.duplicateOf !== undefined ? { duplicateOf: ans.duplicateOf } : {}),
        ...(ans.repro !== undefined ? { repro: ans.repro } : {}),
      });
    }
    return true;
  }

  /**
   * `ReviewGate.resolved`: the findings holding the patch, or the reviewers that ended without a verdict until it
   * stalled, count no more, and a new reviewer starts a full review. Never bypasses a `needs-you` hold (must use `review_choose`).
   */
  async resolved(change: Change): Promise<string | undefined> {
    return this.lock.run(async () => {
      const patchId = change.patchId;
      if (patchId === undefined) return undefined;
      if (getCouncil(this.db, change.changeId)?.needsYou !== undefined) return undefined;
      const findings = this.gateFor(change, patchId)[0].waitingForHead;
      const stalled =
        !findings &&
        !this.rounds(change.changeId, patchId).some(([t]) => this.live(t)) &&
        this.db.query("SELECT 1 FROM review_stalls WHERE change_id = ?1 AND patch_id = ?2").get(change.changeId, patchId) !== null;
      if (!findings && !stalled) {
        if (!(await this.panel.retryHeld(change, patchId))) return undefined;
        this.panelPosted.delete(`${change.changeId}\u0000${patchId}`);
        const still = this.panel.state(change.changeId, patchId)?.missing[0];
        return still === undefined ? RETRIED_LANE : heldLine(still.lane, still.why);
      }
      this.putPatch(change.changeId, change.headSha, patchId);
      this.clearBlocked(change.changeId, patchId);
      await this.spawnReviewer(change, patchId);
      return findings ? RESOLVED : RESTARTED;
    });
  }

  /** Marks prior review/panel tasks on `(changeId, patchId)` resolved so a fresh review can start for the current head. */
  private clearBlocked(changeId: string, patchId: string): void {
    this.train.records.db.transaction((c) => {
      c.query(
        `UPDATE review_tasks SET role = 'resolved' WHERE change_id = ?1 AND (
           (patch_id = ?2 AND role IN ('reviewer', 'tools_failed', 'limited'))
           OR task_id IN (SELECT task_id FROM review_bindings WHERE patch_id = ?2 AND blocking > 0))`,
      ).run(changeId, patchId);
      c.query("DELETE FROM review_stalls WHERE change_id = ?1 AND patch_id = ?2").run(changeId, patchId);
      c.query("DELETE FROM review_blocked WHERE change_id = ?1 AND patch_id = ?2").run(changeId, patchId);
    });
    this.panelPosted.delete(`${changeId}\u0000${patchId}`);
    this.panel.reset(changeId, patchId);
  }

  /** Whether every active bound verdict on `(changeId, patchId)` reviewed a different head than `headSha`. */
  private blockedOnOtherHead(changeId: string, patchId: string, headSha: string): boolean {
    const heads = this.db
      .query<{ pr_head_sha: string }, [string, string]>(
        `SELECT DISTINCT b.pr_head_sha
           FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND b.patch_id = ?2 AND t.role NOT IN ('resolved', 'superseded')`,
      )
      .all(changeId, patchId)
      .map((r) => r.pr_head_sha);
    return heads.length > 0 && heads.every((h) => h !== headSha);
  }

  private reviewerBoundRows(changeId: string, patchId: string) {
    return this.db
      .query<{ task_id: string; pr_head_sha: string; blocking: number; non_blocking: number }, [string, string]>(
        `SELECT b.task_id, b.pr_head_sha, b.blocking, b.non_blocking
           FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND b.patch_id = ?2 AND t.role != 'resolved'
             AND (t.lane IS NULL OR t.lane IN ('reviewer', 'claude', 'google', 'openai'))`,
      )
      .all(changeId, patchId);
  }

  /**
   * The gate for `patchId`: ready only once the council (or single reviewer + proof step) settled with 0 must-fixes
   * and no `needs-you` hold, or a person accepted open findings via "Merge as is".
   */
  private gateFor(change: Change, patchId: string): [{ ready: boolean; waitingForHead: boolean; why: string }, ChangeReview[]] {
    const rec = getCouncil(this.db, change.changeId);
    if (rec?.needsYou !== undefined) {
      return [{ ready: false, waitingForHead: true, why: `${ROUND_LIMIT_PREFIX}${rec.needsYou.why}` }, []];
    }
    if (rec?.choice?.choice === "merge" && rec.choice.isPerson && rec.choice.patchId === patchId) {
      const reviews: ChangeReview[] = [{ taskId: "merge-as-is", prHeadSha: change.headSha, patchId, blocking: 0, nonBlocking: 0 }];
      return [{ ready: true, waitingForHead: false, why: "approved via Merge as is by a person" }, reviews];
    }
    const rows = this.reviewerBoundRows(change.changeId, patchId);
    const shortPatch = patchId.slice(0, 12);
    if (rows.length === 0) {
      return [{ ready: false, waitingForHead: false, why: `waiting for a clean review of patch ${shortPatch}` }, []];
    }
    const state = this.councilState(change, patchId, this.cachedDeltaRanges(change, patchId));
    if (change.urgent === true && !state.blocks && !state.merged.some((m) => m.why === "checking") && rows.some((r) => r.blocking === 0)) {
      const cleanReviews: ChangeReview[] = rows
        .filter((r) => r.blocking === 0)
        .map((r) => ({
          taskId: r.task_id,
          prHeadSha: r.pr_head_sha,
          patchId,
          blocking: 0,
          nonBlocking: r.non_blocking,
        }));
      return [{ ready: true, waitingForHead: false, why: `urgent review approved patch ${shortPatch}` }, cleanReviews];
    }
    if (!state.settled) {
      return [{ ready: false, waitingForHead: false, why: "waiting for the review council" }, []];
    }
    if (state.blocks) {
      const mustCount = state.merged.filter((m) => m.counts).length;
      return [{ ready: false, waitingForHead: true, why: `${mustCount} must-fix finding${mustCount === 1 ? "" : "s"} holding patch ${shortPatch}; waiting for a new head` }, []];
    }
    if (!state.complete) {
      return [{ ready: false, waitingForHead: false, why: "waiting for a held review lane" }, []];
    }
    const cleanReviews: ChangeReview[] = rows.map((r) => ({
      taskId: r.task_id,
      prHeadSha: r.pr_head_sha,
      patchId,
      blocking: 0,
      nonBlocking: r.non_blocking,
    }));
    return [{ ready: true, waitingForHead: false, why: `review council approved patch ${shortPatch}` }, cleanReviews];
  }

  /**
   * Final pre-merge check: the Change's current patch still passes `gateFor`
   * (no open blocking findings, no unreported or still-running council lanes, and no pending proofs).
   */
  gateReady(change: Change): boolean {
    if (change.patchId === undefined) return false;
    return this.gateFor(change, change.patchId)[0].ready && !this.screens.failed(change);
  }

  /** Whether blocking findings (not a round-limit hold) currently hold `change`'s patch waiting for a new head. */
  blocked(change: Change): boolean {
    if (change.patchId === undefined) return false;
    if (getCouncil(this.db, change.changeId)?.needsYou !== undefined) return false;
    return this.gateFor(change, change.patchId)[0].waitingForHead;
  }

  private cachedDeltaRanges(change: Change, patchId: string): Map<string, [number, number][]> | undefined {
    const rounds = listRounds(this.db, change.changeId);
    if (rounds.length === 0 || rounds[0]!.patchId === patchId) return undefined;
    return this.deltaRanges.get(`${change.changeId}\u0000${rounds[0]!.headSha}\u0000${change.headSha}`);
  }

  /** Spawns the round's reviewer(s) for `patchId`. */
  private async spawnReviewer(change: Change, patchId: string): Promise<string | undefined> {
    const reviewedRow = this.db
      .query<{ pr_head_sha: string }, [string, string]>(
        `SELECT b.pr_head_sha FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND b.patch_id != ?2 AND (t.lane IS NULL OR t.lane IN ('reviewer', 'claude', 'google', 'openai'))
           ORDER BY b.rowid DESC LIMIT 1`,
      )
      .get(change.changeId, patchId);
    let pull: Pull | undefined;
    try {
      pull = await this.train.github.pull(change.repo, change.prNumber);
    } catch {
      pull = undefined;
    }
    const resolved = this.resolvedOn(change.changeId, patchId);
    const rebased = resolved ? undefined : this.rebased(change.changeId, patchId);
    const conflicts = rebased?.outcome.kind === "conflicts";

    const storedRounds = listRounds(this.db, change.changeId);
    const set = this.train.prompts.current(change.projectRef);
    const reviewed = resolved ? undefined : reviewedRow?.pr_head_sha;
    const goal = this.host.workstreamGoal?.(change.workstreamId);
    const priorMusts = storedRounds.at(-1)?.findings.filter((f) => f.bucket === "must") ?? [];
    const earlierMustText =
      priorMusts.length > 0
        ? priorMusts.map((f, i) => `${f.id ?? `M${i + 1}`}: ${where(f) ? `\`${where(f)}\`: ` : ""}${f.claim}`).join("\n")
        : undefined;
    const roundNum = storedRounds.find((r) => r.patchId === patchId && r.headSha === change.headSha)?.round ?? storedRounds.length + 1;
    const repros = conflicts ? [] : this.panel.reprosBefore(change.changeId, patchId);

    // If panel.ts implements the full council hook (`startCouncil`), delegate member spawning to it.
    if (!conflicts && this.panel.startCouncil !== undefined) {
      const changedSinceRound1 = roundNum >= 2 ? await this.changedSinceRound1Of(change, patchId) : undefined;
      const earlierMerged = priorMusts.map((f, i): Merged => ({
        id: `prev#${i + 1}`,
        mustFixId: f.id ?? `M${i + 1}`,
        taskId: "prev",
        n: i + 1,
        lane: "reviewer",
        finding: { severity: "blocking", claim: f.claim, ...(f.path ? { path: f.path } : {}), ...(f.line ? { line: f.line } : {}), ...(f.endLine ? { endLine: f.endLine } : {}), ...(f.repro ? { repro: f.repro } : {}) },
        foundBy: ["reviewer"],
        members: [],
        companies: [],
        bucket: "must",
        counts: true,
        why: "two",
      }));
      const prevPatchId = storedRounds.at(-1)?.patchId;
      const prevBlocked = prevPatchId ? blockedCompanies(this.councilState(change, prevPatchId).merged) : undefined;
      const started = await this.panel.startCouncil(change, patchId, {
        body: pull?.body,
        reviewedSha: reviewed,
        round: roundNum,
        goal,
        earlierMustFixes: earlierMerged,
        repros,
        changedSinceRound1,
        blockedCompanies: prevBlocked,
        fresh: resolved,
      });
      if (started) {
        setRound(this.db, change.changeId, roundNum, this.nowMs());
        this.refreshSnapshot(change, patchId, false);
        return "council";
      }
      // The patch's council is planned already (a lane held, dropped or ended): it goes on with the person's picks,
      // never a reviewer nobody picked.
      await this.advanceAndSettle(change, patchId);
      return "council";
    }

    const prompt =
      rebased?.outcome.kind === "conflicts"
        ? conflictsPrompt(set, change, { reviewedSha: rebased.fromHead, reviewedBase: rebased.fromBase, base: rebased.base, files: rebased.outcome.files })
        : [
            reviewPrompt(set, change, reviewed, pull?.body, this.train.records.revertIn(change.repo, change.prNumber), { goal, steps: this.host.workstreamSteps?.(change.workstreamId) ?? [], earlierMustFixes: earlierMustText }),
            ...(repros.length > 0 ? [Panel.reprosPrompt(set, repros)] : []),
          ].join("\n\n");
    let task;
    try {
      task = await this.host.spawnReview({
        projectRef: change.projectRef,
        by: REVIEWS_BY,
        workstreamId: change.workstreamId,
        title: reviewTitle(pull?.title, change.prNumber),
        prompt,
        pr: change.prUrl,
        // A re-review of a rebase whose only news is its conflicts is a routine job (tasks/ladder.ts).
        ...(conflicts ? { routine: true } : {}),
      });
    } catch (error) {
      const why = `could not spawn the reviewer: ${(error as Error).message}`;
      if (this.host.workstream(change.workstreamId)?.open === false) {
        await this.train.abandon(change, `${why} Enqueue it for an open workstream to land it.`);
      } else this.note(change.changeId, why);
      return undefined;
    }
    if (task.state === "failed") {
      this.note(change.changeId, `the reviewer ${task.taskId} failed to start: ${task.resultTail ?? ""}`);
      return undefined;
    }
    const model = task.model ?? this.defaultModelId(change);
    const company = task.company ?? companyOf(model);
    this.db
      .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, company, model, head_sha) VALUES (?1, ?2, 'reviewer', ?3, ?4, ?5, ?6)")
      .run(task.taskId, change.changeId, patchId, company, model, change.headSha);
    setRound(this.db, change.changeId, roundNum, this.nowMs());
    if (!conflicts) {
      try {
        await this.panel.start(change, patchId, pull?.body, reviewed);
      } catch (error) {
        this.note(change.changeId, `review council not started: ${(error as Error).message}; the reviewer reviews it alone`);
      }
    }
    this.refreshSnapshot(change, patchId, false);
    return task.taskId;
  }

  private async supersede(change: Change, patchId: string): Promise<void> {
    const stale = this.db
      .query<{ task_id: string }, [string, string]>(
        `SELECT task_id FROM review_tasks t WHERE change_id = ?1 AND patch_id != ?2 AND role IN ('reviewer', 'panel', 'panel_limited')
           AND NOT EXISTS (SELECT 1 FROM review_bindings b WHERE b.task_id = t.task_id)`,
      )
      .all(change.changeId, patchId)
      .map((r) => r.task_id);
    for (const taskId of stale) {
      this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE task_id = ?1").run(taskId);
      if (!this.live(taskId)) continue;
      const reason = `Superseded: ${change.repo}#${change.prNumber} has a new head ${short(change.headSha)}; its reviewer reviews that.`;
      try {
        await this.host.cancelTask(change.projectRef, REVIEWS_BY, taskId, reason);
      } catch (error) {
        console.warn(`reviews: superseded reviewer ${taskId} of ${change.changeId} not stopped: ${(error as Error).message}`);
      }
    }
  }

  private async classify(change: Change, patchId: string): Promise<Rebased | undefined> {
    const approved = this.db
      .query<{ task_id: string; pr_head_sha: string; patch_id: string }, [string, string]>(
        `SELECT b.task_id, b.pr_head_sha, b.patch_id FROM review_bindings b
           JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND b.patch_id != ?2 AND (t.lane IS NULL OR t.lane IN ('reviewer', 'claude', 'google', 'openai'))
           ORDER BY b.rowid DESC LIMIT 1`,
      )
      .get(change.changeId, patchId);
    if (!approved) return undefined;
    const fromTask = approved.task_id;
    const fromHead = approved.pr_head_sha;
    if (!this.gateFor(change, approved.patch_id)[0].ready) return undefined;
    const github = this.train.github;
    const repo = change.repo;
    const pull = await github.pull(repo, change.prNumber);
    const base = await github.branchSha(repo, pull.base.ref);
    const own = await github.range(repo, base, change.headSha);
    const rev = await github.range(repo, base, fromHead);
    if (!own || !rev || own.commits.length === 0) return undefined;
    const ownBase = own.base;
    const fromBase = rev.base;
    const rebased = (outcome: Rebase): Rebased => ({ fromTask, fromHead, fromBase, base: ownBase, outcome });
    const dropped = rev.commits.slice(0, Math.max(rev.commits.length - own.commits.length, 0));
    if (dropped.length > 0 && !(await onBase(github, repo, base, fromBase, dropped))) return rebased({ kind: "changed" });
    const below = dropped.at(-1) ?? fromBase;
    const approvedDiff = await github.diff(repo, below, fromHead);
    const now = await github.diff(repo, ownBase, change.headSha);
    const moved = await github.diff(repo, fromBase, ownBase);
    const outcome = await carryOutcome(compare(approvedDiff, now, moved), own.commits.length, rev.commits.length, dropped.length, async () =>
      (await github.patchIdFrom(repo, below, fromHead)) === patchId,
    );
    return rebased(outcome);
  }

  private rebased(changeId: string, patchId: string): Rebased | undefined {
    const row = this.db
      .query<{ from_task: string; from_head: string; from_base: string; base: string; outcome: string; files: string }, [string, string]>(
        "SELECT from_task, from_head, from_base, base, outcome, files FROM review_rebases WHERE change_id = ?1 AND patch_id = ?2",
      )
      .get(changeId, patchId);
    if (!row) return undefined;
    const outcome = outcomeOfRow(row.outcome, row.files);
    return { fromTask: row.from_task, fromHead: row.from_head, fromBase: row.from_base, base: row.base, outcome };
  }

  private async carried(change: Change, patchId: string): Promise<boolean> {
    if (this.rebased(change.changeId, patchId)) return false;
    let r: Rebased | undefined;
    try {
      r = await this.classify(change, patchId);
    } catch (error) {
      console.warn(`reviews: approval not carried to ${change.changeId}; reviewing: ${(error as Error).message}`);
      return false;
    }
    if (!r) return false;
    const files = filesOf(r.outcome);
    const carried = carries(r.outcome);
    const rr = r;
    this.train.records.db.transaction((c) => {
      c.query(
        `INSERT OR REPLACE INTO review_rebases (change_id, patch_id, head_sha, from_task, from_head, from_base, base, outcome, files)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      ).run(change.changeId, patchId, change.headSha, rr.fromTask, rr.fromHead, rr.fromBase, rr.base, rr.outcome.kind, files);
      if (carried) {
        c.query(
          `INSERT OR REPLACE INTO review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking)
             SELECT b.task_id, ?2, ?3, 0, b.non_blocking
               FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
               WHERE t.change_id = ?1 AND b.pr_head_sha = ?4
                 AND t.role NOT IN ('resolved', 'superseded')
                 AND COALESCE(t.lane, 'reviewer') != 'check'`,
        ).run(change.changeId, change.headSha, patchId, rr.fromHead);
      }
    });
    console.info(`reviews: a new patch of ${change.changeId} after ${r.fromTask}'s approved head ${r.fromHead}: ${r.outcome.kind}`);
    return carried;
  }

  async review(change: Change): Promise<Verdict> {
    return this.lock.run(async () => {
      let patchId = change.patchId;
      if (patchId === undefined) {
        try {
          patchId = await this.patchFor(change, change.headSha);
        } catch (error) {
          this.note(change.changeId, `reviews: ${(error as Error).message}`);
          return { kind: "pending" };
        }
      }
      this.putPatch(change.changeId, change.headSha, patchId);
      return this.round(change, patchId);
    });
  }

  private async round(change: Change, patchId: string): Promise<Verdict> {
    // Needs-you holds the PR like a person's hold: no new reviews start until `review_choose` is called.
    const councilRec = getCouncil(this.db, change.changeId);
    if (councilRec?.needsYou !== undefined) {
      const holdLine = `${ROUND_LIMIT_PREFIX}${councilRec.needsYou.why}`;
      const live = this.train.records.get(change.changeId);
      if (live && live.state === "reviewing" && live.lastError !== holdLine) {
        this.train.update(change.changeId, ["reviewing"], (c) => ({ ...c, lastError: holdLine }));
      }
      return { kind: "blocked" };
    }

    try {
      await this.screens.start(change, patchId);
    } catch (error) {
      console.warn(`reviews: check on screens of ${change.changeId} not started: ${(error as Error).message}`);
    }
    await this.supersede(change, patchId);
    await this.changedSinceRound1Of(change, patchId);
    const [before, reviews] = this.gateFor(change, patchId);
    if (before.ready) return this.unlessHeld(change, { kind: "ready", reviews });
    if (before.waitingForHead) {
      if (this.blockedOnOtherHead(change.changeId, patchId, change.headSha)) {
        this.clearBlocked(change.changeId, patchId);
        if (change.lastError?.startsWith(BLOCKED)) {
          this.train.update(change.changeId, ["reviewing"], (c) => {
            const { lastError: _, ...rest } = c;
            return rest;
          });
        }
        await this.spawnReviewer(change, patchId);
        return { kind: "pending" };
      }
      const awaitingNewHead =
        councilRec?.choice !== undefined &&
        councilRec.choice.patchId === patchId &&
        councilRec.choice.choice === "round";
      if (!awaitingNewHead) await this.advanceAndSettle(change, patchId);
      return { kind: "blocked" };
    }
    if (this.reviewerBoundRows(change.changeId, patchId).length > 0) {
      await this.advanceAndSettle(change, patchId);
      return { kind: "pending" };
    }
    const rounds = this.rounds(change.changeId, patchId);
    if (rounds.some(([t]) => this.live(t))) return { kind: "pending" };
    // Check if council member lanes (spawned via panel.startCouncil) are still running.
    if (this.panel.stateCouncil !== undefined) {
      const active = this.db
        .query<{ task_id: string }, [string, string]>(
          "SELECT task_id FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role IN ('panel', 'panel_limited')",
        )
        .all(change.changeId, patchId)
        .some((r) => this.live(r.task_id));
      if (active) {
        await this.advanceAndSettle(change, patchId);
        return { kind: "pending" };
      }
    }
    const lastRound = rounds.at(-1);
    if (!lastRound) {
      if (!this.resolvedOn(change.changeId, patchId) && (await this.carried(change, patchId))) {
        return this.unlessHeld(change, { kind: "ready", reviews: this.gateFor(change, patchId)[1] });
      }
      await this.spawnReviewer(change, patchId);
      return { kind: "pending" };
    }
    if (lastRound[1] === "limited") {
      await this.afterLimit(change, patchId, lastRound[0]);
      return { kind: "pending" };
    }
    if (lastRound[1] === "tools_failed") {
      const failed = rounds.filter(([, e]) => e === "tools_failed").length;
      await this.afterBroken(change, patchId, lastRound[0], failed);
      return { kind: "pending" };
    }
    const reviewers = rounds.filter(([, e]) => e === "reviewer").map(([t]) => t);
    const last = reviewers.at(-1) ?? lastRound[0];
    const tries = reviewers.length;
    if (await this.nudge(change, last)) return { kind: "pending" };
    if (tries > RETRIES) await this.stalled(change, patchId, last, tries);
    else {
      const next = await this.spawnReviewer(change, patchId);
      if (next !== undefined) {
        const tail = this.finalText(last);
        this.note(
          change.changeId,
          `verdict not recorded: the reviewer ${last} ended without one, saying "${oneLine(tail, 200)}"; ${next} reviews it again (retry ${tries} of ${RETRIES})`,
        );
        await this.host.wakeLead(change.projectRef, prReviewNotRecorded(change.changeId, change.prUrl, last, next, tail));
      }
    }
    return { kind: "pending" };
  }

  private async nudge(change: Change, last: string): Promise<boolean> {
    if (this.host.task(last)?.state !== "done") return false;
    const first = this.db.query("UPDATE review_tasks SET nudged = 1 WHERE task_id = ?1 AND nudged = 0").run(last).changes === 1;
    if (!first) return false;
    const text = unreportedMessage(this.train.prompts.forTask(change.projectRef, last), change, change.headSha);
    try {
      await this.host.messageTask(change.projectRef, REVIEWS_BY, last, text);
    } catch (error) {
      this.note(change.changeId, `verdict not recorded: asking the reviewer ${last} to finish failed: ${(error as Error).message}`);
      return false;
    }
    this.note(
      change.changeId,
      `verdict not recorded: the reviewer ${last} ended without one, saying "${oneLine(this.finalText(last), 200)}"; asked it once to finish and report`,
    );
    return true;
  }

  private async afterBroken(change: Change, patchId: string, last: string, failed: number): Promise<void> {
    const endedAt = this.brokenAt.get(last) ?? 0;
    const fixed = this.verdictAt > endedAt;
    const due = fixed || (failed < TOOLS_RETRIES && this.nowMs() - endedAt >= toolsWait(failed));
    if (!due) {
      if (failed >= TOOLS_RETRIES) await this.toolsStalled(change, patchId, last, failed);
      return;
    }
    const next = await this.spawnReviewer(change, patchId);
    if (next !== undefined) {
      const why = fixed ? "another review recorded a verdict since, so the tools work again" : "its wait is over";
      this.note(change.changeId, `${TOOLS_FAILED} for ${last}; ${why}: ${next} reviews it now`);
    }
  }

  private async afterLimit(change: Change, patchId: string, last: string): Promise<void> {
    if (this.nowMs() < (this.limitedUntil.get(last) ?? 0)) return;
    const next = await this.spawnReviewer(change, patchId);
    if (next !== undefined) this.note(change.changeId, `${LIMITED} for ${last}; it has reset: ${next} reviews it now`);
  }

  private async toolsStalled(change: Change, patchId: string, last: string, failed: number): Promise<void> {
    if (this.db.query("INSERT OR IGNORE INTO review_stalls (change_id, patch_id) VALUES (?1, ?2)").run(change.changeId, patchId).changes !== 1) return;
    this.note(
      change.changeId,
      `${TOOLS_FAILED}: ${failed} reviewers in a row, the last ${last}, couldn't use fleetd's tools; the next starts as soon as any review records a verdict; the lead was told`,
    );
    const text = `${failed} reviewers in a row, the last ${last}, couldn't use fleetd's tools to record a verdict ("${oneLine(this.finalText(last), 200)}"); the next starts as soon as any review records one`;
    await this.host.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text));
  }

  private finalText(task: string): string {
    return this.host.task(task)?.resultTail ?? "";
  }

  private async stalled(change: Change, patchId: string, last: string, tries: number): Promise<void> {
    if (this.db.query("INSERT OR IGNORE INTO review_stalls (change_id, patch_id) VALUES (?1, ?2)").run(change.changeId, patchId).changes !== 1) return;
    this.note(
      change.changeId,
      `verdict not recorded: the reviewer ${last} ended without one; ${tries} reviewers of patch ${short(patchId)} did, so no more start until a new head; the lead was told`,
    );
    await this.host.wakeLead(change.projectRef, prReviewStalled(change.changeId, change.prUrl, last, tries, this.finalText(last)));
  }

  async again(change: Change): Promise<Verdict> {
    return this.lock.run(async () => (change.patchId === undefined ? { kind: "pending" } : this.round(change, change.patchId)));
  }

  private async evaluate(changeId: string): Promise<void> {
    const change = this.train.records.get(changeId);
    if (!change || change.state !== "reviewing" || change.patchId === undefined) return;
    const [g, reviews] = this.gateFor(change, change.patchId);
    if (!g.ready || (await this.unlessHeld(change, { kind: "ready", reviews })).kind !== "ready") return;
    try {
      this.train.markReady(changeId, reviews);
    } catch (error) {
      console.warn(`reviews: mark ready of ${changeId} refused: ${(error as { message?: string }).message}`);
    }
  }

  private async onVerdict(data: Record<string, unknown>): Promise<void> {
    const taskId = typeof data.taskId === "string" ? data.taskId : "";
    const round = this.roundOf(taskId);
    if (!round || round.ignored) return;
    const change = this.train.records.get(round.changeId);
    if (!change) return;
    const sha = typeof data.prHeadSha === "string" ? data.prHeadSha : "";
    const blocking = typeof data.blocking === "number" ? data.blocking : 0;
    const nonBlocking = typeof data.nonBlocking === "number" ? data.nonBlocking : 0;
    const company = parseCompany(typeof data.company === "string" ? data.company : undefined) ?? round.company;
    const model = typeof data.model === "string" ? data.model : round.model;
    let patchId = await this.patchFor(change, sha);
    const carriedTo = this.train.records.db.transaction((c) => {
      c.query("INSERT OR REPLACE INTO review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking) VALUES (?1, ?2, ?3, ?4, ?5)").run(
        taskId,
        sha,
        patchId,
        blocking,
        nonBlocking,
      );
      c.query(
        `UPDATE review_bindings SET blocking = ?2, non_blocking = ?3 WHERE task_id = ?1 AND pr_head_sha IN
           (SELECT head_sha FROM review_rebases WHERE change_id = ?4 AND from_head = ?5 AND outcome = 'unchanged')`,
      ).run(taskId, blocking, nonBlocking, round.changeId, sha);
      const carriedRow = c
        .query<{ patch_id: string; head_sha: string }, [string, string, string]>(
          `SELECT patch_id, head_sha FROM review_rebases WHERE change_id = ?1 AND from_head = ?2 AND outcome = 'unchanged' AND patch_id = ?3`,
        )
        .get(round.changeId, sha, change.patchId ?? "");
      if (carriedRow) {
        c.query(
          "INSERT OR REPLACE INTO review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking) VALUES (?1, ?2, ?3, ?4, ?5)",
        ).run(taskId, carriedRow.head_sha, carriedRow.patch_id, blocking, nonBlocking);
      }
      return carriedRow?.patch_id;
    });
    this.verdictAt = this.nowMs();
    this.train.reviewRecorded();
    patchId = carriedTo ?? patchId;

    // Record proof task answers (cross-company check or breaker proof).
    const wasProof = this.recordProofVerdict(taskId, sha, blocking, this.summaryOf(taskId, sha), company, model);
    if (round.lane === "check" && !wasProof) this.panel.answered(taskId, blocking, this.summaryOf(taskId, sha));

    // A late or updated blocking verdict after settling re-opens the council and pulls any unmerged Change
    // (including ready, rebasing, ci, merging, and ci_failed) back to reviewing with its stale clean review cleared.
    let current = this.train.records.get(round.changeId) ?? change;
    if (blocking > 0 && current.patchId === patchId) {
      const postKey = `${current.changeId}\u0000${patchId}`;
      const postReviewState = ["ready", "rebasing", "ci", "merging", "ci_failed"].includes(current.state);
      const wasSettled = this.panelPosted.has(postKey) || postReviewState || current.reviews.some((r) => r.patchId === patchId);
      if (wasSettled && !this.gateFor(current, patchId)[0].ready) {
        this.panelPosted.delete(postKey);
        if (postReviewState) {
          current = this.train.pullBackToReview(current.changeId, patchId) ?? current;
        }
      }
    }

    await this.advanceAndSettle(current, patchId);
  }

  /** Advances proof lanes / council retries, then settles the patch once every lane and proof has answered. */
  private async advanceAndSettle(change: Change, patchId: string): Promise<void> {
    if (getCouncil(this.db, change.changeId)?.needsYou !== undefined) return;
    const changedSinceRound1 = await this.changedSinceRound1Of(change, patchId);
    const verdicts = this.boundVerdicts(change.changeId, patchId);
    const opts = this.mergeOptions(change, patchId, verdicts, changedSinceRound1);

    if (this.panel.advanceCouncil !== undefined) {
      await this.panel.advanceCouncil(change, patchId, opts);
    } else {
      // Spawn proof tasks (breaker or cross-company check) for single-company blockers BEFORE legacy panel.advance.
      const preState = this.councilState(change, patchId, changedSinceRound1);
      await this.ensureProofs(change, patchId, preState.merged);
      if (this.panel.row(change.changeId, patchId)) {
        await this.panel.advance(change, patchId);
      }
    }
    await this.settleCouncil(change, patchId, changedSinceRound1);
  }

  /**
   * Settles the patch once every lane reported (or is held) and every proof answered:
   * - stores the settled round in `review_rounds`
   * - sends new follow-ups to the bot's lead as tasks to start
   * - posts the full review comment on GitHub (where notes live)
   * - enforces repeat-must-fix-twice and round limit (entering `needs-you` when hit)
   * - sends ONLY Must-fix findings to the writer (never notes or follow-ups)
   * - marks ready when 0 must-fixes remain.
   */
  private async settleCouncil(change: Change, patchId: string, changedSinceRound1?: Map<string, [number, number][]>): Promise<void> {
    const now = this.train.records.get(change.changeId) ?? change;
    const parked = now.state === "needs_rebase" && now.patchId === undefined && now.headSha === change.headSha;
    if (!parked && now.patchId !== patchId) return;

    const state = this.councilState(now, patchId, changedSinceRound1);
    if (!state.settled) {
      this.refreshSnapshot(now, patchId, false, state);
      return;
    }

    const diffSize = await this.diffSizeOf(now);
    const storedFindings = state.merged.map(toStoredFinding);
    const reviewedHead = this.reviewerBoundRows(now.changeId, patchId).at(-1)?.pr_head_sha ?? now.headSha;
    const settledRound =
      state.complete || state.blocks
        ? putRound(this.db, now.changeId, patchId, reviewedHead, diffSize, storedFindings, this.nowMs())
        : undefined;

    // 1. Follow-ups go to the bot's lead as tasks to start (deduplicated per Change).
    const newFollowups = this.collectNewFollowups(now.changeId, followupsOf(state.merged));
    if (newFollowups.length > 0) {
      const lines = newFollowups.map((f) => `- start a task: ${f.title}${f.at ? ` (\`${f.at}\`)` : ""} — ${f.claim}`).join("\n");
      const text = `review follow-up${newFollowups.length === 1 ? "" : "s"} (PR continues):\n${lines}`;
      try {
        await this.host.wakeLead(now.projectRef, prNote(now.changeId, now.prUrl, text));
      } catch (error) {
        console.warn(`reviews: follow-ups for ${now.changeId} not sent to lead: ${(error as Error).message}`);
      }
    }

    // 2. Post full verdict (including notes & follow-ups) on GitHub comment once per patch.
    const mustFixes = state.merged.filter((m) => m.bucket === "must");
    const nonBlockingCount = state.merged.length - mustFixes.length;
    const postKey = `${now.changeId}\u0000${patchId}`;
    if (!this.panelPosted.has(postKey)) {
      this.panelPosted.add(postKey);
      const commentBody = this.buildGitHubSummary(now, patchId, state);
      this.postText(now, reviewedHead, mustFixes.length, nonBlockingCount, commentBody);
    }

    // 3. Clean (0 must-fixes): save approved snapshot and mark ready (only when complete — no held missing lane).
    if (mustFixes.length === 0) {
      this.refreshSnapshot(now, patchId, state.complete, state);
      if (state.complete) await this.evaluate(now.changeId);
      return;
    }

    // 4. Blocked (1+ must-fixes): check round limit BEFORE sending back to the writer!
    const councilRec = getCouncil(this.db, now.changeId);
    const roundsLimit = MAX_ROUNDS + (councilRec?.extraRounds ?? 0);
    const allRounds = listRounds(this.db, now.changeId);
    const thisRoundNum = settledRound?.round ?? allRounds.length;

    if (!parked && thisRoundNum >= roundsLimit) {
      const why = `${mustFixes.length} must-fix ${mustFixes.length === 1 ? "finding is" : "findings are"} still open after ${roundsLimit} rounds.`;
      await this.enterNeedsYou(now, patchId, why, state);
      return;
    }

    // Head already moved past the reviewed head (same patch id) while the review was in flight: kick the train so
    // `again()` starts a fresh review of `now.headSha` rather than sending stale findings to the writer.
    if (!parked && this.blockedOnOtherHead(now.changeId, patchId, now.headSha)) {
      this.train.kick(now.repo);
      return;
    }

    // 5. Under limits: send ONLY Must-fix findings to the writer (once per blocked patch, never notes or follow-ups).
    this.refreshSnapshot(now, patchId, true, state);
    if (!parked) {
      const fresh = this.db
        .query("INSERT OR IGNORE INTO review_blocked (change_id, patch_id, at_ms) VALUES (?1, ?2, ?3)")
        .run(now.changeId, patchId, this.nowMs()).changes === 1;
      if (!fresh) return;
    }
    const writerItems = forWriter(state.merged);
    const mustText = listText(
      writerItems.map((w) => w.finding),
      (f) => writerItems.find((w) => w.finding === f)?.by,
    );
    const waiting = `${BLOCKED}review found ${mustFixes.length} must-fix at ${short(now.headSha)}`;
    const note = (text: string) => (parked ? console.warn(`reviews: findings on parked ${now.changeId}: ${text}`) : this.note(now.changeId, text));
    const author = now.taskId;
    if (author === undefined) return note(`${waiting}; no author task to send them to`);
    if (!parked) this.note(now.changeId, `${waiting}; sent to ${author}`);
    const message = findingsMessage(this.train.prompts.forTask(now.projectRef, author), now, {
      taskId: mustFixes[0]?.taskId ?? "",
      prHeadSha: now.headSha,
      blocking: mustFixes.length,
      nonBlocking: 0,
      summary: `${mustText}\n\n\`review_read\` reads these findings again, whole.`,
    });
    const failed = await tellWriter(this.train, now, author, message, REVIEWS_BY);
    if (failed !== undefined) note(`${waiting}; sending them to ${author} failed: ${failed}`);
  }

  private collectNewFollowups(changeId: string, items: readonly Merged[]): { title: string; at?: string; claim: string }[] {
    const out: { title: string; at?: string; claim: string }[] = [];
    for (const m of items) {
      const fp = findingFingerprint(m.finding);
      const title = followupTitle(m.finding.claim);
      if (recordFollowup(this.db, changeId, fp, title, this.nowMs())) {
        out.push({ title, at: where(m.finding), claim: oneLine(m.finding.claim, 300) });
      }
    }
    return out;
  }

  private buildGitHubSummary(change: Change, patchId: string, state: CouncilState): string {
    const parts: string[] = [];
    const row = this.panel.row(change.changeId, patchId);
    const councilRow = this.panel.councilRow(change.changeId, patchId);
    if (councilRow && councilRow.mode === "council") {
      const missingLanes = new Set(state.missing.map((m) => m.lane));
      const reported = councilRow.lanes.filter((l) => !missingLanes.has(l)).map((l) => LANE_WORDS[l] ?? l);
      const unrun = state.missing.map((m) => {
        const w = LANE_WORDS[m.lane] ?? m.lane;
        const cap = w[0] ? w[0].toUpperCase() + w.slice(1) : w;
        return `${cap} didn't report (${m.why}): this PR doesn't merge until it does.`;
      });
      parts.push([`Review council (${reported.join(", ")}), as ${councilRow.why}${councilRow.note ? `. ${councilRow.note}` : ""}.`, ...unrun].join(" "));
    } else if (row) {
      const legacyMissing = state.missing.filter((m): m is { lane: "breaker" | "second"; why: string } => m.lane === "breaker" || m.lane === "second");
      parts.push(panelHead(row.lanes, legacyMissing, row.why, row.note));
    }
    const must = state.merged.filter((m) => m.bucket === "must");
    const fu = followupsOf(state.merged);
    const notes = notesOf(state.merged);
    if (must.length > 0) {
      parts.push(`Must fix:\n${must.map((m, i) => findingText(m.finding, i + 1, attributionOf(m))).join("\n")}`);
    }
    if (fu.length > 0) {
      parts.push(`Follow-up (filed as tasks):\n${fu.map((m) => findingText(m.finding, undefined, attributionOf(m))).join("\n")}`);
    }
    if (notes.length > 0) {
      parts.push(`Notes:\n${notes.map((m) => findingText(m.finding, undefined, attributionOf(m))).join("\n")}`);
    }
    return parts.join("\n\n") || "No blocking findings.";
  }

  /** Rebuilds and stores the `PrCouncil` snapshot for `change`. */
  private refreshSnapshot(change: Change, patchId: string, settled: boolean, state?: CouncilState): PrCouncil {
    const rec = getCouncil(this.db, change.changeId);
    const rounds = listRounds(this.db, change.changeId);
    const followups = listFollowups(this.db, change.changeId);
    const commentUrl = reviewCommentUrl(this.db, change.repo, change.prNumber, prKey(change.prUrl));
    const liveState = state ?? this.councilState(change, patchId, this.cachedDeltaRanges(change, patchId));
    const mergedAsIs = rec?.choice?.choice === "merge" && rec.choice.isPerson;
    const visibleLanes = liveState.lanes
      .filter((l) => l.lane !== "breaker" && l.lane !== "check")
      .map((l) => ({ company: l.company, model: l.model, verdict: l.verdict }));
    const liveFindings = settled ? undefined : assignMustFixIds(liveState.merged.map(toStoredFinding), rounds);
    const council = buildCouncil({
      round: Math.max(rec?.round ?? 1, rounds.length, 1),
      extraRounds: rec?.extraRounds ?? 0,
      lanes: visibleLanes,
      rounds,
      ...(liveFindings !== undefined ? { currentFindings: liveFindings } : {}),
      settled,
      mergedAsIs,
      ...(rec?.needsYou !== undefined ? { needsYou: rec.needsYou } : {}),
      followups,
      ...(commentUrl !== undefined ? { commentUrl } : {}),
      repo: change.repo,
      headSha: change.headSha,
    });
    setSnapshot(this.db, change.changeId, council, this.nowMs());
    return council;
  }

  /**
   * Stops the review at the round limit: holds the PR, updates the `PrCouncil` snapshot,
   * and wakes the bot's lead (never posts a chat line to the person).
   */
  private async enterNeedsYou(
    change: Change,
    patchId: string,
    why: string,
    state?: CouncilState,
  ): Promise<void> {
    const existing = getCouncil(this.db, change.changeId)?.needsYou;
    if (existing !== undefined && existing.patchId === patchId) return;
    setNeedsYou(
      this.db,
      change.changeId,
      { limit: "rounds", why, patchId, headSha: change.headSha, atMs: this.nowMs(), leadAsked: true },
      this.nowMs(),
    );
    const council = this.refreshSnapshot(change, patchId, true, state);
    const hold = `${ROUND_LIMIT_PREFIX}${why}`;
    this.train.update(change.changeId, ["reviewing"], (c) => ({ ...c, lastError: hold }));

    const copy = limitCopy("rounds", {
      rounds: council.rounds,
      openMust: council.findings.filter((f) => f.bucket === "must" && f.state === "open").length,
      customWhy: why,
    });
    const leadText = `${copy.line} ${copy.ask.why} You may split the leftover into its own PR or grant one more round with \`review_choose\` (\`round\`; \`merge\` is person-only).`;
    try {
      await this.host.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, leadText));
    } catch (error) {
      console.warn(`reviews: lead not woken for round limit on ${change.changeId}: ${(error as Error).message}`);
    }
  }

  /**
   * Executes a `review_choose` choice (`round`, or person-only `merge`) on a PR stopped at the round limit,
   * or allows a person to override a lead's earlier choice while the PR is still open.
   */
  async choose(
    repo: string,
    prNumber: number,
    choice: "round" | "merge",
    actor: { by: string; isPerson: boolean },
  ): Promise<PrCouncil> {
    return this.lock.run(async () => {
      if (choice === "merge" && !actor.isPerson) {
        throw new ToolError("forbidden", "Only a person may choose Merge as is.", "Ask the person to choose Merge as is on the PR, or pick round.");
      }
      const change = this.train.records.openFor(repo, prNumber);
      if (!change) {
        throw new ToolError("not_found", `No open PR ${repo}#${prNumber} on the merge train.`, "pr_list shows the bot's open PRs.");
      }
      const rec = getCouncil(this.db, change.changeId);
      const isOverride = rec?.needsYou === undefined && actor.isPerson && rec?.choice !== undefined && !rec.choice.isPerson;
      if (rec?.needsYou === undefined && !isOverride) {
        throw new ToolError("invalid", `${repo}#${prNumber} isn't waiting on a review choice.`, "Only a PR stopped at a review limit takes review_choose.");
      }
      const patchId = change.patchId ?? rec?.needsYou?.patchId ?? "";

      recordChoice(this.db, change.changeId, {
        choice,
        by: actor.by,
        isPerson: actor.isPerson,
        patchId,
        atMs: this.nowMs(),
      });

      this.host.appendEvent(change.projectRef, "review.choice", `${change.changeId} review choice: ${choice} by ${actor.by}`, {
        changeId: change.changeId,
        workstreamId: change.workstreamId,
        repo: change.repo,
        prNumber: change.prNumber,
        choice,
        by: actor.by,
        isPerson: actor.isPerson,
        override: isOverride,
      });

      // Cancel any running reviewers if a person is overriding a lead's choice mid-flight.
      if (isOverride) await this.cancelActiveReviewers(change, `Overridden by ${actor.by} (${choice})`);

      if (choice === "merge") {
        // Turn every open must-fix into a follow-up task via the lead, then let the PR merge!
        const latestRound = listRounds(this.db, change.changeId).at(-1);
        const openMusts = latestRound?.findings.filter((f) => f.bucket === "must") ?? [];
        const newFollowups: { title: string; at?: string; claim: string }[] = [];
        for (const f of openMusts) {
          const fp = findingFingerprint(f);
          const title = followupTitle(f.claim);
          if (recordFollowup(this.db, change.changeId, fp, title, this.nowMs())) {
            newFollowups.push({ title, at: where(f), claim: oneLine(f.claim, 300) });
          }
        }
        if (newFollowups.length > 0) {
          const lines = newFollowups.map((f) => `- start a task: ${f.title}${f.at ? ` (\`${f.at}\`)` : ""} — ${f.claim}`).join("\n");
          try {
            await this.host.wakeLead(
              change.projectRef,
              prNote(change.changeId, change.prUrl, `${actor.by} chose Merge as is; open must-fix became follow-up:\n${lines}`),
            );
          } catch (error) {
            console.warn(`reviews: merge-as-is follow-ups for ${change.changeId} not sent to lead: ${(error as Error).message}`);
          }
        }
        // Clear the needs-you hold note and mark the PR ready to merge!
        this.train.update(change.changeId, ["reviewing"], (c) => {
          const { lastError: _, ...rest } = c;
          return rest;
        });
        const council = this.refreshSnapshot(change, patchId, true);
        await this.evaluate(change.changeId);
        this.train.kick(change.repo);
        return council;
      }

      // choice === "round" ("One more round"):
      this.train.update(change.changeId, ["reviewing"], (c) => ({
        ...c,
        lastError: `${BLOCKED}one more round granted by ${actor.by}`,
      }));

      // Send open must-fixes back to the writer for one more fix round.
      const latestRound = listRounds(this.db, change.changeId).at(-1);
      const openMusts = latestRound?.findings.filter((f) => f.bucket === "must") ?? [];
      const mustLines = openMusts.map((f, i) => `${i + 1}. ${where(f) ? `\`${where(f)}\`: ` : ""}${f.claim} (${f.by})`).join("\n");
      const author = change.taskId;
      if (author !== undefined && openMusts.length > 0) {
        const msg = fixYourPr(
          this.train.prompts.forTask(change.projectRef, author),
          change,
          `${actor.by} granted one more review round (${openMusts.length} must-fix remaining)`,
          `${mustLines}\n\nThis is the extra round; the limit will hit again after it.`,
        );
        await tellWriter(this.train, change, author, msg, REVIEWS_BY);
      } else if (patchId !== "" && this.reviewerBoundRows(change.changeId, patchId).length === 0) {
        await this.spawnReviewer(change, patchId);
      }
      // Stay in "reviewing" until the extra round's review reports and settles (never "approved").
      return this.refreshSnapshot(change, patchId, false);
    });
  }

  private async cancelActiveReviewers(change: Change, reason: string): Promise<void> {
    const active = this.db
      .query<{ task_id: string }, [string]>(
        "SELECT task_id FROM review_tasks WHERE change_id = ?1 AND role IN ('reviewer', 'panel', 'panel_limited')",
      )
      .all(change.changeId)
      .map((r) => r.task_id);
    for (const taskId of active) {
      this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE task_id = ?1").run(taskId);
      if (!this.live(taskId)) continue;
      try {
        await this.host.cancelTask(change.projectRef, REVIEWS_BY, taskId, reason);
      } catch {}
    }
  }

  private postText(change: Change, sha: string, blocking: number, nonBlocking: number, summary: string): void {
    this.posting = this.posting.then(async () => {
      try {
        await postVerdict(this.train.github, this.db, change, { sha, blocking, nonBlocking, summary });
      } catch (error) {
        console.warn(`reviews: the verdict at ${short(sha)} not posted on ${change.prUrl}: ${(error as Error).message}`);
      }
    });
  }

  posted(): Promise<void> {
    return this.posting;
  }

  private summaryOf(taskId: string, sha: string): string {
    const row = this.db
      .query<{ data: string }, [string, string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 AND sha = ?2 ORDER BY n DESC LIMIT 1")
      .get(taskId, sha);
    try {
      const v = row ? (JSON.parse(row.data) as { summary?: unknown }) : undefined;
      if (typeof v?.summary === "string") return v.summary;
    } catch {}
    return "(the verdict had no summary)";
  }

  private async onTaskEnded(event: EventView): Promise<void> {
    const taskId = typeof (event.data as { taskId?: unknown })?.taskId === "string" ? (event.data as { taskId: string }).taskId : "";
    const round = this.roundOf(taskId);
    if (!round) return;
    const bound = this.db.query("SELECT 1 FROM review_bindings WHERE task_id = ?1 LIMIT 1").get(taskId) !== null;

    // If a proof task (breaker or check) ended without reporting a verdict:
    // - when stopped by a usage or rate limit, keep findings unresolved and retry after the reset (never drop must-fixes)
    // - otherwise refute every unanswered finding in its batch so the round settles.
    const proofRows = this.db
      .query<{ task_id: string; n: number; outcome: string | null }, [string]>(
        "SELECT task_id, n, outcome FROM review_checks WHERE check_task = ?1",
      )
      .all(taskId);
    if (proofRows.length > 0) {
      const change = this.train.records.get(round.changeId);
      if (!bound) {
        const limit = limitStop(this.finalText(taskId), this.nowMs());
        if (limit) {
          if (change) {
            this.panel.ended(change, round.patchId, taskId, round.lane, limit);
          } else {
            this.db.query("UPDATE review_tasks SET role = 'panel_limited' WHERE task_id = ?1 AND role = 'panel'").run(taskId);
          }
          const limited = this.db
            .query<{ c: number }, [string, string, string]>(
              "SELECT COUNT(*) AS c FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'panel_limited' AND lane = ?3",
            )
            .get(round.changeId, round.patchId, round.lane)?.c ?? 1;
          this.limitedUntil.set(taskId, limit.resetMs ?? this.nowMs() + checkAfterMs(Math.max(limited - 1, 0)));
        } else if (this.host.task(taskId)?.state === "cancelled" || providerUnavailable(this.finalText(taskId))) {
          // A proof that couldn't run (stopped, or its sign-in gone) refutes nothing: its company is out of the patch, and
          // another picked model proves its findings, or they stand.
          const company = round.company ?? (round.model ? companyOf(round.model) : undefined);
          if (company !== undefined) markOut(this.db, round.changeId, round.patchId, company);
          this.db.query("DELETE FROM review_checks WHERE check_task = ?1 AND outcome IS NULL").run(taskId);
          this.note(round.changeId, `review: the check ${taskId} couldn't run, so another picked model checks its findings, or they stand`);
        } else {
          for (const proofRow of proofRows) {
            if (proofRow.outcome === null) this.answerProof(proofRow.task_id, proofRow.n, "refuted", "its proof check ended without an answer");
          }
        }
      }
      if (change && change.patchId === round.patchId) await this.advanceAndSettle(change, round.patchId);
      return;
    }

    // A council's own reviewer goes on through its council: a limit or a stop moves it to the next pick, never to a
    // reviewer nobody picked.
    if (round.lane !== "reviewer" || round.council) return this.panelTaskEnded(round, taskId, bound);
    await this.evaluate(round.changeId);
    if (bound || round.ignored) return;
    const how = event.eventType.startsWith("task.") ? event.eventType.slice(5) : event.eventType;
    const tail = this.finalText(taskId);
    const limit = limitStop(tail, this.nowMs());
    const broken = !limit && toolsFailed(tail);
    if (limit) {
      this.db.query("UPDATE review_tasks SET role = 'limited' WHERE task_id = ?1").run(taskId);
      const limited = this.rounds(round.changeId, round.patchId).filter(([, e]) => e === "limited").length;
      const at = limit.resetMs ?? this.nowMs() + checkAfterMs(limited - 1);
      this.limitedUntil.set(taskId, at);
      this.note(round.changeId, `${LIMITED}: the reviewer ${taskId} was stopped by a usage or rate limit; a new reviewer starts at ${isoMs(at)}`);
    } else if (broken) {
      this.db.query("UPDATE review_tasks SET role = 'tools_failed' WHERE task_id = ?1").run(taskId);
      this.brokenAt.set(taskId, this.nowMs());
      const failed = this.rounds(round.changeId, round.patchId).filter(([, e]) => e === "tools_failed").length;
      this.note(
        round.changeId,
        `${TOOLS_FAILED}: the reviewer ${taskId} couldn't use fleetd's tools to record its verdict, saying "${oneLine(tail, 200)}"; a new reviewer starts within ${Math.ceil(toolsWait(failed) / 60_000)} min, or as soon as another review records a verdict`,
      );
    } else this.note(round.changeId, `verdict not recorded: the reviewer ${taskId} ended (${how}) without one`);
    const change = this.train.records.get(round.changeId);
    if (!change || !["reviewing", "rebasing", "ci", "merging"].includes(change.state) || change.patchId !== round.patchId) return;
    const key = `${round.changeId}\u0000${round.patchId}`;
    if (broken && !this.toldBroken.has(key)) {
      this.toldBroken.add(key);
      const text = `its reviewer ${taskId} couldn't use fleetd's tools to record a verdict ("${oneLine(tail, 200)}"); fleetd starts a new one by itself, and once the tools work it reviews again at once`;
      await this.host.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text));
    }
    if ((await this.round(change, round.patchId)).kind === "ready") await this.evaluate(round.changeId);
  }

  private async panelTaskEnded(round: Round, taskId: string, bound: boolean): Promise<void> {
    const change = this.train.records.get(round.changeId);
    if (!change || change.patchId !== round.patchId) return;
    if (!bound && !round.ignored) this.panel.ended(change, round.patchId, taskId, round.lane, limitStop(this.finalText(taskId), this.nowMs()));
    await this.advanceAndSettle(change, round.patchId);
  }

  async handle(event: EventView): Promise<void> {
    await this.lock.run(async () => {
      const taskId = (event.data as { taskId?: unknown } | undefined)?.taskId;
      if (typeof taskId === "string" && this.screens.owns(taskId)) {
        try {
          const changeId = await this.screens.ran(taskId, event.eventType !== "review.verdict");
          if (changeId !== undefined) await this.evaluate(changeId);
        } catch (error) {
          console.warn(`reviews: check on screens ${taskId} not read: ${(error as Error).message}`);
        }
        return;
      }
      if (event.eventType === "review.verdict") {
        try {
          await this.onVerdict((event.data ?? {}) as Record<string, unknown>);
        } catch (error) {
          console.warn(`reviews: verdict ${event.seq} not bound: ${(error as Error).message}`);
        }
      } else await this.onTaskEnded(event);
    });
  }

  rereview(change: Change): boolean {
    const patchId = change.patchId;
    if (patchId === undefined || this.people.open(change.prUrl).length > 0) return false;
    if (getCouncil(this.db, change.changeId)?.needsYou !== undefined) return false;
    return !this.gateFor(change, patchId)[0].waitingForHead && this.reviewers(change.changeId, patchId).some((t) => this.live(t));
  }
}

async function onBase(github: TrainGitHub, repo: string, base: string, from: string, dropped: string[]): Promise<boolean> {
  const last = dropped.at(-1);
  if (last === undefined) return true;
  const missing = await github.range(repo, base, last);
  if (missing && missing.commits.length === 0) return true;
  const landed = await github.range(repo, from, base);
  if (!landed || landed.commits.length === 0 || landed.commits.length > LANDED_MAX) return false;
  const patches = new Set<string>();
  for (const sha of landed.commits) {
    try {
      patches.add(await github.commitPatchId(repo, sha));
    } catch {}
  }
  if (patches.has(await github.patchIdFrom(repo, from, last))) return true;
  for (const sha of dropped) if (!patches.has(await github.commitPatchId(repo, sha))) return false;
  return true;
}

/** The train with its review gate: the gate holds the train, so it can mark Changes ready. */
export function withReviews(train: Train, host: TrainHost): Reviews {
  const reviews = new Reviews(host, train);
  train.gate = reviews;
  return reviews;
}

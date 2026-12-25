// The train owns merge authority. A lead assigns a roster; only its independent verdicts settle a round.
import type { Database } from "bun:sqlite";
import type { Change, ChangeReview, PrCouncil, ProjectRef, ReviewAmendInput, ReviewAssignment } from "../../shared/contracts.ts";
import { companyOf, autoGuide } from "../../shared/ai_models.ts";
import { redact } from "../../shared/redact.ts";
import { ToolError } from "../../shared/errors.ts";
import { endpointName } from "../connections/store.ts";
import { listDecisions } from "../ledger/repo.ts";
import { tellWriter } from "../train/back.ts";
import { prNote } from "../train/events.ts";
import { held, type Pull } from "../train/github.ts";
import { type HostApi, hostApi } from "../train/host_api.ts";
import type { EventView, TrainHost } from "../train/host.ts";
import { Mutex } from "../train/mutex.ts";
import { short } from "../train/rules.ts";
import { hostOf } from "../../shared/git_host.ts";
import { sameRef } from "../train/seams.ts";
import { ownCiRed, reviewed } from "../train/batch.ts";
import { fixYourPr, RESOLVED, type ReviewGate, type Train, type Verdict } from "../train/service.ts";
import { findingsText, FRESH_MS, holdWhy, People, type PersonFinding, POLL_MS, WATCHED } from "./people.ts";
import { peopleHold } from "./people_rules.ts";
import { Screens } from "./screens.ts";
import { postVerdict } from "./post.ts";
import { compare, type Rebase } from "./rebase.ts";
import { carries, carryOutcome, type Rebased } from "./carry.ts";
import { findingsMessage, oneLine, reviewPrompt, reviewTitle } from "./rules.ts";
import { findingText, where } from "./finding_text.ts";
import { candidatePrompt, packetHeader, previewBlockers } from "./candidate.ts";
import { BLOCKED_WAKE_MS, heldFor, NEEDS_YOU_PREFIX, ROUND_LIMIT_PREFIX } from "../train/notes.ts";
import { WAIT_BLOCKED } from "../train/records.ts";
import { findingFingerprint, type LaneVerdict, MAX_ROUNDS } from "./panel_rules.ts";
import { asFinding, evaluateRound, groupError, type ReviewDecision, type Reviewer, replacementModel, replanError, reviewerError, reviewRequestKind, type Pending, type Run, type Slot, openFindings, readRoster, roster, scopedVerdict, unchangedFindings } from "./plan.ts";
import { runOf, saveRun } from "./run.ts";
import { assignMustFixIds, buildCouncil, followupTitle, toStoredFinding, type StoredFinding } from "./council_view.ts";
import { getCouncil, listFollowups, listRounds, putRound, recordChoice, type RecordedChoice, recordFollowup, reviewCommentUrl, setNeedsYou, setSnapshot } from "./council_store.ts";
import { prKey, type ReviewVerdict } from "./verdict_input.ts";

export { carries, carryOutcome, filesOf, outcomeOfRow, type Rebased } from "./carry.ts";

/** Recorded as the spawner of review tasks and the sender of findings. */
export const REVIEWS_BY = "hub:reviews";
/** The start of a Change's `lastError` while must-fix findings on its patch hold it in review until a new head. */
export const BLOCKED = "waiting for a new head: ";
const NO_WRITER = "No writer for this PR. Choose fix to take responsibility for arranging the fix, or request an independent recheck.";
const LANDED_MAX = 100;
const OUT_OF_CREDIT = /credit balance is too low|out of credits?\b|no credits? left|insufficient[_ ]quota|exceeded your current quota|billing_hard_limit|spend_limit|HTTP 402/iu;

/** Hard round limit before stopping and asking via `needs-you` (`review_choose`). */
export const CAP_ROUNDS = MAX_ROUNDS;

export const FOLLOWED = ["review.verdict", "task.completed", "task.failed", "task.cancelled"];

function failureWhy(run: Run): string | undefined {
  const failures = run.slots.filter(slot => slot.failure);
  return failures.length ? failures.map(s => `${s.model} (${s.effort}): ${s.failure}`).join("; ") : undefined;
}

function retryResult(run?: Run) {
  return { next: run?.pending?.kind === "failure"
    ? `Review still blocked: ${run.pending.why} Read review_read for the current request.`
    : "Retry recorded. This does not confirm a launch. Check review_read for any new failure." };
}

function dissent(reports: LaneVerdict[]) {
  return reports.some(v => !v.findings.some(f => f.severity === "blocking" && !f.outOfScope) && !v.resolved?.some(a => a.status === "open"));
}

function deliveryKey(f: StoredFinding) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([findingFingerprint(f), f.evidence, f.repro])).digest("hex");
}

function partialFixes(run: Run, reports: LaneVerdict[]) {
  if (!reports.length || dissent(reports)) return [];
  const { merged, disputed } = evaluateRound(reports, run.earlier);
  if (disputed) return [];
  const seen = new Set(run.delivered);
  return merged.filter(f => f.counts && (f.finding.evidence?.trim() || f.finding.repro)).map(toStoredFinding).filter(f => {
    const key = deliveryKey(f);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The saved choices and the person-only action must agree, even after a held head moves away and back. */
function canAccept(change: Change, run: Run | undefined, decision: { headSha?: string; patchId: string } | undefined): boolean {
  return !!change.patchId && !!run?.settled && !run.pending && openFindings(run).length > 0 &&
    run.headSha === change.headSha && run.patchId === change.patchId &&
    decision?.headSha === change.headSha && decision.patchId === change.patchId;
}

export class Reviews implements ReviewGate {
  private readonly lock = new Mutex();
  private readonly stopped = new AbortController();
  readonly people: People;
  private readonly screens: Screens;
  private posting: Promise<void> = Promise.resolve();
  private readonly notified = new Map<string, { request: string; at: number }>();

  constructor(
    private readonly host: TrainHost,
    private readonly train: Train,
  ) {
    this.people = new People(train);
    this.screens = new Screens(train, host, train.records.db.conn);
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
    if (this.train.options.bench) return;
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
      this.train.toReview(change, `${peopleHold(change.repo)}${holdWhy(open)}`);
    }
    await this.sendPeople(change, open);
    if (open.length === 0 && change.state === "reviewing" && change.lastError?.startsWith(peopleHold(change.repo))) {
      this.note(change.changeId, `people's reviews on ${hostOf(change.repo).name} are answered`);
      await this.evaluate(change.changeId);
    }
  }

  private async sendPeople(change: Change, open: PersonFinding[]): Promise<void> {
    const fresh = this.people.unsent(change.prUrl, open);
    if (fresh.length === 0) return;
    const why = `${peopleHold(change.repo)}${holdWhy(open)}`;
    const author = this.train.withWriter(change).taskId;
    if (author === undefined) {
      this.people.markSent(change.prUrl, fresh);
      return this.holdNote(change, `${why}; no author task to send them to`);
    }
    const problem = `people reviewed it on ${hostOf(change.repo).name}: ${holdWhy(fresh)}`;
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
    if (this.train.options.bench) return this.unlessScreens(change, v);
    await this.people.read(change.repo, FRESH_MS);
    const open = this.people.open(change.prUrl);
    if (open.length === 0) return this.unlessScreens(change, v);
    await this.sendPeople(change, open);
    const why = `${peopleHold(change.repo)}${holdWhy(open)}`;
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
      return { kind: "pending" };
    }
    if (hold === "blocked") {
      const run = runOf(this.db, change.changeId);
      if (run?.candidate && !run.sent && run.settled && !openFindings(run).length) {
        await this.send(change, run);
        if (!run.sent) return { kind: "pending" };
      }
      return { kind: "blocked" };
    }
    if (hold === "wait" && (this.train.records.get(change.changeId)?.state ?? change.state) === "reviewing") return { kind: "pending" };
    return v;
  }

  private nowMs(): number {
    return this.train.nowMs();
  }

  private putPatch(changeId: string, sha: string, patchId: string): void {
    this.db.query("INSERT OR REPLACE INTO review_patch_ids (change_id, head_sha, patch_id) VALUES (?1, ?2, ?3)").run(changeId, sha, patchId);
  }

  private async patchFor(change: Change, sha: string): Promise<string> {
    const known = this.db
      .query<{ patch_id: string }, [string, string]>("SELECT patch_id FROM review_patch_ids WHERE change_id = ?1 AND head_sha = ?2")
      .get(change.changeId, sha);
    if (known) return known.patch_id;
    const pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber);
    const patchId = await hostApi(this.train, change.repo).patchId(change.repo, pull.base.ref, sha);
    this.putPatch(change.changeId, sha, patchId);
    return patchId;
  }

  isReviewer(taskId: string): boolean {
    return !!this.db.query("SELECT 1 FROM review_tasks WHERE task_id = ?").get(taskId);
  }

  private current(change: Change) {
    const live = this.train.records.get(change.changeId);
    return live && live.headSha === change.headSha && (!live.patchId || live.patchId === change.patchId) &&
      !["merged", "refused", "abandoned"].includes(live.state);
  }

  private save(change: Change, run: Run) {
    saveRun(this.db, change.changeId, run, this.nowMs());
  }

  private offered(change: Change) {
    return this.host.offeredModels?.(change.projectRef, change.workstreamId) ?? [];
  }

  private override(change: Change) {
    const choice = getCouncil(this.db, change.changeId)?.choice;
    return choice?.choice === "merge" && choice.isPerson && choice.patchId === change.patchId && choice.headSha === change.headSha;
  }

  /** A ready decision always covers every slot. Only a settled clean plan can carry across an unchanged rebase. */
  private approved(change: Change, run = runOf(this.db, change.changeId)): ChangeReview[] | undefined {
    if (!change.patchId || getCouncil(this.db, change.changeId)?.needsYou) return;
    if (this.override(change)) return [{ taskId: "merge-as-is", prHeadSha: change.headSha, patchId: change.patchId, blocking: 0, nonBlocking: 0 }];
    if (!run || run.headSha !== change.headSha || run.patchId !== change.patchId || run.pending || !run.slots.length || !run.settled || openFindings(run).length) return;
    const reviews: ChangeReview[] = [];
    for (const slot of run.slots) {
      if (!slot.taskId || slot.failure || !slot.reportId) return;
      const bound = this.db.query<{ non_blocking: number }, [string, string, string, number]>(
        `SELECT b.non_blocking FROM review_bindings b WHERE b.task_id = ? AND b.patch_id = ? AND b.pr_head_sha = ?
           AND b.blocking = 0 AND (SELECT MAX(n) FROM review_verdicts WHERE task_id = b.task_id) = ?`,
      ).get(slot.taskId, run.patchId, run.headSha, slot.reportId);
      if (!bound) return;
      reviews.push({ taskId: slot.taskId, prHeadSha: run.headSha, patchId: run.patchId, blocking: 0, nonBlocking: bound.non_blocking });
    }
    return reviews;
  }

  gateReady(change: Change): boolean {
    return !!this.approved(change) && !this.screens.failed(change) && !this.people.open(change.prUrl).length;
  }

  collecting(change: Change): boolean {
    const run = runOf(this.db, change.changeId);
    return !!run?.candidate && run.headSha === change.headSha && run.patchId === change.patchId && !run.sent;
  }

  blocked(change: Change): boolean {
    const run = runOf(this.db, change.changeId);
    return !!run?.settled && run.patchId === change.patchId && run.headSha === change.headSha && !run.pending &&
      !getCouncil(this.db, change.changeId)?.needsYou && !this.override(change) && openFindings(run).length > 0;
  }

  rereview(change: Change): boolean {
    const run = runOf(this.db, change.changeId);
    return !!run && run.headSha === change.headSha && !run.settled && !run.pending && !this.people.open(change.prUrl).length &&
      run.slots.some(slot => !!slot.taskId && !slot.failure);
  }

  private async classify(change: Change, patchId: string, run: Run): Promise<Rebased | undefined> {
    const fromTask = run.slots[0]!.taskId!;
    const fromHead = run.headSha;
    const repo = change.repo;
    const host = hostApi(this.train, repo);
    const pull = await host.pull(repo, change.prNumber);
    const base = await host.branchSha(repo, pull.base.ref);
    const own = await host.range(repo, base, change.headSha);
    const rev = await host.range(repo, base, fromHead);
    if (!own || !rev || own.commits.length === 0) return undefined;
    const ownBase = own.base;
    const fromBase = rev.base;
    const rebased = (outcome: Rebase): Rebased => ({ fromTask, fromHead, fromBase, base: ownBase, outcome });
    const dropped = rev.commits.slice(0, Math.max(rev.commits.length - own.commits.length, 0));
    if (dropped.length > 0 && !(await onBase(host, repo, base, fromBase, dropped))) return rebased({ kind: "changed" });
    const below = dropped.at(-1) ?? fromBase;
    const approvedDiff = await host.diff(repo, below, fromHead);
    const now = await host.diff(repo, ownBase, change.headSha);
    if (!approvedDiff.startsWith("diff --git ") || !now.startsWith("diff --git ")) return undefined;
    const moved = fromBase === ownBase ? "" : await host.diff(repo, fromBase, ownBase);
    const outcome = await carryOutcome(compare(approvedDiff, now, moved), own.commits.length, rev.commits.length, dropped.length, async () =>
      (await host.patchIdFrom(repo, below, fromHead)) === patchId,
    );
    return rebased(outcome);
  }

  private async carry(change: Change, run: Run): Promise<boolean> {
    if (this.train.options.bench) return false;
    if (!run.settled || !this.approved({ ...change, patchId: run.patchId, headSha: run.headSha }, run) || openFindings(run).length) return false;
    if (run.headSha === change.headSha) return false;
    let compared;
    try {
      compared = await this.classify(change, change.patchId!, run);
    } catch { return false; }
    if (!compared || !carries(compared.outcome) || !this.current(change)) return false;
    this.db.transaction(() => {
      for (const slot of run.slots) {
        this.db.query(`INSERT OR REPLACE INTO review_bindings SELECT task_id, ?, ?, blocking, non_blocking
          FROM review_bindings WHERE task_id = ? AND pr_head_sha = ?`).run(change.headSha, change.patchId!, slot.taskId!, run.headSha);
      }
      run.headSha = change.headSha;
      run.patchId = change.patchId!;
      if (run.candidate) delete run.sent;
      delete run.candidate;
      run.generation = crypto.randomUUID();
      this.save(change, run);
    })();
    return true;
  }

  /** A reopened PR has a new Change. Look only at the same bot and PR, skipping unused enqueue attempts. */
  private priorChange(change: Change): string | undefined {
    if (this.db.query(`SELECT 1 FROM review_rounds WHERE change_id = ?1
        UNION ALL SELECT 1 FROM review_tasks WHERE change_id = ?1 LIMIT 1`).get(change.changeId)) return undefined;
    return this.db.query<{ id: string }, [string, number, string, string, number]>(
      `SELECT 'X' || c.n AS id FROM changes c
       WHERE c.repo = ? AND c.pr_number = ? AND c.machine_id = ? AND c.project_id = ? AND c.n < ?
         AND (EXISTS (SELECT 1 FROM review_councils WHERE change_id = 'X' || c.n AND plan IS NOT NULL)
           OR EXISTS (SELECT 1 FROM review_rounds WHERE change_id = 'X' || c.n)
           OR EXISTS (SELECT 1 FROM review_tasks WHERE change_id = 'X' || c.n))
       ORDER BY c.n DESC LIMIT 1`,
    ).get(change.repo, change.prNumber, change.projectRef.machineId, change.projectRef.projectId, Number(change.changeId.slice(1)))?.id;
  }

  /** A reported claim survives a superseding push, even if the remaining reviewers never got to report. */
  private prior(id: string, run?: Run, retain?: StoredFinding[]): StoredFinding[] {
    if (run?.settled) return openFindings(run);
    const rounds = listRounds(this.db, id);
    const last = rounds.at(-1);
    const earlier = run?.earlier ?? last?.findings.filter(f => f.bucket === "must") ?? [];
    // A settled legacy round supersedes the raw verdicts it adjudicated. Only reports
    // from an unfinished later round can add claims to that last authoritative set.
    const rows = this.db.query<{ task_id: string; n: number; data: string; model: string | null }, [string, number | null]>(
      `SELECT t.task_id, v.n, v.data, t.model FROM review_tasks t JOIN review_verdicts v ON t.task_id = v.task_id
       WHERE t.change_id = ? AND t.role NOT IN ('resolved','superseded') AND COALESCE(t.lane,'') != 'check' AND (t.head_sha IS NULL OR v.sha = t.head_sha)
         AND (?2 IS NULL OR (v.at_ms > ?2 AND NOT EXISTS (
           SELECT 1 FROM review_rounds r WHERE r.change_id = t.change_id AND r.head_sha = v.sha AND r.at_ms >= v.at_ms)))
       ORDER BY v.n`).all(id, run ? null : last?.atMs ?? null);
    const claims = rows.flatMap(r => {
      const slot = run?.slots.find(slot => slot.taskId === r.task_id);
      const v = scopedVerdict(JSON.parse(r.data), r.n, slot);
      const findings = v.findings ?? (v.blocking ? [{ severity: "blocking" as const, claim: v.summary }] : []);
      return evaluateRound([{ taskId: r.task_id, slotId: slot?.slotId, lane: "reviewer", model: r.model ?? v.model, findings }], []).merged.map(toStoredFinding);
    });
    // A legacy stored round can already include the same task's report. Keep distinct evidence.
    const fresh = claims.filter(f => f.bucket === "must" && (retain || !earlier.some(a => findingFingerprint(a) === findingFingerprint(f) &&
      a.by === f.by && a.evidence === f.evidence && JSON.stringify(a.repro) === JSON.stringify(f.repro))));
    const open = assignMustFixIds([...earlier, ...fresh], rounds, run?.retained);
    if (retain) {
      const reserved = new Set([...rounds.flatMap(round => round.findings), ...retain].map(f => f.id));
      retain.push(...open.filter(f => !reserved.has(f.id)), ...claims.filter(f => f.bucket === "note"));
    }
    return open;
  }

  private async begin(change: Change, previous?: Run, reason?: string, replacement?: Reviewer[]): Promise<Run> {
    this.notified.delete(change.changeId);
    if (change.lastError?.startsWith(NEEDS_YOU_PREFIX)) this.note(change.changeId, "Starting a fresh review.");
    const reopened = previous ? undefined : this.priorChange(change);
    const source = reopened ?? change.changeId;
    const prior = previous ?? runOf(this.db, source);
    if (prior && !prior.settled) await this.scopeReports(change, prior);
    const retained = prior?.amended ? [...(prior.retained ?? [])] : undefined;
    const earlier = this.prior(source, prior, retained);
    const last = reopened && !earlier.length ? undefined : listRounds(this.db, source).at(-1);
    const retargeted = last?.headSha === change.headSha && last.patchId !== change.patchId;
    // A close/reopen cannot turn a mandated slot into a discretionary one. Start new sessions, not old bindings.
    const mandated = reopened && prior?.slots.some(s => s.mandate) ? prior.slots : undefined;
    const assigned = replacement ? undefined : this.host.assignedReviewers?.(change);
    const inherited = replacement ? undefined : previous?.slots ?? mandated ?? assigned;
    const slots: Slot[] = roster(replacement ?? inherited ?? []);
    for (const [index, slot] of slots.entries()) {
      slot.model = inherited?.[index]?.substitutedFor ?? slot.model;
      const priorSlot = !replacement && previous?.slots[index];
      if (priorSlot) slot.slotId = priorSlot.slotId ?? priorSlot.taskId;
    }
    const sameHead = prior?.headSha === change.headSha && prior.patchId === change.patchId;
    const run: Run = { patchId: change.patchId!, headSha: change.headSha, slots, generation: crypto.randomUUID(),
      chips: prior?.chips,
      writer: sameHead && prior.writer !== undefined ? prior.writer : change.taskId ?? null,
      delivered: sameHead ? prior.delivered : undefined, deliveryError: sameHead ? prior.deliveryError : undefined,
      amended: prior?.amended, retained, retiring: prior?.retiring,
      earlier, previous: retargeted ? undefined : last?.headSha, reason, answered: previous?.pending?.request };
    // A reopened PR's closed Change keeps no live reviewer: its held task would otherwise start beside the new one.
    const retired = reopened ? [change.changeId, reopened] : [change.changeId];
    const old = retired.flatMap(id => this.db.query<{task_id:string},[string]>(
      "SELECT task_id FROM review_tasks WHERE change_id = ? AND role NOT IN ('resolved','superseded')").all(id));
    this.db.transaction(() => {
      for (const id of retired) this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE change_id = ? AND role != 'resolved'").run(id);
      this.save(change, run);
      if (reopened && earlier.length) {
        // Keep the unresolved review's round numbers and active hold. Never copy a merge
        // choice, task binding, approval or completed plan to a different Change.
        this.db.query(`INSERT INTO review_rounds (change_id, round, patch_id, head_sha, diff_size, findings, at_ms)
          SELECT ?, round, patch_id, head_sha, diff_size, findings, at_ms FROM review_rounds WHERE change_id = ?`)
          .run(change.changeId, reopened);
        this.db.query(`UPDATE review_councils SET (round, extra_rounds, needs_you) =
          (SELECT round, extra_rounds, needs_you FROM review_councils WHERE change_id = ?1)
          WHERE change_id = ?2 AND EXISTS (SELECT 1 FROM review_councils WHERE change_id = ?1)`)
          .run(reopened, change.changeId);
      }
      this.snapshot(change, run);
    })();
    await this.cancel(change, old.map(r => r.task_id));
    return run;
  }

  private async cancel(change: Change, ids: string[]) {
    const remaining: string[] = [];
    await Promise.all(ids.map(async task_id => {
      const task = this.host.task(task_id);
      if (!task || (!["running", "queued", "idle"].includes(task.state) && !this.host.waitingOn?.(task_id))) return;
      try { await this.host.cancelTask(change.projectRef, REVIEWS_BY, task_id, "A new review superseded this one."); }
      catch (error) {
        remaining.push(task_id);
        console.warn(`reviews: could not stop ${task_id}: ${error}`);
      }
    }));
    return remaining;
  }

  private async retire(change: Change, run: Run) {
    if (!run.retiring?.length) return;
    run.retiring = await this.cancel(change, run.retiring);
    this.save(change, run);
  }

  private async startSlots(change: Change, run: Run, pull?: Pull, noCi?: boolean) {
    let fresh = run.slots.filter(slot => !slot.taskId && !slot.failure);
    if (!fresh.length) return;
    const offered = this.offered(change);
    for (const slot of fresh) {
      const refusal = offered.find(model => model.id === slot.model)?.refused;
      if (refusal && !slot.mandate && !run.slots.some(other => other.mandate === "exact") && OUT_OF_CREDIT.test(refusal)) {
        slot.failure = redact(oneLine(refusal, 500));
      }
    }
    fresh = fresh.filter(slot => !slot.failure);
    if (!fresh.length) return;
    const issue = reviewerError(fresh, offered);
    if (issue) {
      for (const slot of fresh) slot.failure = issue;
      this.save(change, run);
      return;
    }
    if (!pull) {
      try { pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber); } catch { /* title and Unsure are optional */ }
    }
    if (run.candidate && (!pull || pull.head.sha !== run.headSha || pull.draft || pull.base.ref !== run.candidate.baseRef)) return;
    if (!this.current(change)) return;
    if (noCi === undefined) {
      const base = run.candidate?.baseRef ?? pull?.base.ref;
      noCi = base !== undefined ? await this.train.withoutCi(change, base) : false;
      if (!this.current(change)) return;
    }
    const set = this.train.prompts.current(change.projectRef);
    const instructions = reviewPrompt(set, change, run.previous, pull?.body, this.train.records.revertIn(change.repo, change.prNumber), {
      baseSha: run.candidate?.base ?? pull?.base.sha,
      goal: this.host.workstreamGoal?.(change.workstreamId), steps: this.host.workstreamSteps?.(change.workstreamId),
      decisions: listDecisions(this.db, { scope: { kind: "workstream", workstreamId: change.workstreamId }, chain: { projectRef: change.projectRef }, limit: -1 }),
      earlierMustFixes: run.earlier.map(f => `${f.id}: ${findingText(asFinding(f), undefined)}`).join("\n"),
      noCi,
    }) + (run.reason ? `\nReassess the open findings independently. The lead asks: ${run.reason}` : "");
    const normal = run.candidate ? candidatePrompt(instructions, run.headSha, run.candidate) : instructions;
    const prompt = this.train.options.bench?.review(change, normal) ?? normal;
    await Promise.all(fresh.map(async slot => {
      const company = companyOf(slot.model);
      const bind = (id: string) => {
        this.db.query(`INSERT INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model, head_sha)
          VALUES (?, ?, 'reviewer', ?, 'reviewer', ?, ?, ?)`).run(id, change.changeId, run.patchId, company, slot.model, run.headSha);
        slot.taskId = id;
        this.save(change, run);
      };
      try {
        const task = await this.host.spawnReview({ projectRef: change.projectRef, workstreamId: change.workstreamId,
          ...(run.chips ? { chips: run.chips } : {}),
          ...(change.taskId ? { taskId: change.taskId } : {}),
          by: REVIEWS_BY, title: reviewTitle(pull?.title, change.prNumber), prompt, pr: change.prUrl,
          model: slot.model, reasoning: slot.effort, ...(slot.speed ? { speed: slot.speed } : {}), company, lane: "reviewer", onReviewCreated: bind });
        if (!slot.taskId) bind(task.taskId);
      } catch (error) {
        slot.failure = redact(oneLine(String(error), 500));
        this.save(change, run);
      }
    }));
  }

  private async substitute(change: Change, run: Run) {
    const limited = run.slots.filter(slot => !slot.reportId && (slot.waiting || OUT_OF_CREDIT.test(slot.failure ?? "")) &&
      (!slot.taskId || !this.db.query("SELECT 1 FROM review_verdicts WHERE task_id = ?").get(slot.taskId)));
    if (!limited.some(slot => !slot.mandate) || run.slots.some(slot => slot.mandate === "exact")) return false;
    const fallback = this.host.reviewFallback?.(change);
    if (!fallback) return false;
    const exhausted = new Set([...(run.exhausted ?? []), ...limited.map(slot => slot.model)]);
    const retired: string[] = [];
    const notices: string[] = [];
    for (const slot of limited) {
      const model = replacementModel(slot, run.slots, fallback.picks, fallback.models, exhausted);
      if (!model) continue;
      if (slot.taskId) retired.push(slot.taskId);
      const replacement: Slot = { model, effort: slot.effort, slotId: slot.slotId, substitutedFor: slot.substitutedFor ?? slot.model,
        substitutionReason: slot.substitutionReason ?? (slot.waiting ? "usage limit" : "out of credits") };
      run.slots[run.slots.indexOf(slot)] = replacement;
      notices.push(`Review at ${short(run.headSha)}: ${slot.model} ran out of ${slot.waiting ? "usage" : "credit"}. Substituting ${model} at ${slot.effort} effort.`);
    }
    if (!notices.length) return false;
    run.exhausted = [...exhausted];
    run.retiring = [...(run.retiring ?? []), ...retired];
    if (run.pending?.kind === "failure") delete run.pending;
    this.db.transaction(() => {
      for (const id of retired) this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE task_id = ?").run(id);
      this.save(change, run);
    })();
    if (!this.train.options.bench) this.posting = this.posting.then(() => hostApi(this.train, change.repo).commentOnce(change.repo, change.prNumber, notices.join("\n")))
      .catch(error => console.warn(`reviews: substitution not posted: ${error}`));
    await this.retire(change, run);
    return true;
  }

  private async scopeReports(change: Change, run: Run) {
    if (!run.previous) return;
    let updated = false;
    for (const slot of run.slots) {
      if (!slot.taskId) continue;
      const row = this.db.query<{ n: number; data: string }, [string, string]>(
        "SELECT n, data FROM review_verdicts WHERE task_id = ? AND sha = ? ORDER BY n DESC LIMIT 1").get(slot.taskId, run.headSha);
      if (!row || slot.scope?.reportId === row.n) continue;
      const verdict: ReviewVerdict = JSON.parse(row.data);
      if (!Array.isArray(verdict.findings)) continue;
      const notes = await unchangedFindings(verdict.findings, run.previous, run.headSha,
        (path, sha) => this.train.options.bench?.reviewFile(sha, path) ?? hostApi(this.train, change.repo).reviewFile(change.repo, path, sha));
      slot.scope = { reportId: row.n, notes };
      updated = true;
      if (!notes.length) continue;
      const claims = notes.map(index => {
        const finding = verdict.findings![index]!;
        return `${where(finding) ?? "No location"}: ${oneLine(finding.claim, 200)}`;
      });
      const text = `Follow up separately on these non-blocking review notes at ${short(run.headSha)}. They do not point to changed lines since the last round:\n${claims.join("\n")}`;
      void this.host.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, redact(text)), "review", change.workstreamId)
        .catch(error => console.warn(`reviews: follow-up not sent: ${error}`));
    }
    return updated;
  }

  /** Read the durable report, never counts from an event or text from a task's last message. */
  private report(run: Run, slot: Slot): LaneVerdict | undefined {
    const taskId = slot.taskId;
    if (!taskId || slot.failure) return;
    const task = this.host.task(taskId);
    const row = this.db.query<{ n: number; sha: string; data: string }, [string]>(
      "SELECT n, sha, data FROM review_verdicts WHERE task_id = ? ORDER BY n DESC LIMIT 1").get(taskId);
    delete slot.waiting;
    if (!task || (!row && (task.state === "failed" || task.state === "cancelled")) || task.kind !== "review" ||
        (task.model && task.model !== slot.model) || (task.effort && task.effort !== slot.effort)) {
      slot.failure = redact(oneLine(task?.resultTail || task?.state || "Review task missing", 500));
      return;
    }
    if (task.parked && task.state !== "done" && !row) {
      slot.waiting = "Waiting on a usage limit; it goes on by itself at the reset.";
      return;
    }
    if (!row) {
      if (task.state === "done" && this.host.waitingOn?.(taskId) === undefined) slot.failure = "Review ended without a verdict.";
      return;
    }
    const v = scopedVerdict(JSON.parse(row.data), row.n, slot);
    if (row.sha !== run.headSha || v.prHeadSha !== run.headSha || v.taskId !== taskId || v.checks !== undefined || !v.summary?.trim() ||
      (v.model && v.model !== slot.model) || !Array.isArray(v.findings) || v.blocking !== v.findings.filter(f => f.severity === "blocking").length) {
      slot.failure = "Missing, stale or invalid review report.";
      return;
    }
    if (run.previous && slot.scope?.reportId !== row.n) return;
    const verdict: LaneVerdict = { taskId, slotId: slot.slotId, lane: "reviewer", model: slot.model, company: companyOf(slot.model), findings: v.findings, resolved: v.resolved };
    if (evaluateRound([verdict], run.earlier).incomplete.length) {
      slot.failure = "Review did not answer every open finding exactly once.";
      return;
    }
    slot.reportId = row.n;
    this.db.query(`INSERT OR REPLACE INTO review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking)
      VALUES (?, ?, ?, ?, ?)`).run(taskId, run.headSha, run.patchId, v.findings.filter(f => f.severity === "blocking" && !f.outOfScope).length, v.nonBlocking);
    return verdict;
  }

  private async reports(change: Change, run: Run, slots = run.slots) {
    const reports: LaneVerdict[] = [];
    for (const slot of slots) {
      const verdict = this.report(run, slot);
      if (!verdict) continue;
      if (this.train.options.bench) {
        const blocked = verdict.findings.some(f => f.severity === "blocking" && !f.outOfScope) || verdict.resolved?.some(a => a.status === "open");
        await this.train.options.bench.acceptReview(change, verdict.taskId, slot.reportId!, !!blocked);
      }
      reports.push(verdict);
    }
    return reports;
  }

  /** Dispatch off the review lock. A cold lead may need a machine; other PRs must not wait for it.
   * The request is already durable. A rejected launch retries on the train's next pass, and a
   * dropped wake is replayed on restart or after the usual blocked-review interval. */
  private notify(change: Change, request: string, text: string) {
    const prior = this.notified.get(change.changeId);
    if (prior?.request === request && this.nowMs() - prior.at < BLOCKED_WAKE_MS) return;
    const attempt = { request, at: this.nowMs() };
    this.notified.set(change.changeId, attempt);
    void this.host.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text), "review", change.workstreamId).catch(error => {
      if (this.notified.get(change.changeId) === attempt) this.notified.delete(change.changeId);
      console.warn(`reviews: lead not notified: ${error}`);
    });
  }

  private limit(change: Change, why: string) {
    if (!change.lastError?.startsWith(ROUND_LIMIT_PREFIX)) this.note(change.changeId, ROUND_LIMIT_PREFIX + why);
    this.notify(change, `limit:${change.headSha}`, `${why} You can grant one more round with review_choose. Only a person can choose Merge as is.`);
  }

  private retryLegacyRefusals(change: Change, run: Run) {
    if (run.pending?.kind !== "failure" || run.settled || !this.host.workstream(change.workstreamId)?.open) return;
    const refusal = "This request can't use the account that runs this shared work.";
    const refused = run.slots.filter(slot => {
      if (slot.reportId || !slot.failure) return false;
      if (!slot.taskId) return slot.failure.startsWith(`ToolError: ${refusal}`) || slot.failure === refusal;
      return slot.failure === `fleetd could not start the task: ${refusal}` && this.host.task(slot.taskId)?.state === "failed" &&
        !this.db.query("SELECT 1 FROM review_verdicts WHERE task_id = ?").get(slot.taskId);
    });
    if (!refused.length) return;
    this.db.transaction(() => {
      for (const slot of refused) {
        if (slot.taskId) this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE task_id = ?").run(slot.taskId);
        delete slot.taskId;
        delete slot.failure;
      }
      delete run.pending;
      this.save(change, run);
    })();
    this.notified.delete(change.changeId);
    if (change.lastError?.startsWith(NEEDS_YOU_PREFIX)) this.note(change.changeId, "Review in progress.");
  }

  private async refreshFailure(change: Change, run: Run) {
    if (run.pending?.kind !== "failure" || !run.slots.some(slot => slot.waiting)) return;
    await this.reports(change, run, run.slots.filter(slot => slot.waiting));
    const why = failureWhy(run);
    if (why !== run.pending.why) {
      this.notified.delete(change.changeId);
      if (why) this.request(run, "failure", why);
      else delete run.pending;
      if (change.lastError?.startsWith(NEEDS_YOU_PREFIX)) this.note(change.changeId, why ? NEEDS_YOU_PREFIX + why : "Review in progress.");
    }
    this.save(change, run);
    this.snapshot(change, run);
  }

  private request(run: Run, kind: Pending["kind"], why: string) {
    run.pending = { request: crypto.randomUUID(), kind, why };
  }

  assignment(change: Change, run = runOf(this.db, change.changeId)): ReviewAssignment | undefined {
    if (!run?.slots.length || !change.patchId || run.headSha !== change.headSha || run.patchId !== change.patchId ||
        !(change.state === "reviewing" || (change.state === "ready" && !heldFor(change))) ||
        change.lastError?.startsWith(ROUND_LIMIT_PREFIX) || !this.host.workstream(change.workstreamId)?.open) return;
    const council = getCouncil(this.db, change.changeId);
    if (!council || council.needsYou || this.override(change)) return;
    const models = this.offered(change).filter(model => !model.fast && !model.off && model.refused === undefined);
    if (!models.length) return;
    const revision = new Bun.CryptoHasher("sha256").update(JSON.stringify([
      change.changeId, change.projectRef, change.workstreamId, change.state, run,
    ])).digest("hex");
    return { headSha: run.headSha, reviewers: roster(run.slots), revision, models };
  }

  async amend(input: ReviewAmendInput, authorize: (change: Change) => void,
    audit: (change: Change, before: Reviewer[], after: Reviewer[], supersededChoice?: RecordedChoice) => void) {
    const stale = () => new ToolError("invalid", "This review changed or is no longer available. Reload the PR and check its reviewers.");
    const current = () => {
      const change = this.train.records.openFor(input.repo, input.number);
      if (!change || change.headSha !== input.headSha || input.confirm !== true) throw stale();
      authorize(change);
      const run = runOf(this.db, change.changeId);
      const assignment = this.assignment(change, run);
      if (!run || !assignment || assignment.revision !== input.revision) throw stale();
      return { change, run, assignment };
    };
    await this.lock.run(async () => {
      const { change, run } = current();
      const pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber);
      if (pull.number !== change.prNumber || pull.state !== "open" || pull.merged || pull.draft || pull.head.sha !== input.headSha) throw stale();
      if (!run.settled) await this.scopeReports(change, run);
      const replacement = this.db.transaction(() => {
        const { change, assignment } = current();
        const issue = reviewerError(input.reviewers, assignment.models);
        if (issue) throw new ToolError("invalid", issue);
        const picks = (slots: Reviewer[]) => JSON.stringify(slots.map(slot => [slot.model, slot.effort, slot.speed]).sort());
        if (picks(assignment.reviewers) === picks(input.reviewers)) throw new ToolError("invalid", "Choose a different reviewer list.");
        const slots: Slot[] = roster(input.reviewers).map(slot => ({ ...slot, mandate: "exact" }));
        const retained = [...(run.retained ?? []), ...(run.settled?.filter(f => f.bucket === "note") ?? [])];
        const earlier = this.prior(change.changeId, run, retained);
        const retiring = [...(run.retiring ?? [])];
        for (const slot of run.slots) {
          if (!slot.taskId) continue;
          const retired = this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE change_id = ? AND task_id = ? AND role = 'reviewer'")
            .run(change.changeId, slot.taskId);
          if (retired.changes) retiring.push(slot.taskId);
        }
        const next: Run = { headSha: run.headSha, patchId: run.patchId, generation: crypto.randomUUID(), amended: true,
          chips: run.chips,
          previous: run.settled ? (earlier.length ? run.headSha : undefined) : run.previous,
          slots, earlier, retained, retiring, writer: run.writer, delivered: run.delivered, deliveryError: run.deliveryError };
        const superseded = getCouncil(this.db, change.changeId)?.choice;
        if (superseded) this.db.query("UPDATE review_councils SET choice = NULL WHERE change_id = ?").run(change.changeId);
        this.save(change, next);
        this.snapshot(change, next);
        this.train.records.endWait(change.changeId, WAIT_BLOCKED);
        audit(change, assignment.reviewers, roster(slots), superseded);
        this.train.update(change.changeId, [change.state], live => ({ ...live, state: "reviewing", reviews: [],
          lastError: live.lastError?.startsWith(NEEDS_YOU_PREFIX) || live.lastError?.startsWith(BLOCKED) ? undefined : live.lastError }));
        return next;
      }).immediate();
      this.notified.delete(change.changeId);
      await this.retire(change, replacement);
      this.train.kick(change.repo);
    });
  }

  async decide(project: ProjectRef, input: ReviewDecision, authorize?: (change: Change, run: Run) => void) {
    return this.lock.run(async () => {
      const change = this.train.records.openFor(input.repo, input.number);
      if (!change || change.projectRef.projectId !== project.projectId || change.projectRef.machineId !== project.machineId)
        throw new ToolError("forbidden", "Only answer a review for this bot.");
      const run = runOf(this.db, change.changeId);
      if (!run || run.headSha !== input.headSha || change.headSha !== run.headSha || change.patchId !== run.patchId || !input.request)
        throw new ToolError("invalid", "This review changed. Read review_read again.");
      if (run.answered === input.request) return input.action === "retry" ? retryResult(run) : { next: "Already recorded." };
      const pending = run.pending;
      const kind = reviewRequestKind(run, input);
      if (!kind || getCouncil(this.db, change.changeId)?.needsYou || this.override(change))
        throw new ToolError("invalid", "This request is no longer open. Read review_read again.");
      authorize?.(change, run);
      const { action, groups, reason } = input;
      let next = run;
      const stopped: string[] = [];
      await this.refreshFailure(change, run);
      if (pending !== run.pending) {
        this.train.kick(change.repo);
        throw new ToolError("invalid", "This request is no longer open. Read review_read again.");
      }
      const retryWriter = !!run.deliveryError && !run.settled && kind === "dispute";
      if (retryWriter) {
        if (action !== "fix" || !change.taskId || change.taskId !== run.writer || !this.eligibleWriter(change, change.taskId, true)) {
          throw new ToolError("invalid", "Only retry delivery to the original writer with fix.");
        }
      } else if (kind === "dispute") {
        const error = groupError(groups, openFindings(run));
        if (error) throw new ToolError("invalid", error);
        if (action === "fix") {
          run.groups = groups;
          // A PR from outside the bot has no writer. Only an explicit lead acknowledgement
          // transfers responsibility for arranging the fix; a wake alone is not delivery.
          if (!change.taskId) run.sent = true;
        }
        else if (action === "recheck" && reason?.trim()) {
          next = await this.begin(change, run, reason);
          if (input.request !== pending?.request) next.recheckId = input.request;
        }
        else throw new ToolError("invalid", "Send all open findings for a fix or give a reason to recheck.");
      } else {
        const offered = this.offered(change);
        const reviewers = action === "plan" ? input.reviewers : action === "retry" ? roster(run.slots) : undefined;
        const error = reviewerError(reviewers, offered);
        if (!reviewers || error) throw new ToolError("invalid", error ?? "Choose reviewers.", autoGuide(offered));
        const prohibited = replanError(run.slots, reviewers);
        if (prohibited) throw new ToolError("forbidden", prohibited);
        if (action === "plan" && run.slots.length && !reason?.trim()) throw new ToolError("invalid", "Explain any change to an assigned plan. Never drop a required reviewer.");
        const failed = run.slots.flatMap(s => s.failure && s.taskId ? [s.taskId] : []);
        const reported = failed.some(id => this.db.query("SELECT 1 FROM review_verdicts WHERE task_id = ? AND sha = ? AND blocking > 0").get(id, run.headSha));
        if ((action === "plan" && run.slots.length) || reported) {
          // Preserve any claims submitted before a crash, including when a new team must reassess them.
          next = await this.begin(change, run, undefined, action === "retry" ? undefined : reviewers);
        } else {
          stopped.push(...failed);
          next.slots = (action === "retry" ? readRoster(run.slots) : roster(reviewers)).map((pick, i) => {
            const prior = action === "retry" ? run.slots[i] : undefined;
            return prior && !prior.failure ? prior : { ...pick, slotId: prior?.slotId };
          });
        }
      }
      this.notified.delete(change.changeId);
      delete next.pending;
      next.answered = pending?.request;
      next.generation = crypto.randomUUID();
      this.db.transaction(() => {
        for (const id of stopped) this.db.query("UPDATE review_tasks SET role = 'superseded' WHERE task_id = ?").run(id);
        this.save(change, next);
        this.snapshot(change, next);
      })();
      await this.cancel(change, stopped);
      if (!this.current(change)) return { next: "The PR changed. The train will review the new head." };
      const handoff = action === "fix" && !change.taskId;
      this.note(change.changeId, handoff ? `${BLOCKED}the lead is arranging a fix` : `Lead chose ${action}.${reason ? ` ${redact(oneLine(reason, 300))}` : ""}`);
      await this.evaluate(change.changeId, retryWriter);
      this.train.kick(change.repo);
      if (action === "retry") return retryResult(runOf(this.db, change.changeId));
      return { next: handoff ? "Arrange a fix for all open findings. The train will review the new head." : "The train continues the review. No action needed unless another request arrives." };
    });
  }

  private snapshot(change: Change, run: Run): PrCouncil {
    const rounds = listRounds(this.db, change.changeId);
    const rec = getCouncil(this.db, change.changeId);
    const lanes = run.slots.map(slot => {
      const report = slot.taskId && slot.reportId && !slot.failure ? this.db.query<{n:number;data:string},[string]>(
        "SELECT n, data FROM review_verdicts WHERE task_id = ? ORDER BY n DESC LIMIT 1").get(slot.taskId) : undefined;
      const v = report ? scopedVerdict(JSON.parse(report.data), report.n, slot) : undefined;
      const blocked = v?.findings?.some(f => f.severity === "blocking" && !f.outOfScope) || v?.resolved?.some(a => a.status === "open");
      const verdict = !v ? "reviewing" as const : blocked ? "blocked" as const : "approved" as const;
      const company = companyOf(slot.model);
      const companyName = endpointName(this.db, company);
      return { company, ...(companyName === undefined ? {} : { companyName }), model: slot.model, verdict };
    });
    const council = buildCouncil({ round: Math.max(1, rounds.length, rec?.round ?? 0), extraRounds: rec?.extraRounds ?? 0, lanes, rounds,
      retained: run.retained, ...(run.settled ? {} : { currentFindings: run.earlier }),
      settled: !!run.settled && !run.pending && run.headSha === change.headSha && run.patchId === change.patchId,
      mergedAsIs: this.override(change), needsYou: rec?.needsYou, followups: listFollowups(this.db, change.changeId),
      commentUrl: reviewCommentUrl(this.db, change.repo, change.prNumber, prKey(change.prUrl)), repo: change.repo, headSha: change.headSha });
    if (council.ask && run.generation) council.ask.revision = run.generation;
    if (run.pending && !rec?.needsYou) {
      council.line = "Waiting for the lead to answer a review question.";
      council.short = "Waiting for lead";
    } else if (!rec?.needsYou && !run.settled && run.slots.some(slot => slot.waiting)) {
      council.line = "Review resumes automatically when usage resets.";
      council.short = "Waiting for usage";
    }
    if (run.sent && !change.taskId && council.verdict === "fixing") council.line = "The lead is arranging a fix for the open findings.";
    setSnapshot(this.db, change.changeId, council, this.nowMs());
    return council;
  }

  private handoff(change: Change, run: Run, why: string) {
    this.request(run, "dispute", why);
    this.db.transaction(() => {
      this.save(change, run);
      this.snapshot(change, run);
      this.train.note(change.changeId, NEEDS_YOU_PREFIX + why);
    })();
    this.notify(change, run.pending!.request, `Read review_read, then answer with review_plan. ${why}`);
  }

  private message(change: Change, run: Run, author: string, fixes: StoredFinding[]) {
    const grouped = run.groups?.map(g => `One fix for ${g.ids.join(", ")}.`).join("\n") ?? "";
    const header = run.candidate ? `${packetHeader(run.headSha, run.candidate)}\n` : "";
    const summary = fixes.map(f => `${f.id ? `${f.id}: ` : ""}${findingText(asFinding(f), undefined, f.by)}`).join("\n\n");
    return findingsMessage(this.train.prompts.forTask(change.projectRef, author), change, {
      taskId: run.slots[0]!.taskId!, prHeadSha: run.headSha, blocking: fixes.length, nonBlocking: 0,
      summary: `${header}${grouped}\n${summary}\n\n\`review_read\` reads these findings again, whole.`,
    });
  }

  private eligibleWriter(change: Change, author: string, retry: boolean) {
    const writer = this.host.task(author);
    return writer?.kind === "write" && writer.state !== "cancelled" && (retry || writer.state !== "failed") &&
      writer.workstreamId === change.workstreamId && sameRef(writer.projectRef, change.projectRef) &&
      this.host.workstream(change.workstreamId)?.open;
  }

  private stillWaiting(change: Change, run: Run, retry: boolean) {
    const live = this.train.records.get(change.changeId);
    if (!live || live.taskId !== change.taskId || live.headSha !== run.headSha || live.patchId !== run.patchId ||
        !["reviewing", "ci", "rebasing"].includes(live.state)) return;
    if (!retry && !run.slots.some(s => s.waiting && s.taskId && this.host.task(s.taskId)?.parked)) return;
    if (run.slots.some(s =>
      s.taskId && this.db.query<{ n: number }, [string]>("SELECT n FROM review_verdicts WHERE task_id = ? ORDER BY n DESC LIMIT 1").get(s.taskId)?.n !== s.reportId)) return;
    return live;
  }

  private async partialPull(change: Change, run: Pick<Run, "headSha"> = change) {
    let pull: Pull;
    try { pull = await hostApi(this.train, change.repo).pull(change.repo, change.prNumber); } catch { return; }
    if (pull.number !== change.prNumber || pull.state !== "open" || pull.merged || pull.draft || pull.head.sha !== run.headSha ||
        pull.head.ref !== change.branch) return;
    return pull;
  }

  private async preview(change: Change, run: Run, reports: LaneVerdict[]) {
    const candidate = run.candidate;
    const preview = previewBlockers(run, reports);
    if (!candidate || !preview) return;
    const author = change.taskId;
    const text = `${change.prUrl}: ${preview.text}`;
    const council = getCouncil(this.db, change.changeId);
    const atLimit = (council?.round ?? 0) + 1 >= MAX_ROUNDS + (council?.extraRounds ?? 0);
    if (author && !atLimit && this.eligibleWriter(change, author, false)) {
      try { await this.host.messageTask(change.projectRef, REVIEWS_BY, author, text); }
      catch (error) { console.warn(`reviews: early blocker not delivered: ${error}`); return; }
    } else {
      this.notify(change, `preview:${preview.ids.join(",")}`, text);
    }
    candidate.announced = [...(candidate.announced ?? []), ...preview.ids];
  }

  private async partialLimit(change: Change, run: Run, fixes: StoredFinding[]) {
    const { changeId, headSha, projectRef, workstreamId } = change;
    const { records } = this.train;
    const key = (finding: StoredFinding) => `review-limit:${deliveryKey(finding)}`;
    const unseen = (finding: StoredFinding) => records.wait(changeId, key(finding))?.head !== headSha;
    const fresh = fixes.filter(unseen);
    if (!fresh.length) return;
    const current = async () => {
      const pull = await this.partialPull(change, run);
      if (!pull || held(pull) || this.stopped.signal.aborted) return false;
      const active = runOf(this.db, changeId);
      const order = this.host.workstream(workstreamId);
      return !!active && active.generation === run.generation && !active.pending && !active.settled && !active.deliveryError &&
        !!order?.open && sameRef(order.projectRef, projectRef) && !!this.stillWaiting(change, run, false) && fresh.every(unseen);
    };
    if (!await current()) return;
    const accepted = () => {
      if (!this.current(change)) return;
      this.db.transaction(() => {
        for (const finding of fresh) records.startWait(change, key(finding), headSha, this.nowMs(), "notified");
      })();
    };
    const claims = fresh.map(finding => oneLine(redact(finding.claim), 150)).join("; ");
    const text = `At the round limit on ${change.repo}@${short(headSha)}, review is paused for usage. ` +
      `Read ${fresh.length} submitted ${fresh.length === 1 ? "blocker" : "blockers"} with review_read. ` +
      `No automatic writer handoff. Wait for all verdicts before a round decision. Findings: ${claims}`;
    void this.host.wakeLead(projectRef, prNote(changeId, change.prUrl, text), "review", workstreamId,
      { fold: `review-limit:${changeId}:${headSha}`, current, accepted }).catch(error => console.warn(`reviews: lead not notified: ${error}`));
  }

  private async sendWhileWaiting(change: Change, run: Run, fixes: StoredFinding[], retry: boolean) {
    if (!change.taskId || (run.writer !== undefined && run.writer !== change.taskId) || (run.deliveryError && !retry)) return;
    if (!await this.partialPull(change, run)) return;
    change = this.withWriter(change, run);
    const author = change.taskId;
    if (!author || (run.writer !== undefined && run.writer !== author)) return;
    const live = this.stillWaiting(change, run, retry);
    if (!live || !this.eligibleWriter(live, author, retry)) return;
    const message = this.message(live, run, author, fixes);
    run.writer = author;
    run.deliveryError = "Delivery to the writer was interrupted. Check whether the writer received the findings.";
    this.save(live, run);
    const failed = await tellWriter(this.train, live, author, message, REVIEWS_BY, live.prUrl);
    if (!this.current(live) || this.train.records.get(live.changeId)?.taskId !== author) return;
    if (failed !== undefined) {
      run.deliveryError = `Could not send blockers to writer: ${redact(oneLine(failed, 300))}`;
    } else {
      delete run.deliveryError;
      run.delivered = [...(run.delivered ?? []), ...fixes.map(deliveryKey)];
      this.note(live.changeId, `${BLOCKED}review found ${run.delivered.length} must-fix so far at ${short(run.headSha)}; sent to ${author}`);
    }
    this.save(live, run);
  }

  private async send(change: Change, run: Run) {
    const open = openFindings(run);
    let diagnostics = "";
    if (run.candidate) {
      const { red, why, pending, empty } = await ownCiRed(this.train, change.repo, change, run.candidate.baseRef);
      const waiting = pending || (why && !red.length && !(empty && await this.train.withoutCi(change, run.candidate.baseRef)));
      const pull = await this.partialPull(change, run);
      if (pull?.base.ref !== run.candidate.baseRef || !this.current(change)) return;
      const screens = await this.screens.hold(change);
      if (waiting) run.candidate.waitingSince ??= this.nowMs();
      if (screens === "wait" || (waiting && this.nowMs() - run.candidate.waitingSince! < this.train.options.ciTimeoutMs)) {
        if (open.length) await this.preview(change, run, await this.reports(change, run));
        this.save(change, run);
        return;
      }
      if (red.length) diagnostics = `\nCI also reports failures at this head: ${red.map(check => `${check.name} ${check.url ?? ""}`.trim()).join(", ")}.`;
      if (waiting) diagnostics += "\nTimed out waiting for all head checks. Check the unfinished jobs before pushing.";
      if (screens === "blocked") diagnostics += `\n${this.screens.failureText(change)}`;
    }
    change = this.withWriter(change, run);
    const author = change.taskId;
    if (!author) return this.handoff(change, run, NO_WRITER);
    if (this.host.task(author)?.state === "cancelled") return this.handoff(change, run, `Could not send blockers to writer: ${author} was cancelled.`);
    const delivered = !run.candidate && run.writer === author && run.delivered ? new Set(run.delivered) : undefined;
    const fixes = delivered ? open.filter(f => !delivered.has(deliveryKey(f))) : open;
    if (open.length) this.note(change.changeId, `${BLOCKED}review found ${open.length} must-fix at ${short(run.headSha)}; sent to ${author}`);
    const screenOnly = !open.length && run.candidate;
    if (fixes.length || screenOnly) {
      const text = screenOnly
        ? fixYourPr(this.train.promptSet(change), change, "a screen check failed twice", packetHeader(run.headSha, screenOnly) + diagnostics)
        : this.message(change, run, author, fixes) + diagnostics;
      const failed = await tellWriter(this.train, change, author, text, REVIEWS_BY, run.candidate ? change.prUrl : undefined);
      if (failed !== undefined) return this.handoff(change, run, `Could not send blockers to writer: ${redact(oneLine(failed, 300))}`);
      if (run.deliveryError && run.writer === author && this.train.records.get(change.changeId)?.taskId === author) {
        run.delivered = [...(run.delivered ?? []), ...fixes.map(deliveryKey)];
      }
    }
    delete run.deliveryError;
    run.sent = true;
    this.save(change, run);
  }

  private withWriter(change: Change, run: Run) {
    const current = this.train.withWriter(change);
    if (run.writer && current.taskId !== run.writer && [this.train.pusher(current)?.taskId, this.train.newerWriter(current, run.writer)].includes(current.taskId)) {
      this.bindWriter(current, run);
    }
    return current;
  }

  private bindWriter(change: Change, run: Run) {
    run.writer = change.taskId;
    delete run.delivered;
    delete run.sent;
    const deliveryHold = run.pending?.kind === "dispute" &&
      (run.deliveryError || run.pending.why === NO_WRITER || run.pending.why.startsWith("Could not send blockers to writer:"));
    if (deliveryHold && run.deliveryError && run.pending?.why.startsWith(`${run.deliveryError} `)) {
      this.request(run, "dispute", run.pending.why.slice(run.deliveryError.length + 1));
    } else if (deliveryHold) delete run.pending;
    delete run.deliveryError;
    this.save(change, run);
    if (deliveryHold) this.snapshot(change, run);
  }

  private async dispatchCandidate(change: Change, run: Run, pull: Pull) {
    const first = !run.candidate;
    const needSlots = !run.pending && !run.settled && run.slots.some(slot => !slot.taskId && !slot.failure);
    let noCi: boolean | undefined;
    if (!run.candidate) {
      const host = hostApi(this.train, change.repo);
      const [snapshot, withoutCi] = await Promise.all([
        Promise.all([host.commit(change.repo, run.headSha), host.branchSha(change.repo, pull.base.ref)])
          .catch(error => console.warn(`reviews: candidate for ${change.changeId} not read: ${error}`)),
        needSlots ? this.train.withoutCi(change, pull.base.ref) : undefined,
      ]);
      if (!snapshot || !this.current(change)) return;
      const [commit, base] = snapshot;
      run.candidate = { tree: commit.tree, base, baseRef: pull.base.ref };
      this.save(change, run);
      noCi = withoutCi;
    } else if (needSlots) {
      noCi = await this.train.withoutCi(change, pull.base.ref);
      if (!this.current(change)) return;
    }
    await Promise.all([
      first && this.train.startCandidateChecks(change, pull),
      this.screens.start(change, run.patchId),
      !run.pending && !run.settled && this.startSlots(change, run, pull, noCi),
    ]);
    return this.current(change);
  }

  private async round(change: Change, retryWriter = false): Promise<Verdict> {
    const patchId = change.patchId!;
    const id = change.changeId;
    if (!this.current(change)) return { kind: "pending" };
    let run = runOf(this.db, id);
    if (run?.retiring?.length) {
      await this.retire(change, run);
      if (!this.current(change)) return { kind: "pending" };
    }
    let record = getCouncil(this.db, id);
    if (!run && !record?.needsYou) {
      // Restore a reopened PR's outstanding decision before either reviews or screen checks start.
      run = await this.begin(change);
      if (!this.current(change)) return { kind: "pending" };
      record = getCouncil(this.db, id);
    }
    if (record?.needsYou) {
      const shown = record.snapshot?.ask?.choices.some(c => c.id === "merge");
      if (run && (shown !== canAccept(change, run, record.needsYou) || record.snapshot?.ask?.revision !== run.generation)) this.snapshot(change, run);
      this.limit(change, record.needsYou.why);
      return { kind: "blocked" };
    }
    const same = run?.headSha === change.headSha && run.patchId === patchId ? run : undefined;
    const frozen = same?.slots.some(slot => slot.taskId) ? !!same.candidate : this.host.frozenCandidate?.(change);
    let pull: Pull | undefined;
    if (frozen) {
      pull = await this.partialPull(change);
      if (!pull || !this.current(change)) return { kind: "pending" };
      if (same?.candidate && same.candidate.baseRef !== pull.base.ref) {
        run = await this.begin(change, run);
        delete run.previous;
      }
    } else {
      try { await this.screens.start(change, patchId); }
      catch (error) { console.warn(`reviews: screen check not started: ${error}`); return { kind: "pending" }; }
    }
    if (run && run.headSha !== change.headSha && !this.override(change)) await this.carry(change, run);
    if (!this.current(change)) return { kind: "pending" };
    const approved = this.approved(change, run);
    if (approved) {
      if (pull && run && !await this.dispatchCandidate(change, run, pull)) return { kind: "pending" };
      return this.unlessHeld(change, { kind: "ready", reviews: approved });
    }
    if (run?.settled && !run.pending && !openFindings(run).length && run.headSha === change.headSha && run.patchId === patchId) {
      // A late legacy update invalidated an approval. Preserve its claims; never trust a cached clean snapshot.
      delete run.settled;
      run = await this.begin(change, run);
    } else if (!run || run.patchId !== patchId || run.headSha !== change.headSha) run = await this.begin(change, run);
    if (!this.current(change)) return { kind: "pending" };
    if (pull && !await this.dispatchCandidate(change, run, pull)) return { kind: "pending" };
    if (!run.settled && await this.scopeReports(change, run)) this.save(change, run);
    if (!this.current(change)) return { kind: "pending" };
    change = this.withWriter(change, run);
    this.retryLegacyRefusals(change, run);
    await this.refreshFailure(change, run);
    if (run.pending?.kind === "failure") await this.substitute(change, run);
    if (!this.current(change)) return { kind: "pending" };
    if (run.candidate && run.pending?.kind === "failure") {
      await this.preview(change, run, await this.reports(change, run));
      if (!this.current(change)) return { kind: "pending" };
      this.save(change, run);
    }
    const pendingDelivery = run.deliveryError && run.pending?.kind === "dispute";
    if ((!run.pending || pendingDelivery) && !run.settled) {
      if (!run.slots.length) this.request(run, "plan", "The lead needs to choose reviewers and effort.");
      else {
        await this.startSlots(change, run);
        if (!this.current(change)) return { kind: "pending" };
        let reports = await this.reports(change, run);
        while (await this.substitute(change, run)) {
          if (!this.current(change)) return { kind: "pending" };
          await this.startSlots(change, run);
          if (!this.current(change)) return { kind: "pending" };
          reports = await this.reports(change, run);
        }
        if (run.candidate && reports.length && reports.length < run.slots.length) {
          await this.preview(change, run, reports);
          if (!this.current(change)) return { kind: "pending" };
        }
        const failures = failureWhy(run);
        if (failures) {
          this.request(run, "failure", failures);
        } else if (reports.length === run.slots.length) {
          if (run.candidate && ((await this.partialPull(change, run))?.base.ref !== run.candidate.baseRef || !this.current(change))) return { kind: "pending" };
          const { merged, disputed } = evaluateRound(reports, run.earlier, run);
          const disagreement = !run.candidate && (disputed || dissent(reports)) ? "Reviewers reported open issues. Group duplicates, send all for fixes or ask for an evidence-based recheck." : undefined;
          const stored = merged.map(toStoredFinding);
          const summary = stored.map(f => findingText(asFinding(f), undefined, f.bucket === "note" ? `${f.by}, non-blocking` : f.by)).join("\n");
          this.db.transaction(() => {
            const round = putRound(this.db, id, patchId, run!.headSha, undefined, stored, this.nowMs(), run!.retained);
            run!.settled = round.findings;
            delete run!.pending;
            const must = openFindings(run!);
            const atCap = round.round >= MAX_ROUNDS + (record?.extraRounds ?? 0);
            const previous = must.length && atCap ? listRounds(this.db, id).at(-2) : undefined;
            const falling = must.length < (previous?.findings.filter(f => f.bucket === "must").length ?? 0);
            if (falling) this.db.query("UPDATE review_councils SET extra_rounds = extra_rounds + 1 WHERE change_id = ?").run(id);
            if (must.length && atCap && !falling) {
              const why = `${must.length} must-fix findings still open after ${round.round} rounds.`;
              setNeedsYou(this.db, id, { limit: "rounds", why, patchId, headSha: change.headSha, atMs: this.nowMs() }, this.nowMs());
            } else if (must.length && !change.taskId) {
              this.request(run!, "dispute", NO_WRITER);
            } else if (must.length && (disagreement || run!.deliveryError)) {
              this.request(run!, "dispute", [run!.deliveryError, disagreement].filter(Boolean).join(" "));
            }
            this.save(change, run!);
            this.snapshot(change, run!);
          })();
          const count = openFindings(run).length;
          this.postText(change, run.headSha, count, stored.length - count, summary || "All assigned reviewers reported no blockers.");
          const hold = getCouncil(this.db, id)?.needsYou;
          if (hold) {
            this.limit(change, hold.why);
            return { kind: "blocked" };
          }
        } else if (!run.candidate && (run.deliveryError || run.slots.some(slot => slot.waiting))) {
          const atLimit = (listRounds(this.db, id).at(-1)?.round ?? 0) + 1 >= MAX_ROUNDS + (record?.extraRounds ?? 0);
          const fixes = partialFixes(run, reports);
          if (atLimit) {
            if (!run.deliveryError) await this.partialLimit(change, run, fixes);
            if (!this.current(change)) return { kind: "pending" };
          } else if (fixes.length) {
            await this.sendWhileWaiting(change, run, fixes, retryWriter);
            if (!this.current(change)) return { kind: "pending" };
            if (!run.pending && run.deliveryError) this.request(run, "dispute", run.deliveryError);
          } else if (pendingDelivery) {
            delete run.pending;
            if (change.lastError?.startsWith(NEEDS_YOU_PREFIX)) this.note(id, "Review in progress.");
          }
        }
      }
      this.save(change, run);
      this.snapshot(change, run);
    }
    if (run.pending) {
      if (change.lastError !== NEEDS_YOU_PREFIX + run.pending.why) this.note(id, NEEDS_YOU_PREFIX + run.pending.why);
      this.notify(change, run.pending.request, `Use review_read on this PR and answer its request with review_plan. ${run.pending.why}`);
      return { kind: "pending" };
    }
    if (!run.settled) return { kind: "pending" };
    if (openFindings(run).length) {
      if (!run.sent) await this.send(change, run);
      return run.pending || !run.sent ? { kind: "pending" } : { kind: "blocked" };
    }
    const reviews = this.approved(change, run);
    return reviews ? this.unlessHeld(change, { kind: "ready", reviews }) : { kind: "pending" };
  }

  async review(change: Change): Promise<Verdict> {
    return this.lock.run(async () => {
      const patchId = change.patchId ?? await this.patchFor(change, change.headSha);
      this.putPatch(change.changeId, change.headSha, patchId);
      return this.round({ ...change, patchId });
    });
  }

  async again(change: Change): Promise<Verdict> {
    return this.lock.run(() => change.patchId ? this.round(change) : { kind: "pending" as const });
  }

  async resolved(change: Change, reassigned = false): Promise<string | undefined> {
    return this.lock.run(async () => {
      if (reassigned) {
        const run = runOf(this.db, change.changeId);
        if (run) this.bindWriter(change, run);
        if (change.patchId) await this.round(change);
        return;
      }
      if (!this.blocked(change)) return undefined;
      await this.begin(change, runOf(this.db, change.changeId), "The writer disputes the findings. Check each claim on this exact head.");
      await this.round(change);
      return RESOLVED;
    });
  }

  private async evaluate(changeId: string, retryWriter = false): Promise<void> {
    const change = this.train.records.get(changeId);
    if (!change?.patchId || !["reviewing", "ci", "rebasing"].includes(change.state)) return;
    const outcome = await this.round(change, retryWriter);
    if (outcome.kind === "ready" && this.current(change) && this.train.records.get(changeId)?.state === "reviewing") {
      this.train.markReady(changeId, outcome.reviews);
    }
  }

  async handle(event: EventView): Promise<void> {
    await this.lock.run(async () => {
      const taskId = (event.data as {taskId?: unknown})?.taskId;
      if (typeof taskId !== "string") return;
      if (this.screens.owns(taskId)) {
        const id = await this.screens.ran(taskId, event.eventType !== "review.verdict");
        if (id) await this.evaluate(id);
        return;
      }
      const row = this.db.query<{change_id:string},[string]>(
        "SELECT change_id FROM review_tasks WHERE task_id = ? AND role = 'reviewer'").get(taskId);
      if (!row) return;
      const run = runOf(this.db, row.change_id);
      if (!run?.slots.some(s => s.taskId === taskId)) return;
      const current = this.train.records.get(row.change_id);
      if (current?.patchId === run.patchId && run.settled && !run.pending && !openFindings(run).length && !this.approved(current, run)) {
        this.train.pullBackToReview(row.change_id, run.patchId);
      }
      await this.evaluate(row.change_id);
      this.train.reviewRecorded();
    });
  }


  /**
   * Executes a `review_choose` choice (`round`, or person-only `merge`) on a PR stopped at the round limit,
   * or allows a person to override a lead's earlier choice while the PR is still open.
   */
  async choose(
    repo: string,
    prNumber: number,
    choice: "round" | "merge",
    actor: { by: string; isPerson: boolean; authorize: (project: ProjectRef, change: Change) => void },
    revision?: string,
  ): Promise<PrCouncil> {
    return this.lock.run(async () => {
      if (choice === "merge" && !actor.isPerson) {
        throw new ToolError("forbidden", "Only a person may choose Merge as is.", "Ask the person to choose Merge as is on the PR, or pick round.");
      }
      const change = this.train.records.openFor(repo, prNumber);
      if (!change) {
        throw new ToolError("not_found", `No open PR ${repo}#${prNumber} on the merge train.`, "pr_list shows the bot's open PRs.");
      }
      // A repo can have several bots. Check this live Change, not the bot running the shared train.
      actor.authorize(change.projectRef, change);
      const rec = getCouncil(this.db, change.changeId);
      const isOverride = rec?.needsYou === undefined && actor.isPerson && rec?.choice !== undefined && !rec.choice.isPerson;
      if (rec?.needsYou === undefined && !isOverride) {
        throw new ToolError("invalid", `${repo}#${prNumber} isn't waiting on a review choice.`, "Only a PR stopped at a review limit takes review_choose.");
      }
      const patchId = change.patchId ?? rec?.needsYou?.patchId ?? "";
      const run = runOf(this.db, change.changeId);
      if ((revision !== undefined && revision !== run?.generation) || (actor.isPerson && run?.amended && !revision)) {
        throw new ToolError("invalid", "This review changed. Reload the PR and check the current findings before choosing.");
      }
      if (choice === "merge" && !canAccept(change, run, rec?.needsYou ?? rec?.choice)) {
        throw new ToolError("invalid", "A complete review of this head is required.");
      }

      this.notified.delete(change.changeId);
      recordChoice(this.db, change.changeId, {
        choice,
        by: actor.by,
        isPerson: actor.isPerson,
        headSha: change.headSha,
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
              undefined, change.workstreamId,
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
        const council = this.snapshot(change, run!);
        await this.evaluate(change.changeId);
        this.train.kick(change.repo);
        return council;
      }

      // choice === "round" ("One more round"):
      this.train.update(change.changeId, ["reviewing"], (c) => ({
        ...c,
        lastError: `${BLOCKED}one more round granted by ${actor.by}`,
      }));

      if (run?.settled && run.headSha === change.headSha && openFindings(run).length) await this.send(change, run);
      this.train.kick(change.repo);
      const active = run ?? await this.begin(change);
      return this.snapshot(change, active);
    });
  }

  private postText(change: Change, sha: string, blocking: number, nonBlocking: number, summary: string): void {
    if (this.train.options.bench) return;
    this.posting = this.posting.then(async () => {
      try {
        await postVerdict(hostApi(this.train, change.repo), this.db, change, { sha, blocking, nonBlocking, summary });
      } catch (error) {
        console.warn(`reviews: the verdict at ${short(sha)} not posted on ${change.prUrl}: ${(error as Error).message}`);
      }
    });
  }

  posted(): Promise<void> {
    return this.posting;
  }

}

async function onBase(host: HostApi, repo: string, base: string, from: string, dropped: string[]): Promise<boolean> {
  const last = dropped.at(-1);
  if (last === undefined) return true;
  const missing = await host.range(repo, base, last);
  if (missing && missing.commits.length === 0) return true;
  const landed = await host.range(repo, from, base);
  if (!landed || landed.commits.length === 0 || landed.commits.length > LANDED_MAX) return false;
  const patches = new Set<string>();
  for (const sha of landed.commits) {
    try {
      patches.add(await host.commitPatchId(repo, sha));
    } catch {}
  }
  if (patches.has(await host.patchIdFrom(repo, from, last))) return true;
  for (const sha of dropped) if (!patches.has(await host.commitPatchId(repo, sha))) return false;
  return true;
}

/** The train with its review gate: the gate holds the train, so it can mark Changes ready. */
export function withReviews(train: Train, host: TrainHost): Reviews {
  const reviews = new Reviews(host, train);
  train.gate = reviews;
  return reviews;
}

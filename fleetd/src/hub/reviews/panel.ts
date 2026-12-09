// The review panel on a Change's patch (D839; its rules in panel_rules.ts). The review gate (service.ts) starts it
// beside the reviewer of a full review, reads its state, and sends the writer one merged verdict once it has settled.
//
// - Which patches: the first full review of a Change whose bot's Review is Thorough, or Auto and the PR looks risky
//   (`riskOf`), decided once per patch and kept in `review_panels`. A later patch reruns only the extra lanes whose own
//   finding blocked, on what changed; the lead resolving findings starts the panel afresh.
// - Lanes: a breaker on the default profile; a second opinion on the bot's second-opinion model, when one is usable
//   (else the panel runs without it, and the note says so); a check per second-opinion blocking finding no other lane
//   found and nothing reproduced.
// - A PR merges only once every lane of its panel reported a verdict. A lane whose task ended without one (its
//   reviewer's computer never started, or it stopped short) starts again as a new task, placed afresh; one a usage or
//   rate limit stopped starts again once the limit has reset, and that is no try. A lane out of tries (`LANE_TRIES`),
//   or that can't start at all, holds the PR (an `unrun` row): one plain line on the Change names it and why, its lead
//   is woken once, and the panel's comment lists only the lanes that reported and names the one that didn't. Enqueued
//   again by its lead, a held lane starts again; a new head decides its panel afresh. A check that can't finish
//   refutes its finding, as the reviewer alone would have passed it.
import type { Database } from "bun:sqlite";
import { checkAfterMs } from "../usage/state.ts";
import type { Change } from "../../shared/contracts.ts";
import type { TrainHost } from "../train/host.ts";
import type { MergeFile } from "../train/merge_rules.ts";
import type { PromptSetLike } from "../train/prompts.ts";
import type { Train } from "../train/service.ts";
import { findingText, where } from "./finding_text.ts";
import {
  type CheckAnswer,
  EXTRA_LANES,
  type ExtraLane,
  type Lane,
  LANE_WORDS,
  type LaneVerdict,
  type Merged,
  mergeFindings,
  needsCheck,
  panelWhy,
  REVERT_DAYS,
  riskOf,
} from "./panel_rules.ts";
import { oneLine, revertBar, reviewPrompt, reviewTitle, unsureLine } from "./rules.ts";
import type { LimitStop } from "./endings.ts";
import type { ReviewFinding } from "./verdict_input.ts";

/** How often a lane starts on one patch, limits aside, before it holds the PR. */
export const LANE_TRIES = 2;
const DAY_MS = 24 * 60 * 60_000;
/** The most reverts whose files are read for one decision. */
const REVERTS_READ = 20;

/**
 * A lane's rows on a patch: its tasks, `panel` (`panel_limited` once a usage or rate limit stopped it), and the row that
 * holds the PR once the lane can't run, `unrun` (`dropped` before: a lane given up on, which now holds it too).
 */
const LANE_ROLES = ["panel", "panel_limited", "unrun", "dropped"];
const HELD_ROLES = ["unrun", "dropped"];
/** The Change's line while a lane that couldn't run holds it. */
export const HELD_PREFIX = "held: ";

/** What the gate gives the panel. */
export type PanelGate = {
  db: Database;
  host: TrainHost;
  train: Train;
  by: string;
  note(changeId: string, text: string): void;
  /** The Change's line now. */
  lastError(changeId: string): string | undefined;
  wakeLead(change: Change, text: string): Promise<void>;
};

/** A lane of the panel that didn't report and can't now: why, in words. */
export type Missing = { lane: ExtraLane; why: string };

/** A patch's panel as decided: its extra lanes, why it runs, and what it runs without. */
export type PanelRow = { lanes: ExtraLane[]; why: string; note?: string };

/** Where a patch's panel stands. */
export type PanelState = {
  /** Every lane reported or is held, and every check answered: its verdict is posted. */
  settled: boolean;
  /** Every lane reported, and every check answered: only then may the PR merge. */
  complete: boolean;
  /** The lanes held: they couldn't run. */
  missing: Missing[];
  merged: Merged[];
  /** A merged finding that counts blocks the patch. */
  blocks: boolean;
};

const laneOf = (v: string | null | undefined): Lane => (v === "breaker" || v === "second" || v === "check" ? v : "reviewer");
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const isTask = (id: string) => /^T\d+$/.test(id);

/** The Change's line while `lane` holds it. */
export const heldLine = (lane: Lane, why: string) =>
  `${HELD_PREFIX}${LANE_WORDS[lane]} couldn't run (${why}), so this PR doesn't merge until it reports; enqueue it again to start it again`;

/** The panel's lanes that reported, and each that didn't named with why, for its comment's head. */
export function panelHead(lanes: ExtraLane[], missing: Missing[], why: string, note: string | undefined): string {
  const listed = ["the reviewer", ...lanes.filter((l) => !missing.some((m) => m.lane === l)).map((l) => LANE_WORDS[l])].join(", ");
  const unrun = missing.map((m) => `${capital(LANE_WORDS[m.lane])} didn't report (${m.why}): this PR doesn't merge until it does.`);
  return [`Review panel (${listed}), as ${why}${note ? `. ${note}` : ""}.`, ...unrun].join(" ");
}

export class Panel {
  /** Each culprit commit's files, read once. */
  private readonly culpritFiles = new Map<string, string[]>();

  constructor(private readonly g: PanelGate) {}

  private get db(): Database {
    return this.g.db;
  }

  /** When each lane task a usage or rate limit stopped may start again. */
  private readonly limitedUntil = new Map<string, number>();

  /** The patch's panel, once decided; undefined for a patch that has none. */
  row(changeId: string, patchId: string): PanelRow | undefined {
    const r = this.db
      .query<{ lanes: string; why: string; note: string | null }, [string, string]>("SELECT lanes, why, note FROM review_panels WHERE change_id = ?1 AND patch_id = ?2")
      .get(changeId, patchId);
    if (!r) return undefined;
    const lanes = r.lanes.split(",").filter((l): l is ExtraLane => (EXTRA_LANES as readonly string[]).includes(l));
    return { lanes, why: r.why, ...(r.note !== null ? { note: r.note } : {}) };
  }

  /** The patch's lane tasks (not the reviewer), oldest first, with their role. */
  private tasks(changeId: string, patchId: string, lane: Lane): { taskId: string; role: string }[] {
    return this.db
      .query<{ task_id: string; role: string }, [string, string, string]>(
        "SELECT task_id, role FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND lane = ?3 ORDER BY rowid",
      )
      .all(changeId, patchId, lane)
      .map((r) => ({ taskId: r.task_id, role: r.role }));
  }

  private bound(taskId: string, patchId: string): boolean {
    return this.db.query("SELECT 1 FROM review_bindings WHERE task_id = ?1 AND patch_id = ?2 LIMIT 1").get(taskId, patchId) !== null;
  }

  private live(taskId: string): boolean {
    const t = this.g.host.task(taskId);
    return t === undefined || !["done", "failed", "cancelled"].includes(t.state);
  }

  /** The newest verdict `taskId` bound to the patch, its findings listed (an older counts-only one made into one). */
  private verdictOf(taskId: string, patchId: string): ReviewFinding[] | undefined {
    const b = this.db
      .query<{ pr_head_sha: string }, [string, string]>("SELECT pr_head_sha FROM review_bindings WHERE task_id = ?1 AND patch_id = ?2 ORDER BY rowid DESC LIMIT 1")
      .get(taskId, patchId);
    if (!b) return undefined;
    const row = this.db
      .query<{ data: string }, [string, string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 AND sha = ?2 ORDER BY n DESC LIMIT 1")
      .get(taskId, b.pr_head_sha);
    try {
      const v = row ? (JSON.parse(row.data) as { findings?: ReviewFinding[]; blocking?: number; summary?: string }) : undefined;
      if (Array.isArray(v?.findings)) return v.findings;
      // A verdict that listed nothing but blocked: one finding of its summary, so the reviewer's still blocks.
      if ((v?.blocking ?? 0) > 0) return [{ severity: "blocking", claim: oneLine(v?.summary ?? "", 1000) || "(no summary)" }];
    } catch {}
    return [];
  }

  /** Every lane's verdict on the patch: the reviewer's (any that counts) and each extra lane's. */
  private verdicts(changeId: string, patchId: string): LaneVerdict[] {
    const rows = this.db
      .query<{ task_id: string; lane: string | null }, [string, string]>(
        `SELECT DISTINCT t.task_id, t.lane FROM review_tasks t JOIN review_bindings b ON b.task_id = t.task_id
           WHERE t.change_id = ?1 AND b.patch_id = ?2 AND t.role NOT IN ('resolved', 'superseded') AND COALESCE(t.lane, 'reviewer') != 'check'
           ORDER BY t.rowid`,
      )
      .all(changeId, patchId);
    return rows.map((r) => ({ taskId: r.task_id, lane: laneOf(r.lane), findings: this.verdictOf(r.task_id, patchId) ?? [] }));
  }

  private checks(): CheckAnswer[] {
    return this.db
      .query<{ task_id: string; n: number; outcome: string | null; why: string | null }, []>("SELECT task_id, n, outcome, why FROM review_checks")
      .all()
      .map((r) => ({
        taskId: r.task_id,
        n: r.n,
        ...(r.outcome === "upheld" || r.outcome === "refuted" ? { outcome: r.outcome } : {}),
        ...(r.why !== null ? { why: r.why } : {}),
      }));
  }

  /** The patch's findings merged, whatever the panel's state. */
  merged(changeId: string, patchId: string): Merged[] {
    return mergeFindings(this.verdicts(changeId, patchId), this.checks());
  }

  /** One lane's rows on the patch, oldest first: its tasks, and the row that holds it. */
  private laneRows(changeId: string, patchId: string, lane: Lane): { taskId: string; role: string }[] {
    return this.tasks(changeId, patchId, lane).filter((t) => LANE_ROLES.includes(t.role));
  }

  /** How a lane stands on the patch: reported (a task of it bound a verdict), held (why), or neither yet. */
  private standing(changeId: string, patchId: string, lane: Lane): { reported: boolean; held?: string } {
    const rows = this.laneRows(changeId, patchId, lane);
    if (rows.some((t) => isTask(t.taskId) && this.bound(t.taskId, patchId))) return { reported: true };
    if (!rows.some((t) => HELD_ROLES.includes(t.role))) return { reported: false };
    return { reported: false, held: this.heldWhy(rows.filter((t) => t.role === "panel" || t.role === "dropped")) };
  }

  /** Why a held lane couldn't run, from its last task's end; a lane that never had one couldn't start. */
  private heldWhy(tasks: { taskId: string }[]): string {
    const last = tasks.filter((t) => isTask(t.taskId)).at(-1);
    if (last === undefined) return "it couldn't start";
    const t = this.g.host.task(last.taskId);
    const tries = `${tasks.length} ${tasks.length === 1 ? "try" : "tries"}`;
    if (t?.state !== "failed") return `${last.taskId} ended without a verdict, ${tries}`;
    const said = oneLine((t.resultTail ?? "").replace(/^\[[a-z_]+\] /gm, "").trim().split("\n").filter(Boolean).at(-1) ?? "", 200);
    return said ? `${last.taskId} failed: ${said}` : `${last.taskId} failed, ${tries}`;
  }

  /** Why a lane that just failed to start holds the PR: its last task's end, or that it couldn't start at all. */
  private notStarted(changeId: string, patchId: string, lane: Lane): string {
    const tasks = this.laneRows(changeId, patchId, lane).filter((t) => t.role === "panel" && isTask(t.taskId));
    return tasks.length > 0 ? this.heldWhy(tasks) : "it couldn't start";
  }

  /** Whether each lane of the patch's panel bound a verdict to it; a held lane didn't. */
  private reported(changeId: string, patchId: string): boolean {
    const row = this.row(changeId, patchId);
    if (!row) return false;
    return row.lanes.every((lane) => this.standing(changeId, patchId, lane).reported);
  }

  /** Where the patch's panel stands; undefined for a patch with none. */
  state(changeId: string, patchId: string): PanelState | undefined {
    const row = this.row(changeId, patchId);
    if (!row) return undefined;
    const merged = this.merged(changeId, patchId);
    const missing: Missing[] = [];
    let concluded = true;
    for (const lane of row.lanes) {
      const s = this.standing(changeId, patchId, lane);
      if (s.reported) continue;
      if (s.held !== undefined) missing.push({ lane, why: s.held });
      else concluded = false;
    }
    const checked = needsCheck(merged).length === 0;
    return { settled: concluded && checked, complete: concluded && missing.length === 0 && checked, missing, merged, blocks: merged.some((m) => m.counts) };
  }

  /**
   * Decides the patch's panel when its reviewer starts a full review: a row, and its lanes started. `body` is the PR's
   * description. Nothing for a patch already decided, nor for a bot on Standard.
   */
  async start(change: Change, patchId: string, body: string | null | undefined, reviewedSha: string | undefined): Promise<void> {
    if (this.row(change.changeId, patchId)) return;
    const earlier = this.db
      .query<{ patch_id: string }, [string, string]>("SELECT patch_id FROM review_panels WHERE change_id = ?1 AND patch_id != ?2 ORDER BY rowid DESC LIMIT 1")
      .get(change.changeId, patchId);
    let lanes: ExtraLane[];
    let why: string | undefined;
    const resolvedHere = this.db.query("SELECT 1 FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'resolved' LIMIT 1").get(change.changeId, patchId) !== null;
    // An earlier head's panel counts only once each of its lanes reported: one the writer's push overtook (its lanes
    // superseded before they reported), or a lane that couldn't run, never reviewed anything, so this head is decided
    // afresh.
    const later = earlier !== undefined && earlier !== null && !resolvedHere && this.reported(change.changeId, earlier.patch_id);
    if (later) {
      // A later head: only the lanes whose own finding blocked look again, at what changed.
      const merged = this.merged(change.changeId, earlier.patch_id);
      lanes = EXTRA_LANES.filter((lane) => merged.some((m) => m.counts && m.why !== "reviewer" && m.foundBy.includes(lane)));
      why = lanes.length > 0 ? "its own finding blocked the last head" : undefined;
    } else {
      const level = this.g.host.reviewLevel?.(change.projectRef) ?? "standard";
      const risky = level === "auto" ? await this.risk(change, body) : undefined;
      why = panelWhy(level, () => risky);
      lanes = [...EXTRA_LANES];
      // A fresh panel reviews the whole PR, not what changed since the reviewer's last head.
      reviewedSha = undefined;
    }
    if (why === undefined || lanes.length === 0) return;
    const second = this.g.host.secondOpinion?.(change.projectRef);
    let note: string | undefined;
    if (lanes.includes("second") && second?.profile === undefined) {
      lanes = lanes.filter((l) => l !== "second");
      note = second?.line ?? "No model can give one, so no second opinion.";
    }
    if (lanes.length === 0) return;
    this.db
      .query("INSERT OR IGNORE INTO review_panels (change_id, patch_id, lanes, why, note) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(change.changeId, patchId, lanes.join(","), why, note ?? null);
    this.g.note(change.changeId, `review panel: ${lanes.map((l) => LANE_WORDS[l]).join(" and ")} beside the reviewer, as ${why}${note ? `; ${note}` : ""}`);
    for (const lane of lanes) {
      // One that fails to start starts again at once, placed afresh; failing again, it holds the PR.
      if (await this.spawn(change, patchId, lane, reviewedSha, second?.profile)) continue;
      if (await this.spawn(change, patchId, lane, reviewedSha, second?.profile)) continue;
      await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
    }
  }

  /** Why Auto gives the PR the panel, from GitHub; undefined when it isn't risky, or GitHub didn't say. */
  private async risk(change: Change, body: string | null | undefined): Promise<string | undefined> {
    const github = this.g.train.github;
    let files: MergeFile[] = [];
    let changedLines: number | undefined;
    try {
      files = (await github.pullFiles(change.repo, change.prNumber)) ?? [];
      const pull = (await github.pull(change.repo, change.prNumber)) as { additions?: unknown; deletions?: unknown };
      if (typeof pull.additions === "number" && typeof pull.deletions === "number") changedLines = pull.additions + pull.deletions;
    } catch (error) {
      console.warn(`reviews: the panel's risk of ${change.changeId} not read: ${(error as Error).message}`);
    }
    const author = change.taskId === undefined ? undefined : this.g.host.task(change.taskId);
    const unsure = unsureLine(body);
    return riskOf({
      files,
      ...(changedLines !== undefined ? { changedLines } : {}),
      ...(unsure !== undefined ? { unsure } : {}),
      ...(author?.profile !== undefined ? { writerProfile: author.profile } : {}),
      ...(this.g.host.defaultProfile?.(change.projectRef) !== undefined ? { defaultProfile: this.g.host.defaultProfile!(change.projectRef)! } : {}),
      revertedFiles: await this.revertedFiles(change.repo),
    });
  }

  /** The files of the commits the train reverted on `repo` in the last REVERT_DAYS days. */
  private async revertedFiles(repo: string): Promise<string[]> {
    let culprits: string[];
    try {
      culprits = this.db
        .query<{ culprit_sha: string }, [string, number]>("SELECT culprit_sha FROM train_reverts WHERE repo = ?1 AND at_ms >= ?2 ORDER BY at_ms DESC LIMIT " + REVERTS_READ)
        .all(repo, this.g.train.nowMs() - REVERT_DAYS * DAY_MS)
        .map((r) => r.culprit_sha);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const sha of culprits) {
      let files = this.culpritFiles.get(sha);
      if (files === undefined) {
        try {
          const r = await this.g.train.github.exchange("GET", `repos/${repo}/commits/${sha}`, "Accept: application/vnd.github+json");
          files = r.ok ? ((JSON.parse(r.text) as { files?: { filename?: unknown }[] }).files ?? []).flatMap((f) => (typeof f.filename === "string" ? [f.filename] : [])) : [];
        } catch {
          files = [];
        }
        this.culpritFiles.set(sha, files);
      }
      out.push(...files);
    }
    return out;
  }

  /** Starts one lane's task on the patch; false when it couldn't start. */
  private async spawn(change: Change, patchId: string, lane: ExtraLane, reviewedSha: string | undefined, secondProfile: string | undefined): Promise<boolean> {
    const set = this.g.train.prompts.current(change.projectRef);
    const pull = await this.pull(change);
    const body = pull?.body;
    const vars = { prUrl: change.prUrl, repo: change.repo, prNumber: change.prNumber, headSha: change.headSha };
    const revert = this.g.train.records.revertIn(change.repo, change.prNumber);
    let prompt: string;
    if (lane === "breaker") {
      const parts = [set.render("review.breaker", vars), ...revertBar(set, revert)];
      const unsure = unsureLine(body);
      if (unsure !== undefined) parts.push(set.render("review.unsure", { unsure }));
      if (reviewedSha !== undefined && reviewedSha !== change.headSha) parts.push(set.render("review.delta", { reviewedSha, headSha: change.headSha }));
      prompt = parts.join("\n\n");
    } else {
      prompt = `${reviewPrompt(set, change, reviewedSha, body, revert)}\n\n${set.render("review.second", {})}`;
    }
    const title = lane === "breaker" ? breakingTitle(pull?.title, change.prNumber) : secondTitle(pull?.title, change.prNumber);
    return this.start1(change, patchId, lane, title, prompt, lane === "second" ? secondProfile : undefined);
  }

  private async pull(change: Change): Promise<{ title: string; body?: string | null } | undefined> {
    try {
      return await this.g.train.github.pull(change.repo, change.prNumber);
    } catch {
      return undefined;
    }
  }

  private async start1(change: Change, patchId: string, lane: Lane, title: string, prompt: string, profile: string | undefined): Promise<boolean> {
    let task;
    try {
      task = await this.g.host.spawnReview({
        projectRef: change.projectRef,
        by: this.g.by,
        workstreamId: change.workstreamId,
        title,
        prompt,
        pr: change.prUrl,
        ...(profile !== undefined ? { profile } : {}),
      });
    } catch (error) {
      this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} didn't start: ${(error as Error).message}`);
      return false;
    }
    if (task.state === "failed") {
      this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} ${task.taskId} failed to start: ${task.resultTail ?? ""}`);
      // A lane's counts as a try, and its end says why the lane holds the PR if it can't start again.
      if (lane !== "check" && task.taskId !== "") {
        this.db
          .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'panel', ?3, ?4)")
          .run(task.taskId, change.changeId, patchId, lane);
      }
      return false;
    }
    this.db
      .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'panel', ?3, ?4)")
      .run(task.taskId, change.changeId, patchId, lane);
    return task.taskId !== "";
  }

  /**
   * Moves the patch's panel on: a lane whose task ended without a verdict starts again as a new task, once, then holds
   * the PR; one a usage or rate limit stopped starts again once the limit has reset, no try. Each blocking finding that
   * needs a check gets one.
   */
  async advance(change: Change, patchId: string): Promise<void> {
    const row = this.row(change.changeId, patchId);
    if (!row) return;
    for (const lane of row.lanes) {
      const rows = this.laneRows(change.changeId, patchId, lane);
      // Held: it stays so until its lead enqueues it again or a new head comes.
      if (rows.some((t) => HELD_ROLES.includes(t.role))) continue;
      const tasks = rows.filter((t) => t.role === "panel" || t.role === "panel_limited");
      if (tasks.some((t) => this.bound(t.taskId, patchId) || this.live(t.taskId))) continue;
      const last = tasks.at(-1);
      if (last === undefined) continue;
      if (last.role === "panel_limited") {
        if (this.g.train.nowMs() < (this.limitedUntil.get(last.taskId) ?? 0)) continue;
      } else if (tasks.filter((t) => t.role === "panel").length >= LANE_TRIES) {
        await this.hold(change, patchId, lane, this.heldWhy(tasks.filter((t) => t.role === "panel")));
        continue;
      }
      // Started again as a new task, which its placement puts where it can run.
      const reviewed = this.reviewedBefore(change.changeId, patchId);
      const started = await this.spawn(change, patchId, lane, reviewed, this.g.host.secondOpinion?.(change.projectRef)?.profile);
      if (!started) await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
    }
    for (const m of needsCheck(this.merged(change.changeId, patchId))) await this.check(change, patchId, m);
    // A held lane's line stays the Change's over another lane's note since (a limit's): it is why the PR doesn't merge.
    const held = this.state(change.changeId, patchId)?.missing[0];
    if (held !== undefined && this.g.lastError(change.changeId)?.startsWith("review panel: ")) this.g.note(change.changeId, heldLine(held.lane, held.why));
  }

  /** The head the Change's last review before this patch reviewed, for a delta. */
  private reviewedBefore(changeId: string, patchId: string): string | undefined {
    return this.db
      .query<{ pr_head_sha: string }, [string, string]>(
        `SELECT b.pr_head_sha FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND b.patch_id != ?2 ORDER BY b.rowid DESC LIMIT 1`,
      )
      .get(changeId, patchId)?.pr_head_sha;
  }

  /** Starts the check of one extra lane's finding, once; one that can't start refutes it, so it never holds the PR. */
  private async check(change: Change, patchId: string, m: Merged): Promise<void> {
    const fresh = this.db.query("INSERT OR IGNORE INTO review_checks (task_id, n) VALUES (?1, ?2)").run(m.taskId, m.n).changes === 1;
    if (!fresh) {
      // Its check ended without answering: refuted, as the reviewer alone would have passed it.
      const row = this.db.query<{ check_task: string | null; outcome: string | null }, [string, number]>("SELECT check_task, outcome FROM review_checks WHERE task_id = ?1 AND n = ?2").get(m.taskId, m.n);
      if (row && row.outcome === null && row.check_task !== null && !this.live(row.check_task) && !this.bound(row.check_task, patchId)) {
        this.answer(m.taskId, m.n, "refuted", "its check ended without an answer");
      }
      return;
    }
    const set = this.g.train.prompts.current(change.projectRef);
    const checked = set.render("review.check", {
      prUrl: change.prUrl,
      repo: change.repo,
      prNumber: change.prNumber,
      headSha: change.headSha,
      finding: findingText(m.finding, undefined),
    });
    // A train revert's finding is checked against its own bar too, never the reverted PR's brief.
    const prompt = [checked, ...revertBar(set, this.g.train.records.revertIn(change.repo, change.prNumber))].join("\n\n");
    const at = where(m.finding);
    const title = oneLine(`Checking a finding${at !== undefined ? ` at ${at}` : ""} on PR #${change.prNumber}`, 80);
    const before = this.tasks(change.changeId, patchId, "check").map((t) => t.taskId);
    const started = await this.start1(change, patchId, "check", title, prompt, undefined);
    const task = this.tasks(change.changeId, patchId, "check").find((t) => !before.includes(t.taskId))?.taskId;
    if (!started || task === undefined) return this.answer(m.taskId, m.n, "refuted", "its check couldn't start");
    this.db.query("UPDATE review_checks SET check_task = ?3 WHERE task_id = ?1 AND n = ?2").run(m.taskId, m.n, task);
  }

  private answer(taskId: string, n: number, outcome: "upheld" | "refuted", why: string): void {
    this.db
      .query("UPDATE review_checks SET outcome = ?3, why = ?4, at_ms = ?5 WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL")
      .run(taskId, n, outcome, why, this.g.train.nowMs());
  }

  /** A check's verdict: a blocking finding upholds the one it checked, none refutes it, the summary saying why. */
  answered(checkTask: string, blocking: number, summary: string): void {
    const row = this.db.query<{ task_id: string; n: number }, [string]>("SELECT task_id, n FROM review_checks WHERE check_task = ?1").get(checkTask);
    if (!row) return;
    this.answer(row.task_id, row.n, blocking > 0 ? "upheld" : "refuted", oneLine(summary, 300));
  }

  /**
   * A lane task ended without a verdict: one a usage or rate limit stopped starts again once it has reset, and is no
   * try; else `advance` starts it again or holds the PR. A check's refutes its finding.
   */
  ended(change: Change, patchId: string, taskId: string, lane: Lane, limit: LimitStop | undefined): void {
    if (lane === "check") {
      const row = this.db.query<{ task_id: string; n: number }, [string]>("SELECT task_id, n FROM review_checks WHERE check_task = ?1").get(taskId);
      if (row) this.answer(row.task_id, row.n, "refuted", limit ? "a usage limit stopped its check" : "its check ended without an answer");
      return;
    }
    if (!limit) return;
    this.db.query("UPDATE review_tasks SET role = 'panel_limited' WHERE task_id = ?1 AND role = 'panel'").run(taskId);
    const limited = this.tasks(change.changeId, patchId, lane).filter((t) => t.role === "panel_limited").length;
    const at = limit.resetMs ?? this.g.train.nowMs() + checkAfterMs(limited - 1);
    this.limitedUntil.set(taskId, at);
    this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} ${taskId} was stopped by a usage or rate limit; it starts again at ${new Date(at).toISOString()}, and the PR waits for it`);
  }

  /** A lane that can't run holds the PR, by a row of its own: its line once on the Change, and its lead woken once. */
  private async hold(change: Change, patchId: string, lane: Lane, why: string): Promise<void> {
    const id = `unrun:${change.changeId}:${patchId}:${lane}`;
    const first = this.db.query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'unrun', ?3, ?4)").run(id, change.changeId, patchId, lane).changes === 1;
    if (!first) return;
    const line = heldLine(lane, why);
    this.g.note(change.changeId, line);
    try {
      await this.g.wakeLead(change, line);
    } catch (error) {
      console.warn(`reviews: the lead of ${change.changeId} not woken for its held panel: ${(error as Error).message}`);
    }
  }

  /**
   * Its lead enqueued the Change again while a lane of the patch's panel holds it: each held lane starts again, as a
   * new task, with its tries counted afresh (one that never had a task too); still unable to start, it holds the PR
   * again. False when no lane holds it.
   */
  async retryHeld(change: Change, patchId: string): Promise<boolean> {
    const row = this.row(change.changeId, patchId);
    if (!row) return false;
    const held = row.lanes.filter((lane) => {
      const s = this.standing(change.changeId, patchId, lane);
      return !s.reported && s.held !== undefined;
    });
    if (held.length === 0) return false;
    for (const lane of held) {
      // Its hold row goes, so failing again holds the PR again, saying so; its tasks count no more.
      for (const t of this.laneRows(change.changeId, patchId, lane)) {
        if (t.role === "unrun") this.db.query("DELETE FROM review_tasks WHERE task_id = ?1").run(t.taskId);
        else this.db.query("UPDATE review_tasks SET role = 'resolved' WHERE task_id = ?1").run(t.taskId);
      }
      const reviewed = this.reviewedBefore(change.changeId, patchId);
      const started = await this.spawn(change, patchId, lane, reviewed, this.g.host.secondOpinion?.(change.projectRef)?.profile);
      if (!started) await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
    }
    return true;
  }

  /** The lead resolved the patch's findings: its panel starts afresh with the next reviewer. */
  reset(changeId: string, patchId: string): void {
    this.db.transaction(() => {
      this.db.query("UPDATE review_tasks SET role = 'resolved' WHERE change_id = ?1 AND patch_id = ?2 AND lane IS NOT NULL").run(changeId, patchId);
      this.db.query("DELETE FROM review_panels WHERE change_id = ?1 AND patch_id = ?2").run(changeId, patchId);
    })();
  }

  /** The earlier rounds' reproductions that blocked: the reviewer of a new head runs each again. */
  reprosBefore(changeId: string, patchId: string): Merged[] {
    const earlier = this.db
      .query<{ patch_id: string }, [string, string]>("SELECT patch_id FROM review_panels WHERE change_id = ?1 AND patch_id != ?2 ORDER BY rowid DESC LIMIT 1")
      .get(changeId, patchId);
    if (!earlier) return [];
    return this.merged(changeId, earlier.patch_id).filter((m) => m.counts && m.finding.repro !== undefined);
  }

  /** The reviewer's part that runs `repros` again. */
  static reprosPrompt(set: PromptSetLike, repros: Merged[]): string {
    return set.render("review.repros", { repros: repros.map((m) => findingText(m.finding, undefined)).join("\n") });
  }
}

const breakingTitle = (prTitle: string | undefined, n: number) => reviewTitle(prTitle, n).replace(/^Checking/, "Breaking");
const secondTitle = (prTitle: string | undefined, n: number) => reviewTitle(prTitle, n).replace(/^Checking/, "Second opinion on");

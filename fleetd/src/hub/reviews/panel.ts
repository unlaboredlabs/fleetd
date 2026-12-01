// The review panel on a Change's patch (D839; its rules in panel_rules.ts). The review gate (service.ts) starts it
// beside the reviewer of a full review, reads its state, and sends the writer one merged verdict once it has settled.
//
// - Which patches: the first full review of a Change whose bot's Review is Thorough, or Auto and the PR looks risky
//   (`riskOf`), decided once per patch and kept in `review_panels`. A later patch reruns only the extra lanes whose own
//   finding blocked, on what changed; the lead resolving findings starts the panel afresh.
// - Lanes: a breaker on the default profile; a second opinion on the bot's second-opinion profile, when one is usable
//   (else the panel runs without it, and the note says so); a check per second-opinion blocking finding no other lane
//   found and nothing reproduced.
// - Never weaker than Standard, and never held for hours: a lane that ends twice without a verdict, or that a usage or
//   rate limit stops, is dropped for the patch with a note, and a check that can't finish refutes its finding.
import type { Database } from "bun:sqlite";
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
import { oneLine, reviewPrompt, reviewTitle, unsureLine } from "./rules.ts";
import type { ReviewFinding } from "./verdict_input.ts";

/** How often a lane starts on one patch before it is dropped. */
export const LANE_TRIES = 2;
const DAY_MS = 24 * 60 * 60_000;
/** The most reverts whose files are read for one decision. */
const REVERTS_READ = 20;

/** What the gate gives the panel. */
export type PanelGate = {
  db: Database;
  host: TrainHost;
  train: Train;
  by: string;
  note(changeId: string, text: string): void;
};

/** A patch's panel as decided: its extra lanes, why it runs, and what it runs without. */
export type PanelRow = { lanes: ExtraLane[]; why: string; note?: string };

/** Where a patch's panel stands. */
export type PanelState = {
  /** Every lane reported or was dropped, and every check answered. */
  settled: boolean;
  merged: Merged[];
  /** A merged finding that counts blocks the patch. */
  blocks: boolean;
};

const laneOf = (v: string | null | undefined): Lane => (v === "breaker" || v === "second" || v === "check" ? v : "reviewer");

export class Panel {
  /** Each culprit commit's files, read once. */
  private readonly culpritFiles = new Map<string, string[]>();

  constructor(private readonly g: PanelGate) {}

  private get db(): Database {
    return this.g.db;
  }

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

  /** Whether each lane of the patch's panel bound a verdict to it or was dropped. */
  private reported(changeId: string, patchId: string): boolean {
    const row = this.row(changeId, patchId);
    if (!row) return false;
    return row.lanes.every((lane) => this.tasks(changeId, patchId, lane).some((t) => t.role === "dropped" || (t.role === "panel" && this.bound(t.taskId, patchId))));
  }

  /** Where the patch's panel stands; undefined for a patch with none. */
  state(changeId: string, patchId: string): PanelState | undefined {
    const row = this.row(changeId, patchId);
    if (!row) return undefined;
    const merged = this.merged(changeId, patchId);
    const lanesIn = row.lanes.every((lane) => {
      const tasks = this.tasks(changeId, patchId, lane).filter((t) => t.role === "panel" || t.role === "dropped");
      return tasks.some((t) => t.role === "dropped" || this.bound(t.taskId, patchId)) || tasks.length === 0;
    });
    const settled = lanesIn && needsCheck(merged).length === 0;
    return { settled, merged, blocks: merged.some((m) => m.counts) };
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
    // An earlier head's panel counts only once each of its lanes reported or was dropped: one the writer's push
    // overtook (its lanes superseded before they reported) never reviewed anything, so this head is decided afresh.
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
      note = second?.line ?? "No profile on another provider, so no second opinion.";
    }
    if (lanes.length === 0) return;
    this.db
      .query("INSERT OR IGNORE INTO review_panels (change_id, patch_id, lanes, why, note) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(change.changeId, patchId, lanes.join(","), why, note ?? null);
    this.g.note(change.changeId, `review panel: ${lanes.map((l) => LANE_WORDS[l]).join(" and ")} beside the reviewer, as ${why}${note ? `; ${note}` : ""}`);
    for (const lane of lanes) {
      if (!(await this.spawn(change, patchId, lane, reviewedSha, second?.profile))) this.dropLane(change, patchId, lane, "it couldn't start");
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
      ...(this.g.host.defaultProfile?.() !== undefined ? { defaultProfile: this.g.host.defaultProfile!()! } : {}),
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
    let prompt: string;
    if (lane === "breaker") {
      const parts = [set.render("review.breaker", vars)];
      const unsure = unsureLine(body);
      if (unsure !== undefined) parts.push(set.render("review.unsure", { unsure }));
      if (reviewedSha !== undefined && reviewedSha !== change.headSha) parts.push(set.render("review.delta", { reviewedSha, headSha: change.headSha }));
      prompt = parts.join("\n\n");
    } else {
      prompt = `${reviewPrompt(set, change, reviewedSha, body)}\n\n${set.render("review.second", {})}`;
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
      return false;
    }
    this.db
      .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'panel', ?3, ?4)")
      .run(task.taskId, change.changeId, patchId, lane);
    return task.taskId !== "";
  }

  /**
   * Moves the patch's panel on: a lane that ended without a verdict starts again once, then is dropped; each blocking
   * finding that needs a check gets one.
   */
  async advance(change: Change, patchId: string): Promise<void> {
    const row = this.row(change.changeId, patchId);
    if (!row) return;
    for (const lane of row.lanes) {
      const tasks = this.tasks(change.changeId, patchId, lane).filter((t) => t.role === "panel" || t.role === "dropped");
      if (tasks.some((t) => t.role === "dropped" || this.bound(t.taskId, patchId) || this.live(t.taskId))) continue;
      if (tasks.length >= LANE_TRIES) {
        this.drop(change, tasks.at(-1)!.taskId, lane, `it ended without a verdict ${tasks.length} times`);
        continue;
      }
      const reviewed = this.reviewedBefore(change.changeId, patchId);
      const started = await this.spawn(change, patchId, lane, reviewed, this.g.host.secondOpinion?.(change.projectRef)?.profile);
      // One that can't start again is dropped, so it never holds the PR.
      if (!started) this.dropLane(change, patchId, lane, "it couldn't start again");
    }
    for (const m of needsCheck(this.merged(change.changeId, patchId))) await this.check(change, patchId, m);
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
    const prompt = set.render("review.check", {
      prUrl: change.prUrl,
      repo: change.repo,
      prNumber: change.prNumber,
      headSha: change.headSha,
      finding: findingText(m.finding, undefined),
    });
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

  /** A lane task ended without a verdict: a usage or rate limit drops its lane at once; else `advance` starts it again. */
  ended(change: Change, patchId: string, taskId: string, lane: Lane, limited: boolean): void {
    if (lane === "check") {
      const row = this.db.query<{ task_id: string; n: number }, [string]>("SELECT task_id, n FROM review_checks WHERE check_task = ?1").get(taskId);
      if (row) this.answer(row.task_id, row.n, "refuted", limited ? "a usage limit stopped its check" : "its check ended without an answer");
      return;
    }
    if (limited) this.drop(change, taskId, lane, "a usage or rate limit stopped it");
  }

  private drop(change: Change, taskId: string, lane: Lane, why: string): void {
    this.db.query("UPDATE review_tasks SET role = 'dropped' WHERE task_id = ?1").run(taskId);
    this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} dropped for this head, as ${why}; the reviewer's verdict stands alone for it`);
  }

  /** A lane that never started is dropped by a row of its own, so the patch settles. */
  private dropLane(change: Change, patchId: string, lane: Lane, why: string): void {
    const id = `dropped:${change.changeId}:${patchId}:${lane}`;
    this.db.query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'dropped', ?3, ?4)").run(id, change.changeId, patchId, lane);
    this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} dropped for this head, as ${why}; the reviewer's verdict stands alone for it`);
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

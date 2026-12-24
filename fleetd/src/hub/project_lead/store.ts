// What the hub keeps of a project beyond its node's report, in its own `project_settings` columns (D310): the key that
// made it, when it was archived, its bot's color and shape, who merges its PRs, by which risk rules and how (its merge
// mode), and the card it pays with. Every project is everyone's on its hub (D491): `only_me` and `owner_person` are no longer read.
import type { Database } from "bun:sqlite";
import { botLookOf, type BotColor, type BotShape, type Merger, type MergeMode, type PersonRef, type ProjectCreator, type Effort, type ReviewLevel, type RiskRules, type SecondOpinionPick, type ProjectRef, type ProjectRepo, type ProjectSite, type Timestamp } from "../../shared/contracts.ts";
import { columnSpeed, speedColumn, speedFlags, speedOf } from "../../shared/ai_models.ts";
import { isoMs } from "../store/time.ts";
import { DEFAULT_RISK_RULES } from "../train/merge_rules.ts";

/** What the hub keeps of any project: its maker and archive. */
export type Kept = {
  createdBy?: ProjectCreator;
  archivedAt?: Timestamp;
  /** The person who archived it; absent when its lead did, or before the hub kept it. */
  archivedBy?: PersonRef;
  /** Absent: grey, the default. */
  avatarColor?: BotColor;
  /** Absent: pebble, the default. */
  avatarShape?: BotShape;
  /** A person turned its issues-as-orders switch off; absent: on. */
  issueOrdersOff?: true;
  /** A person turned its check-changes-on-screens switch on; absent: off. */
  proofByUse?: true;
  /** A person's own pick of its view, or `untilRepo` for a bot made without a repo; absent: the developer view. */
  simpleMode?: true | "untilRepo";
  /** fleetd's merge train merges its PRs; absent: people do, the default. */
  merges?: "fleetd";
  /** Its PRs merge, then verify; absent: test, then merge, the default. */
  mergeMode?: "verify_after";
  /** How deeply the train reviews its PRs; absent from a project with no row of its own: auto. */
  review?: ReviewLevel;
};

type KeptRow = {
  created_by_key: string | null;
  created_by_name: string | null;
  archived_ms: number | null;
  archived_by: string | null;
  avatar_color: string | null;
  avatar_shape: string | null;
  issue_orders: number | null;
  proof_by_use: number | null;
  simple_mode: number | null;
  merges: string | null;
  merge_mode: string | null;
  review_level: string | null;
};

/** `simple_mode` of a bot made without a repo: Simple until it has one, unless a person picks its view. */
const SIMPLE_UNTIL_REPO = 2;

function keptFromRow(row: KeptRow): Kept {
  const out: Kept = {};
  if (row.created_by_key !== null) out.createdBy = { keyId: row.created_by_key, name: row.created_by_name ?? "" };
  if (row.archived_ms !== null) out.archivedAt = isoMs(row.archived_ms);
  if (row.archived_ms !== null && row.archived_by !== null) out.archivedBy = JSON.parse(row.archived_by) as PersonRef;
  if (row.avatar_color !== null) out.avatarColor = row.avatar_color;
  if (row.avatar_shape !== null) out.avatarShape = row.avatar_shape;
  if (row.issue_orders === 0) out.issueOrdersOff = true;
  if (row.proof_by_use === 1) out.proofByUse = true;
  if (row.simple_mode === 1) out.simpleMode = true;
  else if (row.simple_mode === SIMPLE_UNTIL_REPO) out.simpleMode = "untilRepo";
  if (mergerOf(row.merges) === "fleetd") out.merges = "fleetd";
  if (modeOf(row.merge_mode) === "verify_after") out.mergeMode = "verify_after";
  return out;
}

/** Who archived it, by the name they go by now. */
const ARCHIVED_BY = `(SELECT json_object('personId', w.person_id, 'name', w.name) FROM people w WHERE w.person_id = archived_by) AS archived_by`;

/** Undefined for a project with no row of its own. */
export function kept(db: Database, r: ProjectRef): Kept | undefined {
  const row = db
    .query<KeptRow, [string, string]>(
      `SELECT created_by_key, created_by_name, archived_ms, ${ARCHIVED_BY}, avatar_color, avatar_shape, issue_orders, proof_by_use, simple_mode, merges, merge_mode, review_level FROM project_settings
         WHERE machine_id = ? AND project_id = ?`,
    )
    .get(r.machineId, r.projectId);
  return row ? keptFromRow(row) : undefined;
}

/** All kept project settings in one query, keyed by `${machineId}\0${projectId}`. */
export function keptAll(db: Database): Map<string, Kept> {
  const rows = db
    .query<KeptRow & { machine_id: string; project_id: string }, []>(
      `SELECT machine_id, project_id, created_by_key, created_by_name, archived_ms, ${ARCHIVED_BY}, avatar_color, avatar_shape, issue_orders, proof_by_use, simple_mode, merges, merge_mode, review_level FROM project_settings`,
    )
    .all();
  const out = new Map<string, Kept>();
  for (const row of rows) out.set(`${row.machine_id}\0${row.project_id}`, keptFromRow(row));
  return out;
}

/** Whether a GitHub issue labelled `fleetd` in the bot's repos opens an order (hub/issues): on unless turned off. */
export function issueOrdersOn(db: Database, r: ProjectRef): boolean {
  const row = db
    .query<{ v: number | null }, [string, string]>("SELECT issue_orders AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  return row?.v !== 0;
}

/** Turns the bot's issues-as-orders switch on or off; on, the default, is kept as none. */
export function setIssueOrders(db: Database, r: ProjectRef, on: boolean): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, issue_orders) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET issue_orders = excluded.issue_orders`,
  ).run(r.machineId, r.projectId, on ? null : 0);
}

/** Whether the bot's changes are checked on screens before they merge (`proofByUse`): off unless turned on. */
export function proofByUseOn(db: Database, r: ProjectRef): boolean {
  const row = db
    .query<{ v: number | null }, [string, string]>("SELECT proof_by_use AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  return row?.v === 1;
}

/**
 * Whether the bot's cheap-helpers switch is on, so its routine jobs start on Sonnet (tasks/ladder.ts): off unless
 * turned on.
 */
export function cheapHelpersOn(db: Database, r: ProjectRef): boolean {
  const row = db
    .query<{ v: number | null }, [string, string]>("SELECT cheap_helpers AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  return row?.v === 1;
}

/** Turns the bot's check-changes-on-screens switch on or off; off, the default, is kept as none. */
export function setProofByUse(db: Database, r: ProjectRef, on: boolean): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, proof_by_use) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET proof_by_use = excluded.proof_by_use`,
  ).run(r.machineId, r.projectId, on ? 1 : null);
}

/** Whether the bot shows its Simple view. The empty repo of its own folder is not yet a repo: nobody added it. */
export function simpleOn(kept: Kept | undefined, ref: ProjectRef, held: ProjectRepo[]): boolean {
  if (kept?.simpleMode !== "untilRepo") return kept?.simpleMode === true;
  return held.every((repo) => repo.repoKey === undefined && repo.checkout.machineId === ref.machineId && repo.checkout.projectId === ref.projectId);
}

/** A person's pick of the bot's view, or `untilRepo` as it is made without a repo. */
export function setSimpleMode(db: Database, ref: ProjectRef, on: boolean | "untilRepo"): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, simple_mode) VALUES (?1, ?2, ?3)
       ON CONFLICT (machine_id, project_id) DO UPDATE SET simple_mode = excluded.simple_mode`,
  ).run(ref.machineId, ref.projectId, on === "untilRepo" ? SIMPLE_UNTIL_REPO : on ? 1 : null);
}

/** Turns the bot's cheap-helpers switch on or off; off, the default, is kept as none. */
export function setCheapHelpers(db: Database, r: ProjectRef, on: boolean): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, cheap_helpers) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET cheap_helpers = excluded.cheap_helpers`,
  ).run(r.machineId, r.projectId, on ? 1 : null);
}

/** A row's `merges`: NULL is people, the default for a bot made since who merges was a setting. */
const mergerOf = (v: string | null | undefined): Merger => (v === "fleetd" ? "fleetd" : "people");

/** Who merges the project's PRs: people for a project with no row of its own, as a new one has none. */
export function mergesOf(db: Database, r: ProjectRef): Merger {
  const row = db
    .query<{ v: string | null }, [string, string]>("SELECT merges AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  return mergerOf(row?.v);
}

/** A row's `merge_mode`: NULL is test, then merge, the default. */
const modeOf = (v: string | null | undefined): MergeMode => (v === "verify_after" ? "verify_after" : "test_first");

/** How the train merges the project's PRs: test, then merge for a project with no row of its own. */
export function mergeModeOf(db: Database, r: ProjectRef): MergeMode {
  const row = db
    .query<{ v: string | null }, [string, string]>("SELECT merge_mode AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  return modeOf(row?.v);
}

/** Sets how the train merges the project's PRs; test, then merge, the default, is kept as none. */
export function setMergeMode(db: Database, r: ProjectRef, mode: MergeMode): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, merge_mode) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET merge_mode = excluded.merge_mode`,
  ).run(r.machineId, r.projectId, mode === "verify_after" ? "verify_after" : null);
}

/** A row's `review_level`: NULL is auto, the default for a bot made since the review level was a setting. */
const levelOf = (v: string | null | undefined): ReviewLevel => (v === "standard" || v === "thorough" ? v : "auto");

/** How deeply the train reviews the project's PRs: auto for a project with no row of its own, as a new one has none. */
export function reviewLevelOf(db: Database, r: ProjectRef): ReviewLevel {
  const row = db
    .query<{ v: string | null }, [string, string]>("SELECT review_level AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  return levelOf(row?.v);
}

/** Sets how deeply the train reviews the project's PRs; auto, the default, is kept as none. */
export function setReviewLevel(db: Database, r: ProjectRef, level: ReviewLevel): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, review_level) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET review_level = excluded.review_level`,
  ).run(r.machineId, r.projectId, level === "auto" ? null : level);
}

/** The model a person picked for the project's second opinion; undefined: fleetd picks it. */
export function reviewSecondOf(db: Database, r: ProjectRef): SecondOpinionPick | undefined {
  const row = db
    .query<{ model: string | null; fast: number; effort: string | null }, [string, string]>(
      "SELECT review_second_model AS model, review_second_fast AS fast, review_second_effort AS effort FROM project_settings WHERE machine_id = ? AND project_id = ?",
    )
    .get(r.machineId, r.projectId);
  if (!row?.model) return undefined;
  return { model: row.model, ...speedFlags(columnSpeed(row.fast)), reasoning: (row.effort ?? "high") as Effort };
}

/** Sets the model of the project's second opinion; undefined drops the pick, so fleetd picks it again. */
export function setReviewSecond(db: Database, r: ProjectRef, pick: SecondOpinionPick | undefined): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, review_second_model, review_second_fast, review_second_effort) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET review_second_model = excluded.review_second_model,
           review_second_fast = excluded.review_second_fast, review_second_effort = excluded.review_second_effort`,
  ).run(r.machineId, r.projectId, pick?.model ?? null, speedColumn(pick === undefined ? undefined : speedOf(pick)), pick?.reasoning ?? null);
}

/** Sets who merges the project's PRs; people, the default, is kept as none. */
export function setMerges(db: Database, r: ProjectRef, merges: Merger): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, merges) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET merges = excluded.merges`,
  ).run(r.machineId, r.projectId, merges === "fleetd" ? "fleetd" : null);
}

/** The project's risk rules: the defaults until a person edits them (or for a row that can't be read). */
export function riskRulesOf(db: Database, r: ProjectRef): RiskRules {
  const row = db
    .query<{ v: string | null }, [string, string]>("SELECT merge_rules AS v FROM project_settings WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  if (!row?.v) return DEFAULT_RISK_RULES;
  try {
    const kept = JSON.parse(row.v) as Partial<RiskRules>;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
    return { itself: list(kept.itself) ?? DEFAULT_RISK_RULES.itself, person: list(kept.person) ?? DEFAULT_RISK_RULES.person };
  } catch {
    return DEFAULT_RISK_RULES;
  }
}

/** Replaces the project's risk rules; the defaults are kept as none. */
export function setRiskRules(db: Database, r: ProjectRef, rules: RiskRules): void {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const isDefault = same(rules.itself, DEFAULT_RISK_RULES.itself) && same(rules.person, DEFAULT_RISK_RULES.person);
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, merge_rules) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET merge_rules = excluded.merge_rules`,
  ).run(r.machineId, r.projectId, isDefault ? null : JSON.stringify({ itself: rules.itself, person: rules.person }));
}

/** Gives the project's bot `color`; the default (grey, or slate as an older app names it) is kept as none. */
export function setAvatarColor(db: Database, r: ProjectRef, color: BotColor, isDefault: boolean): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, avatar_color) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET avatar_color = excluded.avatar_color`,
  ).run(r.machineId, r.projectId, isDefault ? null : color);
}

/** Gives the project's bot `shape`; pebble, the default, is kept as none. */
export function setAvatarShape(db: Database, r: ProjectRef, shape: BotShape): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, avatar_shape) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET avatar_shape = excluded.avatar_shape`,
  ).run(r.machineId, r.projectId, shape === "pebble" ? null : shape);
}

/** Gives a new project's bot its look from its id (botLookOf), so a list of new bots looks varied; one made before keeps
 * Pebble in the color it had. Pebble and grey are kept as none, as a pick of them is. */
export function startLook(db: Database, r: ProjectRef): void {
  const { shape, color } = botLookOf(r.projectId);
  setAvatarShape(db, r, shape);
  setAvatarColor(db, r, color, color === "grey");
}

/** Records who made a new project and when. */
export function put(db: Database, r: ProjectRef, by: ProjectCreator, atMs: number): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, created_ms, created_by_key, created_by_name) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET created_ms = excluded.created_ms,
           created_by_key = excluded.created_by_key, created_by_name = excluded.created_by_name`,
  ).run(r.machineId, r.projectId, atMs, by.keyId, by.name);
}

/** Archives any project, `by` a person when one did it; undefined brings it back. */
export function setArchived(db: Database, r: ProjectRef, atMs: number | undefined, by?: PersonRef): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, archived_ms, archived_by) VALUES (?2, ?3, ?1, ?4)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET archived_ms = excluded.archived_ms, archived_by = excluded.archived_by`,
  ).run(atMs ?? null, r.machineId, r.projectId, atMs === undefined ? null : (by?.personId ?? null));
}

/** Whether `r` is archived. */
export function archived(db: Database, r: ProjectRef): boolean {
  return (
    db
      .query("SELECT 1 FROM project_settings WHERE machine_id = ? AND project_id = ? AND archived_ms IS NOT NULL")
      .get(r.machineId, r.projectId) !== null
  );
}

/** Whether the project may fetch and open `site` without asking. */
export function siteAllowed(db: Database, r: ProjectRef, site: string): boolean {
  return db.query("SELECT 1 FROM project_sites WHERE machine_id = ? AND project_id = ? AND site = ?").get(r.machineId, r.projectId, site) !== null;
}

export function allowSite(db: Database, r: ProjectRef, site: string, by: string, atMs: number): void {
  db.query(
    `INSERT INTO project_sites (machine_id, project_id, site, allowed_ms, allowed_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id, site) DO NOTHING`,
  ).run(r.machineId, r.projectId, site, atMs, by);
}

export function revokeSite(db: Database, r: ProjectRef, site: string): void {
  db.query("DELETE FROM project_sites WHERE machine_id = ? AND project_id = ? AND site = ?").run(r.machineId, r.projectId, site);
}

/** The project's allowed sites, by site. */
export function sites(db: Database, r: ProjectRef): ProjectSite[] {
  return db
    .query<{ site: string; allowed_ms: number; allowed_by: string }, [string, string]>(
      "SELECT site, allowed_ms, allowed_by FROM project_sites WHERE machine_id = ? AND project_id = ? ORDER BY site",
    )
    .all(r.machineId, r.projectId)
    .map((row) => ({ site: row.site, allowedAt: isoMs(row.allowed_ms), allowedBy: row.allowed_by }));
}

/** The card the project pays with, as its `op://vault/item` reference. */
export function card(db: Database, r: ProjectRef): string | undefined {
  return (
    db.query<{ card_ref: string | null }, [string, string]>("SELECT card_ref FROM project_settings WHERE machine_id = ? AND project_id = ?").get(r.machineId, r.projectId)
      ?.card_ref ?? undefined
  );
}

/** undefined: the project has no card. A project with no row of its own yet gets one. */
export function setCard(db: Database, r: ProjectRef, cardRef: string | undefined): void {
  db.query(
    `INSERT INTO project_settings (machine_id, project_id, card_ref) VALUES (?1, ?2, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET card_ref = excluded.card_ref`,
  ).run(r.machineId, r.projectId, cardRef ?? null);
}

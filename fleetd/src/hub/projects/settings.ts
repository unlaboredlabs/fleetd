// A project's own settings (Settings › Projects in the app):
// `project_settings_get`, `project_settings_set` and `project_env_set`, and what the hub keeps of them:
// `project_settings.setup` (each new worktree's commands, in the project's own directory) and the `project_env` rows.
// Each of the project's other repos has its own `setup` (`repos.setup`); none falls back to another's.
// A bot's agents run on its machine, so it has no computer to pick and no computer image: the settings carry neither.
//
// A variable is set on the project's node first, which keeps the value; only then does the hub record it. The hub's
// row holds a plain variable's value and a secret's fingerprint: a secret reaches the hub sealed to the node's box
// key, is relayed in the same call and is never stored, logged or returned.
import { signinsEpoch, signinsKept as savedSignins } from "../browser/signins.ts";
import type { Database } from "bun:sqlite";
import type {
  BotColor,
  EnvVarName,
  KnownBotColor,
  EnvVarSet,
  MachineId,
  Merger,
  MergeMode,
  MergeShared,
  PersonRef,
  ProfileName,
  RiskRules,
  SecondOpinionPick,
  ProjectEnvVar,
  ProjectRef,
  ProjectRepo,
  ProjectSettings,
  ProjectSummary,
  ProjectWorktrees,
  RepoId,
  ReviewLevel,
  RepoName,
  UpToDateRule,
  WorktreeSetup,
} from "../../shared/contracts.ts";
import { BOT_COLORS, BOT_COLORS_WERE, BOT_SHAPES, type BotShape } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_PROJECT_SETTINGS, CAP_WORKTREE_SETUP } from "../../shared/node_link.ts";
import { requireBotAdmin } from "../api/bot_admin.ts";
import { isHuman, requireRole, whoOf } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { offline, unknownMachine, unknownProject } from "../api/refusals.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { executors } from "../executor/index.ts";
import { projectEnv, projectUpsert, projectWorktrees } from "../executor/projects.ts";
import { fromExecutor } from "../executor/tools.ts";
import { link } from "../link/server.ts";
import { issueOrders } from "../issues/index.ts";
import {
  archived,
  issueOrdersOn,
  mergeModeOf,
  mergesOf,
  reviewLevelOf,
  reviewSecondOf,
  riskRulesOf,
  setAvatarColor,
  setAvatarShape,
  setIssueOrders,
  setMergeMode,
  setMerges,
  setReviewLevel,
  setReviewSecond,
  setRiskRules,
} from "../project_lead/store.ts";
import { AI_PAGE, offered, profileOf, runsOn } from "./picks.ts";
import { profiles } from "./profiles.ts";
import { pickWords, pinned, shortName } from "../../shared/ai_models.ts";
import { choices, LEVEL_ORDER, LEVEL_WORDS, secondOpinion } from "../reviews/second.ts";
import { leadWakes } from "../leads/seams.ts";
import { FLEETD_MERGES_NOW, PEOPLE_MERGE_NOW } from "../train/notes.ts";
import { trainArea } from "../train/index.ts";
import { knownRuleOf, turnOffOn } from "../train/up_to_date.ts";
import { rulesProblems, tidyRules } from "../train/merge_rules.ts";
import * as repos from "../repos/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { adoptSoon, envIntoVault } from "../vault/aliases.ts";
import { botSettingsPath } from "../../shared/settings_path.ts";

export const PROJECT_ENV_MAX = 100;
/** Largest value of one variable, plain or secret: 64 KiB. */
export const ENV_VALUE_MAX_BYTES = 64 * 1024;
/** All of one project's values together: every one goes into every session's environment. */
export const ENV_TOTAL_MAX_BYTES = 512 * 1024;
const SEAL_OVERHEAD = 48;
/** A bot's color (the contracts' BOT_COLORS, which app/desktop/src/shared/bot.ts BOT_PAINT paints) when it has none. */
export const BOT_COLOR_DEFAULT: KnownBotColor = "grey";
/** A bot's body (the contracts' BOT_SHAPES, app/desktop/src/shared/bot.ts BOT_BODIES) when it has none. */
export const BOT_SHAPE_DEFAULT = "pebble";

/** The palette's color `color` is: its own, the one an earlier name became (an older app still sends those), or
 * undefined for one that isn't a bot's color. */
export const botColorOf = (color: BotColor): KnownBotColor | undefined =>
  (BOT_COLORS as readonly string[]).includes(color) ? (color as KnownBotColor) : BOT_COLORS_WERE[color];

/** The refusal when a change would take a project's values past ENV_TOTAL_MAX_BYTES, naming the total. */
export const envTotalOver = (total: number) =>
  `A bot's variables take at most 512 KiB together; these would take ${Math.ceil(total / 1024)} KiB.`;

/** The bytes standard base64 decodes to; undefined for text that isn't (secrets.rs `base64_bytes`). */
function base64Bytes(text: string): number | undefined {
  const body = text.replace(/==?$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(body) || body.length % 4 === 1 || text.length % 4 !== 0) return undefined;
  return Math.floor((body.length * 6) / 8);
}

/** A change's value size: a plain value's own, a secret's from its sealed box less the seal's overhead. */
const setBytes = (v: EnvVarSet) =>
  v.kind === "plain" ? Buffer.byteLength(v.value) : Math.max(0, (base64Bytes(v.sealed) ?? 0) - SEAL_OVERHEAD);

/** A setup with its defaults filled; an older app's or row's time limit and "start anyway" are dropped. */
const setupOf = (s: Partial<WorktreeSetup> | undefined): WorktreeSetup => ({
  commands: s?.commands ?? [],
  inputs: s?.inputs ?? [],
});
const isEmptySetup = (s: WorktreeSetup) => (s.commands ?? []).length === 0;

/** `project.settings` about `r`, with what changed in `data`: every open app reads that project's settings again. */
export function announce(hub: Hub, r: ProjectRef, summary: string, data: unknown): void {
  events(hub).append({ at: isoMs(hub.clock.now()), type: "project.settings", machineId: r.machineId, projectId: r.projectId, summary, data });
}

/** One row to write: a plain variable's value, or a secret's fingerprint. */
export type EnvRow = { name: EnvVarName; value?: string; fingerprint?: string; bytes: number };

export class ProjectSettingsStore {
  constructor(private readonly db: Database) {}

  /** The setup commands of the project's own directory; undefined when it has none. */
  setup(r: ProjectRef): WorktreeSetup | undefined {
    const row = this.db
      .query<{ setup: string | null }, [string, string]>("SELECT setup FROM project_settings WHERE machine_id = ? AND project_id = ?")
      .get(r.machineId, r.projectId);
    return parseSetup(row?.setup);
  }

  /** Replaces the project's setup commands; none turns setup off. */
  setSetup(r: ProjectRef, setup: WorktreeSetup): void {
    const json = isEmptySetup(setup) ? null : JSON.stringify(setupOf(setup));
    this.db
      .query(
        `INSERT INTO project_settings (machine_id, project_id, setup) VALUES (?, ?, ?)
                 ON CONFLICT (machine_id, project_id) DO UPDATE SET setup = excluded.setup`,
      )
      .run(r.machineId, r.projectId, json);
  }

  /** One of the project's other repos, by its row; undefined for its own directory (or none named). */
  private otherRepo(r: ProjectRef, repo: RepoId | undefined): number | undefined {
    const n = repo === undefined ? undefined : repos.number(repo);
    if (n === undefined) return undefined;
    const row = this.db
      .query<{ machine_id: string; project_id: string }, [number]>("SELECT checkout_machine_id AS machine_id, checkout_project_id AS project_id FROM repos WHERE n = ?")
      .get(n);
    return row && !(row.machine_id === r.machineId && row.project_id === r.projectId) ? n : undefined;
  }

  /** The setup commands a new worktree of `repo` runs: its own directory's, or that repo's own; none falls back. */
  setupIn(r: ProjectRef, repo: RepoId | undefined): WorktreeSetup | undefined {
    const n = this.otherRepo(r, repo);
    if (n === undefined) return this.setup(r);
    return parseSetup(this.db.query<{ setup: string | null }, [number]>("SELECT setup FROM repos WHERE n = ?").get(n)?.setup);
  }

  /** Replaces `repo`'s setup commands, none turning its setup off. Its own directory's are the project's. */
  setSetupIn(r: ProjectRef, repo: RepoId | undefined, setup: WorktreeSetup): void {
    const n = this.otherRepo(r, repo);
    if (n === undefined) return this.setSetup(r, setup);
    this.db.query("UPDATE repos SET setup = ? WHERE n = ?").run(isEmptySetup(setup) ? null : JSON.stringify(setupOf(setup)), n);
  }

  /** The project's variables, by name. */
  env(r: ProjectRef): ProjectEnvVar[] {
    return this.db
      .query<
        { name: string; kind: string; value: string | null; fingerprint: string | null; bytes: number; updated_at: string },
        [string, string]
      >(
        `SELECT name, kind, value, fingerprint, bytes, updated_at FROM project_env
                 WHERE machine_id = ? AND project_id = ? ORDER BY name`,
      )
      .all(r.machineId, r.projectId)
      .map((row) => ({
        name: row.name,
        kind: row.kind === "secret" ? "secret" : "plain",
        ...(row.value !== null ? { value: row.value } : {}),
        ...(row.fingerprint !== null ? { fingerprint: row.fingerprint } : {}),
        bytes: row.bytes,
        updatedAt: row.updated_at,
      }));
  }

  /** Writes `set` and deletes `remove` in one transaction. */
  envApply(r: ProjectRef, set: EnvRow[], remove: EnvVarName[], at: string): void {
    this.db.transaction(() => {
      for (const name of remove) {
        this.db.query("DELETE FROM project_env WHERE machine_id = ? AND project_id = ? AND name = ?").run(r.machineId, r.projectId, name);
      }
      for (const row of set) {
        this.db
          .query(
            `INSERT INTO project_env (machine_id, project_id, name, kind, value, fingerprint, bytes, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (machine_id, project_id, name) DO UPDATE SET kind = excluded.kind,
                       value = excluded.value, fingerprint = excluded.fingerprint, bytes = excluded.bytes,
                       updated_at = excluded.updated_at`,
          )
          .run(
            r.machineId,
            r.projectId,
            row.name,
            row.fingerprint !== undefined ? "secret" : "plain",
            row.value ?? null,
            row.fingerprint ?? null,
            row.bytes,
            at,
          );
      }
    })();
  }
}

function parseSetup(json: string | null | undefined): WorktreeSetup | undefined {
  if (!json) return undefined;
  try {
    const setup = setupOf(JSON.parse(json) as Partial<WorktreeSetup>);
    return isEmptySetup(setup) ? undefined : setup;
  } catch {
    return undefined;
  }
}

export const projectSettings = (hub: Hub) => new ProjectSettingsStore(hub.db.conn);

/** The setup commands a new worktree of the project's task in `repo` runs. */
export const taskSetup = (hub: Hub, r: ProjectRef, repo: RepoId | undefined) => projectSettings(hub).setupIn(r, repo);

export const tooOld = (m: MachineId) =>
  new ToolError("invalid", `fleetd on ${m} is too old to take bot settings.`, `Update fleetd on ${m}, then try again.`);

/** The node can take the call: it is online and new enough. */
function nodeReady(hub: Hub, m: MachineId): void {
  if (!store(hub).machineGet(m)) throw unknownMachine(m);
  if (!executors(hub).isConnected(m)) throw offline(m);
  if (!link(hub).can(m, CAP_PROJECT_SETTINGS)) throw tooOld(m);
}

/** The checkouts of the project's other repos on its own machine (projects/repos.rs `other_checkouts`). */
export function otherCheckouts(hub: Hub, r: ProjectRef): ProjectRef[] {
  return repos
    .of(hub.db.conn, r)
    .map((repo) => repo.checkout)
    .filter((c) => !(c.machineId === r.machineId && c.projectId === r.projectId) && c.machineId === r.machineId);
}

/** The repo named in a call, undefined when none is; an unknown one is refused, with the project's repos to pick from. */
export function repoNamed(hub: Hub, r: ProjectRef, name: RepoName | undefined): ProjectRepo | undefined {
  if (name === undefined) return undefined;
  const repo = repos.byName(hub.db.conn, r, name);
  if (repo) return repo;
  const names = repos.of(hub.db.conn, r).map((x) => x.name);
  const fix =
    names.length === 0
      ? "It has no repos: leave repo out for the bot's own settings."
      : `Name one of its repos (${names.join(", ")}), or leave repo out for the bot's own settings.`;
  throw new ToolError("not_found", `Bot ${r.projectId} on ${r.machineId} has no repo ${name}.`, fix);
}

/** The project's settings, with `setup` that of `repo` when one is given. */
async function settingsOf(hub: Hub, r: ProjectRef, repo: ProjectRepo | undefined): Promise<ProjectSettings> {
  const project = store(hub).projectGet(r);
  if (!project) throw unknownProject(r);
  const s = projectSettings(hub);
  const m = r.machineId;
  let worktrees: (ProjectWorktrees & { signinsKept?: boolean }) | undefined;
  let worktreesUnknown: string | undefined;
  if (!store(hub).machineGet(m)) worktreesUnknown = `${m} was removed from this workspace.`;
  else if (!executors(hub).isConnected(m)) worktreesUnknown = `${m} is offline.`;
  else if (!link(hub).can(m, CAP_PROJECT_SETTINGS)) worktreesUnknown = `fleetd on ${m} is too old to say: update fleetd there.`;
  else {
    try {
      worktrees = await projectWorktrees(hub, m, r.projectId);
    } catch (error) {
      worktreesUnknown = fromExecutor(error).message;
    }
  }
  // The workspace keeps the bot's sign-ins (hub/browser/signins.ts); its node says, with the worktrees, whether a
  // browser profile it kept before still waits to be imported, unless they were forgotten since.
  const legacyKept = worktrees?.signinsKept === true && signinsEpoch(hub, r) === 0;
  if (worktrees) delete worktrees.signinsKept;
  const signinsKept = savedSignins(hub, r) || legacyKept;
  const setup = s.setupIn(r, repo?.repoId) ?? setupOf(undefined);
  const upToDate = upToDateRules(hub, r);
  const shared = mergeShared(hub, r);
  return {
    machineId: r.machineId,
    projectId: r.projectId,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    ...(repo ? { repo: repo.name } : {}),
    env: s.env(r),
    mergeRules: riskRulesOf(hub.db.conn, r),
    ...(upToDate.length > 0 ? { upToDate } : {}),
    ...(shared ? { mergeShared: shared } : {}),
    ...secondOpinionOf(hub, r),
    setup,
    ...(worktrees ? { worktrees } : {}),
    ...(worktreesUnknown !== undefined ? { worktreesUnknown } : {}),
    signinsKept,
  } as ProjectSettings;
}

/**
 * Renames the project. The name lives on the node, which renames it in place; the hub's cache takes it at once, and
 * project.settings tells every open app to read its projects again.
 */
export async function rename(hub: Hub, project: ProjectSummary, title: string): Promise<void> {
  const m = project.machineId;
  const r = { machineId: m, projectId: project.projectId };
  if (!executors(hub).isConnected(m)) throw offline(m);
  try {
    await projectUpsert(hub, m, r.projectId, title, project.workspaceRoot);
  } catch (error) {
    throw fromExecutor(error);
  }
  store(hub).projectsUpsertMany(m, [{ ...project, title }]);
  announce(hub, r, `${project.title} renamed ${title}`, { title });
}

/** Gives the project's bot a color of the palette, and tells every app that shows it. An earlier name (an older app's)
 * is kept as it came, so that app still shows its pick; a newer app wears the color it became. */
export function setColor(hub: Hub, project: ProjectSummary, color: BotColor): void {
  const now = botColorOf(color);
  if (now === undefined) throw new ToolError("invalid", `${color} isn't one of the bot's colors.`, `Pick one of ${BOT_COLORS.join(", ")}.`);
  const r = { machineId: project.machineId, projectId: project.projectId };
  if ((botColorOf(project.avatarColor ?? BOT_COLOR_DEFAULT) ?? BOT_COLOR_DEFAULT) === now) return;
  setAvatarColor(hub.db.conn, r, color, now === BOT_COLOR_DEFAULT);
  announce(hub, r, `${project.title}'s bot is ${now} now`, { avatarColor: color });
}

/** Gives the project's bot a body of the shapes, and tells every app that shows it. */
export function setShape(hub: Hub, project: ProjectSummary, shape: BotShape): void {
  if (!(BOT_SHAPES as readonly string[]).includes(shape)) {
    throw new ToolError("invalid", `${shape} isn't one of the bot's shapes.`, `Pick one of ${BOT_SHAPES.join(", ")}.`);
  }
  const r = { machineId: project.machineId, projectId: project.projectId };
  if ((project.avatarShape ?? BOT_SHAPE_DEFAULT) === shape) return;
  setAvatarShape(hub.db.conn, r, shape);
  announce(hub, r, `${project.title}'s bot is a ${shape} now`, { avatarShape: shape });
}

/**
 * Who merges the project's PRs from now on, a person's pick only: the merge train reads it at each pass, so a PR in
 * line is held or taken at its next one. Tells every app; false when it was already so.
 */
export function setWhoMerges(hub: Hub, caller: Caller, project: ProjectSummary, merges: Merger): boolean {
  if (merges !== "people" && merges !== "fleetd") throw new ToolError("invalid", `${merges as string} isn't who merges.`, "Give people or fleetd.");
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person picks who merges a bot's PRs.", "Ask the human to set Who merges in the bot's settings.");
  }
  return whoMergesTo(hub, project, merges, { name: whoOf(caller), ...(caller.person ? { person: caller.person } : {}) });
}

/** Who changed a safety setting, in its line: a person, or a lead on a person's ask (project_setup, tighten.ts). */
export type ChangedBy = { name: string; person?: PersonRef };

/** Sets who merges, once the caller may: false when it already was. Tells every app. */
export function whoMergesTo(hub: Hub, project: ProjectSummary, merges: Merger, by: ChangedBy): boolean {
  const r = { machineId: project.machineId, projectId: project.projectId };
  if (mergesOf(hub.db.conn, r) === merges) return false;
  setMerges(hub.db.conn, r, merges);
  const said = merges === "people" ? `People merge ${project.title}'s PRs now` : `fleetd merges ${project.title}'s PRs now`;
  announce(hub, r, `${said}, by ${by.name}`, { merges, ...(by.person ? { by: by.person } : {}) });
  // The lead was told who merges in earlier wakes and digests: it hears the change at once, so it never says the old
  // one again ("People merge…" after a switch to fleetd, core S4).
  const line =
    merges === "people"
      ? `${by.name} set Who merges to people: ${PEOPLE_MERGE_NOW}`
      : `${by.name} set Who merges to fleetd: ${FLEETD_MERGES_NOW} What you said earlier about people merging this bot's PRs no longer holds: say so if the human asks.`;
  try {
    leadWakes(hub).trigger(r, { kind: "line", line: "quiet", text: line });
  } catch (error) {
    console.warn("a lead was not told its bot's Who merges changed:", error);
  }
  return true;
}

/**
 * Replaces the project's risk rules, a person's pick only, once each rule is a named kind of its list or a glob:
 * the train reads them before each merge. Tells every app.
 */
export function setRules(hub: Hub, caller: Caller, project: ProjectSummary, rules: RiskRules): void {
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person sets which PRs of a bot merge themselves.", "Ask the human to edit the rules under Who merges in the bot's settings.");
  }
  const tidy = tidyRules(rules);
  const problems = rulesProblems(tidy);
  if (problems.length > 0) throw new ToolError("invalid", `These rules can't be saved: ${problems.slice(0, 5).join("; ")}.`, "Write each rule as a path glob or one of the named kinds.");
  const r = { machineId: project.machineId, projectId: project.projectId };
  setRiskRules(hub.db.conn, r, tidy);
  announce(hub, r, `${project.title}'s merge rules changed, by ${whoOf(caller)}`, { mergeRules: tidy, ...(caller.person ? { by: caller.person } : {}) });
}

/**
 * How the train merges the project's PRs from now on, a person's pick only: the train reads it at each pass, so a PR
 * already in a batch lands with it and the next ones go the new way. Tells every app; false when it was already so.
 */
export function setHowItMerges(hub: Hub, caller: Caller, project: ProjectSummary, mode: MergeMode): boolean {
  if (mode !== "test_first" && mode !== "verify_after") throw new ToolError("invalid", `${mode as string} isn't a merge mode.`, "Give test_first or verify_after.");
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person picks how a bot's PRs merge.", "Ask the human to set it next to Who merges in the bot's settings.");
  }
  return mergeModeTo(hub, project, mode, { name: whoOf(caller), ...(caller.person ? { person: caller.person } : {}) });
}

/** Sets how the bot's PRs merge, once the caller may, for every bot sharing one of its repos: false when none changed. */
export function mergeModeTo(hub: Hub, project: ProjectSummary, mode: MergeMode, by: ChangedBy): boolean {
  const r = { machineId: project.machineId, projectId: project.projectId };
  // One merge train per GitHub repo: every bot sharing one of this bot's repos goes the same way (W845).
  let changed = false;
  for (const b of [r, ...sharers(hub, r)]) {
    if (mergeModeOf(hub.db.conn, b) === mode) continue;
    setMergeMode(hub.db.conn, b, mode);
    const title = store(hub).projectGet(b)?.title ?? b.projectId;
    const said = mode === "verify_after" ? `${title}'s PRs merge, then verify now` : `${title}'s PRs are tested, then merged now`;
    announce(hub, b, `${said}, by ${by.name}`, { mergeMode: mode, ...(by.person ? { by: by.person } : {}) });
    changed = true;
  }
  return changed;
}

/**
 * The other live bots that hold one of the project's GitHub repos (never a checkout one of them holds, nor an archived
 * bot): they share that repo's merge train, so its merge mode.
 */
export function sharers(hub: Hub, r: ProjectRef): ProjectRef[] {
  const db = hub.db.conn;
  const seen = new Set([`${r.machineId}/${r.projectId}`]);
  const out: ProjectRef[] = [];
  for (const key of githubKeys(hub, r)) {
    for (const p of repos.withKey(db, key)) {
      const k = `${p.machineId}/${p.projectId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (repos.holders(db, p).length > 0 || archived(db, p)) continue;
      out.push(p);
    }
  }
  return out;
}

/** The project's repos on GitHub, as their keys (`github.com/acme/shop`), lowercased. */
const githubKeys = (hub: Hub, r: ProjectRef): string[] => [
  ...new Set(repos.of(hub.db.conn, r).flatMap((x) => (x.repoKey?.toLowerCase().startsWith("github.com/") ? [x.repoKey.toLowerCase()] : []))),
];

/**
 * A bot that just took a repo other bots share takes that repo's train's mode with it, so its row and its PRs go one
 * way with theirs from the start (W845). Tells its apps when that changed its mode.
 */
export function adoptSharedMode(hub: Hub, r: ProjectRef): void {
  const shared = mergeShared(hub, r);
  if (shared === undefined || mergeModeOf(hub.db.conn, r) === shared.mode) return;
  setMergeMode(hub.db.conn, r, shared.mode);
  const title = store(hub).projectGet(r)?.title ?? r.projectId;
  announce(hub, r, shared.mode === "verify_after" ? `${title}'s PRs merge, then verify now` : `${title}'s PRs are tested, then merged now`, { mergeMode: shared.mode });
}

/**
 * How it merges while another bot shares one of its GitHub repos: that repo's train's mode, the one its PRs go by,
 * and those bots' titles. Undefined while no other bot does.
 */
function mergeShared(hub: Hub, r: ProjectRef): MergeShared | undefined {
  const others = sharers(hub, r);
  if (others.length === 0) return undefined;
  // The repo they share, and the train it has: its mode is the one their PRs go by.
  const db = hub.db.conn;
  const key = githubKeys(hub, r).find((k) => repos.withKey(db, k).some((p) => others.some((o) => o.machineId === p.machineId && o.projectId === p.projectId)));
  const repo = key?.slice("github.com/".length);
  // No train yet: the bots that had the repo first, whose modes a pick keeps as one.
  const first = others[0] as ProjectRef;
  const mode = mergeModeOf(db, repo === undefined ? first : trainArea(hub).train.trainProject(repo, first));
  return { mode, bots: others.map((o) => store(hub).projectGet(o)?.title ?? o.projectId) };
}

/** What a change of how it merges means, as a call's `next`. */
export const mergeModeNext = (mode: MergeMode) =>
  mode === "verify_after"
    ? "Each reviewed PR merges once its own CI passes on a fresh rebase, side by side (4 at once unless the repo's .fleetd/train.json sets ciAtOnce); a red main afterwards is bisected and its culprit reverted."
    : "Ready PRs merge in batches whose combined tree passed CI first.";

/**
 * The bases of the project's GitHub repos that require up-to-date branches, while it merges, then verifies: as the
 * train last read them, each at the base its work lands on, never waiting on GitHub (`knownRuleOf`).
 */
function upToDateRules(hub: Hub, r: ProjectRef): UpToDateRule[] {
  if (mergeModeOf(hub.db.conn, r) !== "verify_after") return [];
  const { train, host } = trainArea(hub);
  const out: UpToDateRule[] = [];
  for (const [repo] of host.githubRepos(r)) {
    const rule = knownRuleOf(train, repo, baseOf(hub, r, repo));
    if (rule) out.push(rule);
  }
  return out;
}

/** The branch `repo`'s work lands on, as the project's repo row records it; undefined until fleetd knows it. */
const baseOf = (hub: Hub, r: ProjectRef, repo: string): string | undefined =>
  repos.of(hub.db.conn, r).find((x) => x.repoKey?.toLowerCase() === `github.com/${repo}`.toLowerCase())?.base;

/** Turns off up-to-date branches on one of the project's repos, an admin's alone; nothing else of its rules. */
async function upToDateOff(hub: Hub, caller: Caller, r: ProjectRef, repo: string): Promise<void> {
  requireRole(caller, "admin", r.machineId);
  const { train, host } = trainArea(hub);
  const name = repo.toLowerCase();
  if (!host.githubRepos(r).some(([x]) => x.toLowerCase() === name)) throw new ToolError("invalid", `${repo} is not one of this bot's repos.`, "Give one of its repos on GitHub.");
  try {
    // The base its line names, so the rule turned off is the one the person saw.
    await turnOffOn(train, name, baseOf(hub, r, name));
  } catch (error) {
    throw new ToolError("failed", `GitHub didn't change ${repo}'s rule: ${(error as Error).message}`, "A repo admin turns off \"Require branches to be up to date\" in its ruleset on GitHub.");
  }
  announce(hub, r, `${repo} no longer requires branches to be up to date`, { upToDateOff: name });
}

/**
 * How deeply the train reviews the project's PRs from now on: any level for a person, only a deeper one for a lead.
 * The train reads it as each PR enters review. Tells every app; false when it already was.
 */
export function setReview(hub: Hub, caller: Caller, project: ProjectSummary, level: ReviewLevel): boolean {
  if (!LEVEL_ORDER.includes(level)) throw new ToolError("invalid", `${level as string} isn't a review level.`, "Give standard, auto or thorough.");
  const r = { machineId: project.machineId, projectId: project.projectId };
  const now = reviewLevelOf(hub.db.conn, r);
  if (now === level) return false;
  if (!isHuman(caller) && LEVEL_ORDER.indexOf(level) < LEVEL_ORDER.indexOf(now)) {
    throw new ToolError("forbidden", `Only a person makes a bot's review lighter (${LEVEL_WORDS[now]} to ${LEVEL_WORDS[level]}).`, "Ask the person to pick it in the bot's settings.");
  }
  setReviewLevel(hub.db.conn, r, level);
  announce(hub, r, `${project.title}'s review is ${LEVEL_WORDS[level]} now, by ${whoOf(caller)}`, { review: level, ...(caller.person ? { by: caller.person } : {}) });
  return true;
}

/** A bot's second opinion as its settings show it, with the models a person may pick for it. */
function secondOpinionOf(hub: Hub, r: ProjectRef): Pick<ProjectSettings, "secondOpinion" | "secondOpinionChoices" | "secondOpinionModels"> {
  const models = offered(hub);
  const reviewer = runsOn(hub, r, "agents");
  const second = secondOpinion(models, reviewer, reviewSecondOf(hub.db.conn, r));
  const options = choices(models, reviewer);
  const ids = new Set(options.map((m) => m.id));
  const name = second.model === undefined ? undefined : profileOf(hub.db.conn, pinned({ model: second.model, fast: second.fast === true, reasoning: second.reasoning ?? "high" }));
  return {
    secondOpinion: { ...second, ...(name !== undefined ? { profile: name } : {}) },
    // An older app picks among profiles: those on a model it may pick.
    secondOpinionChoices: profiles(hub)
      .list()
      .filter((p) => p.refused === undefined && !p.fast && ids.has(p.model))
      .map((p) => p.name),
    secondOpinionModels: options,
  };
}

/**
 * The model the project's second opinion runs on from now on, a person's pick only: one the workspace offers, at a
 * level it takes, or (from an older app) a profile's model and level; undefined: fleetd picks it.
 */
export function setSecondOpinion(hub: Hub, caller: Caller, project: ProjectSummary, ask: SecondOpinionPick | ProfileName | undefined): void {
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person picks a bot's second opinion.", "Ask the person to pick it in the bot's settings.");
  const r = { machineId: project.machineId, projectId: project.projectId };
  let pick: SecondOpinionPick | undefined;
  if (typeof ask === "string") {
    const p = profiles(hub).byName(ask);
    if (!p) throw new ToolError("invalid", `${ask} can't give a second opinion: no profile has that name.`, "Pick a model in the bot's Review settings.");
    pick = { model: p.model, ...(p.fast ? { fast: true as const } : {}), reasoning: p.effort };
  } else pick = ask;
  if (pick !== undefined) {
    const asked = pick;
    const options = choices(offered(hub), runsOn(hub, r, "agents"));
    if (asked.fast === true || !options.some((m) => m.id === asked.model)) {
      const fix = options.length > 0 ? `Pick one of ${options.map((m) => m.name).join(", ")}.` : `Connect a company on ${AI_PAGE} first.`;
      const why = asked.fast === true ? "fast modes give none" : "the workspace doesn't offer it";
      throw new ToolError("invalid", `${shortName(asked.model, asked.fast === true)} can't give a second opinion: ${why}.`, fix);
    }
    const on = pinned(asked);
    pick = { model: on.model, ...(on.fast ? { fast: true as const } : {}), reasoning: on.effort };
  }
  if (JSON.stringify(reviewSecondOf(hub.db.conn, r) ?? null) === JSON.stringify(pick ?? null)) return;
  setReviewSecond(hub.db.conn, r, pick);
  const words = pick === undefined ? undefined : pickWords(pinned(pick));
  const said = words === undefined ? "fleetd picks its second opinion again" : `its second opinion runs on ${words} now`;
  announce(hub, r, `${project.title}: ${said}, by ${whoOf(caller)}`, { reviewSecondOpinion: words ?? null, ...(caller.person ? { by: caller.person } : {}) });
}

/** What a change of the review level means, as a call's `next`. */
export const reviewNext = (level: ReviewLevel) =>
  level === "standard"
    ? "Each PR gets one reviewer, as before."
    : level === "auto"
      ? "Each PR gets its reviewer; the ones the train finds risky also get a breaker and a second opinion side by side."
      : "Each PR gets its reviewer, a breaker and a second opinion side by side.";

/** What a change of who merges means, as a call's `next`. */
export const whoMergesNext = (merges: Merger) =>
  merges === "people"
    ? "The merge train still reviews its PRs and keeps them up to date, and merges one itself only when every file matches its merges-itself rules; its lead says when each of the rest is reviewed and green, for a person to merge on GitHub."
    : "The merge train merges each of its PRs once it is reviewed and green; one with the `hold` label waits for a person.";

export function register(tools: Registry): void {
  tools.add("project_settings_get", async (hub, caller, input) => {
    requireRole(caller, "read", input.machineId);
    const r = { machineId: input.machineId, projectId: input.projectId };
    if (!store(hub).projectGet(r)) throw unknownProject(r);
    const repo = repoNamed(hub, r, input.repo);
    const settings = await settingsOf(hub, r, repo);
    // A key that reads the bot but can't change it (a read-only key) sees its settings with their controls off.
    return allows(caller, "operate", input.machineId) ? { settings } : { settings, readOnly: true };
  });

  tools.add("project_settings_set", async (hub, caller, input) => {
    const m = input.machineId;
    requireRole(caller, "operate", m);
    const r = { machineId: m, projectId: input.projectId };
    const project = store(hub).projectGet(r);
    if (!project) throw unknownProject(r);
    const repo = repoNamed(hub, r, input.repo);
    const merging =
      input.merges !== undefined ||
      input.mergeRules !== undefined ||
      input.mergeMode !== undefined ||
      input.upToDateOff !== undefined ||
      // How deeply its PRs are reviewed guards what merges, as who merges does.
      input.review !== undefined ||
      input.reviewSecondOpinion !== undefined ||
      input.reviewSecondOpinionModel !== undefined ||
      input.reviewSecondOpinionAuto !== undefined;
    // Checked before anything changes, so a refused call changes nothing.
    if (merging) requireBotAdmin(hub, caller, r, "merges");
    if (input.title !== undefined && input.title !== project.title) await rename(hub, project, input.title);
    // An older app's onlyMe is dropped as the call is decoded: every project is everyone's on the hub (D491).
    if (input.avatarColor !== undefined) setColor(hub, project, input.avatarColor);
    if (input.avatarShape !== undefined) setShape(hub, store(hub).projectGet(r) ?? project, input.avatarShape);
    if (input.issueOrders !== undefined && input.issueOrders !== issueOrdersOn(hub.db.conn, r)) {
      // Only a person flips it: an order's text (an issue's, among others) never reaches a bot's settings.
      if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person turns issues as orders on or off.", `Ask the person to flip it in ${botSettingsPath(project.title, "Start orders from GitHub issues")}.`);
      setIssueOrders(hub.db.conn, r, input.issueOrders);
      // Labels its repos got while it was off stay as they are: only a labelling from now on opens an order.
      if (input.issueOrders) issueOrders(hub).rewatch(r);
      announce(hub, r, `${project.title}'s GitHub issues labelled fleetd ${input.issueOrders ? "open orders" : "no longer open orders"}`, { issueOrders: input.issueOrders });
    }
    if (input.merges !== undefined) setWhoMerges(hub, caller, project, input.merges);
    if (input.mergeRules !== undefined) setRules(hub, caller, project, input.mergeRules);
    if (input.mergeMode !== undefined) setHowItMerges(hub, caller, project, input.mergeMode);
    if (input.upToDateOff !== undefined) await upToDateOff(hub, caller, r, input.upToDateOff);
    if (input.review !== undefined) setReview(hub, caller, project, input.review);
    if (input.reviewSecondOpinionAuto === true) setSecondOpinion(hub, caller, project, undefined);
    else if (input.reviewSecondOpinionModel !== undefined) setSecondOpinion(hub, caller, project, input.reviewSecondOpinionModel);
    else if (input.reviewSecondOpinion !== undefined) setSecondOpinion(hub, caller, project, input.reviewSecondOpinion);
    if (input.setup !== undefined) projectSettings(hub).setSetupIn(r, repo?.repoId, input.setup);
    // Which profile for what went (its text moved to Instructions under "Models"): an older app's profileGuide is ignored.
    // A self-hosted hub's bots run on their machine: there is no computer to pick (an app made for fleetd's cloud may
    // still send one).
    if (input.computer !== undefined)
      throw new ToolError("invalid", "This workspace's bots run on their own machine: there is no computer to pick.", "Leave the computer out.");
    const settings = await settingsOf(hub, r, repo);
    let next = "New tasks of the bot use these settings.";
    if ((input.avatarColor !== undefined || input.avatarShape !== undefined) && input.setup === undefined && input.title === undefined) {
      const look = [input.avatarShape !== undefined ? `a ${input.avatarShape}` : undefined, input.avatarColor !== undefined ? (botColorOf(input.avatarColor) ?? input.avatarColor) : undefined];
      next = `Its bot is ${look.filter((w) => w !== undefined).join(" in ")} on every device now.`;
    } else if (input.merges !== undefined && input.setup === undefined && input.title === undefined) {
      next = whoMergesNext(input.merges);
    } else if (input.mergeMode !== undefined && input.setup === undefined && input.title === undefined) {
      next = mergeModeNext(input.mergeMode);
    } else if (input.review !== undefined && input.setup === undefined && input.title === undefined) {
      next = reviewNext(input.review);
    } else if (input.profileGuide !== undefined && input.setup === undefined && input.title === undefined) {
      next = "Which profile for what is gone: say which model fits what in the bot's Instructions, under \"Models\", or pick its models on its Models.";
    } else if (input.mergeRules !== undefined && input.setup === undefined && input.title === undefined) {
      next = "The merge train reads these rules before its next merge of the bot's PRs.";
    } else if (input.setup !== undefined && !isEmptySetup(input.setup) && !link(hub).can(m, CAP_WORKTREE_SETUP)) {
      next = `New tasks of the bot use these settings. fleetd on ${m} is too old to run setup commands: update fleetd there.`;
    }
    return { settings, next };
  });

  tools.add("project_env_set", async (hub, caller, input) => {
    const m = input.machineId;
    requireRole(caller, "operate", m);
    if (!isHuman(caller)) {
      throw new ToolError("forbidden", "Only a person sets a bot's environment.", `Set it in the app: ${botSettingsPath(undefined, "Environment variables")}.`);
    }
    const r = { machineId: m, projectId: input.projectId };
    if (!store(hub).projectGet(r)) throw unknownProject(r);
    const { env, missed } = await setEnv(hub, caller, r, input.set ?? [], input.remove ?? []);
    return {
      env,
      next:
        missed.length === 0
          ? "Every claude the node starts for the bot from now on gets them; running sessions get them at their next start."
          : `The bot has them, but these didn't take: ${missed.join(", ")}. Set them again to retry.`,
    };
  });
}

/**
 * `project_env_set` once its caller may: the variables set and removed, as `caller` in the vault. Returns the
 * project's variables after it, and what didn't take.
 */
export async function setEnv(
  hub: Hub,
  caller: Caller,
  r: ProjectRef,
  set: EnvVarSet[],
  remove: EnvVarName[],
): Promise<{ env: ProjectEnvVar[]; missed: string[] }> {
  const m = r.machineId;
  const s = projectSettings(hub);
  // Each variable after the change, by name, with its value's size.
  const sizes = new Map(s.env(r).map((v) => [v.name, v.bytes]));
  for (const name of remove) sizes.delete(name);
  for (const v of set) sizes.set(v.name, setBytes(v));
  if (sizes.size > PROJECT_ENV_MAX) {
    throw new ToolError("invalid", `A bot takes at most ${PROJECT_ENV_MAX} variables; this would make ${sizes.size}.`, "Remove some first.");
  }
  const big = set.find((v) => setBytes(v) > ENV_VALUE_MAX_BYTES);
  if (big) {
    throw new ToolError("invalid", `${big.name}'s value is over 64 KiB.`, "Shorten it, or put a file on the machine and set its path instead.");
  }
  const total = [...sizes.values()].reduce((a, b) => a + b, 0);
  if (total > ENV_TOTAL_MAX_BYTES) {
    throw new ToolError("invalid", envTotalOver(total), "Remove or shorten some, or put large values in files on the machine.");
  }
  // The vault keeps them now (W549): a plain value, or a secret sealed to the hub's key, goes straight in. An older
  // app seals a secret to the node's key: it is forwarded as before and moves into the vault from the node.
  const { forNode, missed } = await envIntoVault(hub, caller, r, set, remove);
  if (forNode.set.length > 0 || forNode.remove.length > 0) {
    nodeReady(hub, m);
    let saved;
    try {
      saved = await projectEnv(hub, m, r.projectId, forNode.set, forNode.remove);
    } catch (error) {
      throw fromExecutor(error);
    }
    // Every checkout of the project's repos gets them too, sealed to the same machine (W79).
    for (const checkout of otherCheckouts(hub, r)) {
      try {
        await projectEnv(hub, m, checkout.projectId, forNode.set, forNode.remove);
      } catch (error) {
        missed.push(`${checkout.projectId} (${(error as Error).message})`);
      }
    }
    const rows: EnvRow[] = forNode.set.map((v) => {
      if (v.kind === "plain") return { name: v.name, value: v.value, bytes: Buffer.byteLength(v.value) };
      const fingerprint = saved.find((x) => x.name === v.name)?.fingerprint;
      if (fingerprint === undefined) {
        throw new ToolError("failed", `fleetd on ${m} saved ${v.name} but sent no fingerprint for it.`, `Update fleetd on ${m}, then set ${v.name} again.`);
      }
      return { name: v.name, fingerprint, bytes: setBytes(v) };
    });
    s.envApply(r, rows, forNode.remove, isoMs(hub.clock.now()));
    adoptSoon(hub, m);
  }
  return { env: s.env(r), missed };
}

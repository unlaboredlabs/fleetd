// A project's own settings (the hub's hub/projects/settings.ts, Settings › Projects in the app): `project_settings_get`,
// `project_settings_set` and `project_env_set`, and what is kept of them: `project_settings.setup` (each new
// worktree's commands, in the project's own directory) and the `project_env` rows. Each of the project's other repos
// has its own `setup` (`repos.setup`); none falls back to another's.
//
// A variable goes to the vault first (`Seams.vault`), and what it doesn't take is set on the project's node, which
// keeps the value; only then is it recorded. The row holds a plain variable's value and a secret's fingerprint: a
// secret arrives sealed to the node's box key, is relayed in the same call and is never stored, logged or returned.
//
// A repo's setup commands are also its computer image's recipe: its checkout's node builds the image when they change
// and on a Rebuild, and the settings show it (./image.ts).
//
// What differs from the hub: the tools that ask the node (the worktrees and image a settings read shows, a rename, the
// variables) hold no transaction while it answers; each write is one transaction with its event.
import { offline } from "fleetd/hub/api/refusals";
import { HOSTS, hostOf, repoKeyOf, repoOfKey } from "fleetd/shared/git_host";
import type {
  BotColor,
  EnvVarName,
  EnvVarSet,
  BotShape,
  KnownBotColor,
  KnownBotShape,
  MachineId,
  Merger,
  MergeMode,
  MergeShared,
  ProjectEnvSetInput,
  ProjectEnvSetOutput,
  ProjectEnvVar,
  ProjectRef,
  ProjectRepo,
  ProjectSettings,
  ProjectSettingsGetInput,
  ProjectSettingsGetOutput,
  ProjectSettingsSetInput,
  ProjectSettingsSetOutput,
  ProjectSummary,
  ProjectWorktrees,
  RepoId,
  RepoName,
  RiskRules,
  WorktreeSetup,
} from "fleetd/contracts";
import { BOT_COLORS_WERE, BOT_SHAPES } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { DEFAULT_RISK_RULES, rulesProblems, tidyRules } from "fleetd/hub/train/merge_rules";
import { FLEETD_MERGES_NOW, PEOPLE_MERGE_NOW } from "fleetd/hub/train/notes";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_PROJECT_SETTINGS, CAP_WORKTREE_SETUP } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { EnvSecretSaved } from "fleetd/shared/sessions";
import { allows, append, type Caller, eventsFirst, isHuman, requireRole, together, type Tx, unknownProject } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { leadGet, wakeLead } from "../leads/lead_wakes.ts";
import { locked } from "../leads/start.ts";
import { requireHostedIdle } from "../machines/own.ts";
import { change } from "../tasks/slots.ts";
import { retryDue } from "../tasks/tasks.ts";
import { mayAdminBot } from "./admin_only.ts";
import { type Ctx, fromMachine, inTx, linkOf, nodeCall, READ_TIMEOUT_MS, unknownMachine } from "./discover.ts";
import { imageFrom } from "./image.ts";
import { MachineError } from "./seams.ts";
import { rebindTrain, train as trainOf } from "../train/records.ts";
import { choice, keptLandings, landingsShown, setLanding } from "../train/how_lands.ts";
import { applyUpToDate, readUpToDateIn, upToDateOff } from "../train/up_to_date.ts";
import { scheduleStep } from "../train/merge.ts";
import {
  mergeModeOf,
  mergesOf,
  projectGet,
  projectNamed,
  repos,
  setMergeMode,
  setMerges,
  setRiskRules,
  setSimpleMode,
} from "./store.ts";
import { botSettingsPath } from "../settings_path.ts";
import { keptOf as signinsOf } from "../browser/signins.ts";
import { endAwaySessions } from "../browser/hosting.ts";
import { held, setWaitingOn } from "../chat/messages.ts";
import { ports as chatPorts } from "../chat/ports.ts";

export const PROJECT_ENV_MAX = 100;
/** Largest value of one variable, plain or secret: 64 KiB. */
export const ENV_VALUE_MAX_BYTES = 64 * 1024;
/** All of one project's values together: every one goes into every session's environment. */
export const ENV_TOTAL_MAX_BYTES = 512 * 1024;
const SEAL_OVERHEAD = 48;
/** The colors a bot comes in (app/desktop/src/shared/bot.ts BOT_PAINT), grey its default. */
export const BOT_COLORS: readonly KnownBotColor[] = ["mono", "brown", "red", "orange", "amber", "green", "teal", "blue", "purple", "pink", "grey"];
export const BOT_COLOR_DEFAULT: KnownBotColor = "grey";
/** The shape a bot has when none is kept: every bot made before shapes. */
export const BOT_SHAPE_DEFAULT: KnownBotShape = "pebble";

/** The palette's color `color` is: its own, the one an earlier name became (an older app still sends those, and earlier
 * rows hold them), or undefined for one that isn't a bot's color. */
export const botColorOf = (color: BotColor): KnownBotColor | undefined =>
  (BOT_COLORS as readonly string[]).includes(color) ? (color as KnownBotColor) : BOT_COLORS_WERE[color];

/** The refusal when a change would take a project's values past ENV_TOTAL_MAX_BYTES, naming the total. */
export const envTotalOver = (total: number) => `A bot's variables take at most 512 KiB together; these would take ${Math.ceil(total / 1024)} KiB.`;

/** The bytes standard base64 decodes to; undefined for text that isn't (the hub's `base64_bytes`). */
function base64Bytes(text: string): number | undefined {
  const body = text.replace(/==?$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(body) || body.length % 4 === 1 || text.length % 4 !== 0) return undefined;
  return Math.floor((body.length * 6) / 8);
}

/** A change's value size: a plain value's own, a secret's from its sealed box less the seal's overhead. */
const setBytes = (v: EnvVarSet) => (v.kind === "plain" ? Buffer.byteLength(v.value) : Math.max(0, (base64Bytes(v.sealed) ?? 0) - SEAL_OVERHEAD));

/** A setup with its defaults filled; an older app's or row's time limit and "start anyway" are dropped. */
export const setupOf = (s: Partial<WorktreeSetup> | undefined): WorktreeSetup => ({ commands: s?.commands ?? [], inputs: s?.inputs ?? [] });
const isEmptySetup = (s: WorktreeSetup) => (s.commands ?? []).length === 0;

function parseSetup(json: string | null | undefined): WorktreeSetup | undefined {
  if (!json) return undefined;
  try {
    const setup = setupOf(JSON.parse(json) as Partial<WorktreeSetup>);
    return isEmptySetup(setup) ? undefined : setup;
  } catch {
    return undefined;
  }
}

/** `project.settings` about `r`, with what changed in `data`: every open app reads that project's settings again. */
export async function announce(tx: Tx, clock: Clock, r: ProjectRef, summary: string, data: unknown): Promise<void> {
  await append(tx, clock, { at: isoMs(clock.now()), type: "project.settings", machineId: r.machineId, projectId: r.projectId, summary, data });
}

export const tooOld = (m: string) => new ToolError("invalid", `${m}'s node is too old to take bot settings.`, `Update fleetd on ${m} and restart its node.`);

// ---- What is kept (the hub's `ProjectSettingsStore`), inside the caller's transaction.

/** One row to write: a plain variable's value, or a secret's fingerprint. */
export type EnvRow = { name: EnvVarName; value?: string; fingerprint?: string; bytes: number };

/** The setup commands of the project's own directory; undefined when it has none. */
export async function setup(tx: Tx, r: ProjectRef): Promise<WorktreeSetup | undefined> {
  const [row] = await tx<{ setup: string | null }[]>`select setup from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return parseSetup(row?.setup);
}

/** Replaces the project's setup commands; none turns setup off. */
async function setSetup(tx: Tx, r: ProjectRef, s: WorktreeSetup): Promise<void> {
  const json = isEmptySetup(s) ? null : JSON.stringify(setupOf(s));
  await tx`insert into project_settings (machine_id, project_id, setup) values (${r.machineId}, ${r.projectId}, ${json})
    on conflict (team_id, machine_id, project_id) do update set setup = excluded.setup`;
}

/** One of the project's other repos, by its row; undefined for its own directory (or none named). */
async function otherRepo(tx: Tx, r: ProjectRef, repo: RepoId | undefined): Promise<number | undefined> {
  const n = repo === undefined ? Number.NaN : Number.parseInt(repo.slice(1), 10);
  if (Number.isNaN(n)) return undefined;
  const [row] = await tx<{ machine_id: string; project_id: string }[]>`select checkout_machine_id as machine_id, checkout_project_id as project_id from repos where n = ${n}`;
  return row && !(row.machine_id === r.machineId && row.project_id === r.projectId) ? n : undefined;
}

/** The setup commands a new worktree of `repo` runs: its own directory's, or that repo's own; none falls back. */
export async function setupIn(tx: Tx, r: ProjectRef, repo: RepoId | undefined): Promise<WorktreeSetup | undefined> {
  const n = await otherRepo(tx, r, repo);
  if (n === undefined) return await setup(tx, r);
  const [row] = await tx<{ setup: string | null }[]>`select setup from repos where n = ${n}`;
  return parseSetup(row?.setup);
}

/** Replaces `repo`'s setup commands, none turning its setup off. Its own directory's are the project's. */
export async function setSetupIn(tx: Tx, r: ProjectRef, repo: RepoId | undefined, s: WorktreeSetup): Promise<void> {
  const n = await otherRepo(tx, r, repo);
  if (n === undefined) return await setSetup(tx, r, s);
  await tx`update repos set setup = ${isEmptySetup(s) ? null : JSON.stringify(setupOf(s))} where n = ${n}`;
}

export async function usageTagsEnabled(tx: Tx, bot: ProjectRef): Promise<boolean> {
  const [tagged] = await tx`select 1 from project_env where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
    and name = 'CLIPROXY_USAGE_TAGS' and kind = 'plain' and value = '1'`;
  return tagged !== undefined;
}

/** The project's variables, by name. */
export async function env(tx: Tx, r: ProjectRef): Promise<ProjectEnvVar[]> {
  const rows = await tx<{ name: string; kind: string; value: string | null; fingerprint: string | null; bytes: string; updated_at: string }[]>`
    select name, kind, value, fingerprint, bytes, updated_at from project_env where machine_id = ${r.machineId} and project_id = ${r.projectId} order by name`;
  return rows.map((row) => ({
    name: row.name,
    kind: row.kind === "secret" ? "secret" : "plain",
    ...(row.value !== null ? { value: row.value } : {}),
    ...(row.fingerprint !== null ? { fingerprint: row.fingerprint } : {}),
    bytes: Number(row.bytes),
    updatedAt: row.updated_at,
  }));
}

/** Writes `set` and deletes `remove`, in the caller's transaction. */
export async function envApply(tx: Tx, r: ProjectRef, set: EnvRow[], remove: EnvVarName[], at: string): Promise<void> {
  for (const name of remove) await tx`delete from project_env where machine_id = ${r.machineId} and project_id = ${r.projectId} and name = ${name}`;
  for (const row of set) {
    await tx`insert into project_env (machine_id, project_id, name, kind, value, fingerprint, bytes, updated_at)
      values (${r.machineId}, ${r.projectId}, ${row.name}, ${row.fingerprint !== undefined ? "secret" : "plain"}, ${row.value ?? null}, ${row.fingerprint ?? null}, ${row.bytes}, ${at})
      on conflict (team_id, machine_id, project_id, name) do update set kind = excluded.kind, value = excluded.value,
        fingerprint = excluded.fingerprint, bytes = excluded.bytes, updated_at = excluded.updated_at`;
  }
}

/** A card item gone from the vault: no project pays with it any more (the hub's vault deletes it from the rows). */
export async function cardForget(tx: Tx, cardRef: string): Promise<void> {
  await forEveryBot(tx, "no bot pays with a card that is gone", () => tx`update project_settings set card_ref = null where card_ref = ${cardRef}`.execute());
}

// ---- Changes.

/** The node can take the call: it is the team's, online and new enough. */
async function nodeReady(c: Ctx, m: MachineId): Promise<void> {
  if (!(await inTx(c, (tx) => c.seams.machines.list(tx))).some((x) => x.machineId === m)) throw unknownMachine(m);
  const link = await linkOf(c, m);
  if (!link.linked) throw offline(m);
  if (!link.can(CAP_PROJECT_SETTINGS)) throw tooOld(m);
}

/** Where the project's worktrees live on its node and which are there. */
async function worktreesOf(c: Ctx, m: MachineId, projectId: string): Promise<ProjectWorktrees & { signinsKept?: boolean }> {
  const out = await nodeCall(c, m, "read", { op: "project_worktrees", projectId }, READ_TIMEOUT_MS);
  if (out.kind !== "project_worktrees") throw MachineError.failed(m, "read", "the node sent no worktrees");
  const { kind: _kind, ...worktrees } = out;
  return worktrees as ProjectWorktrees & { signinsKept?: boolean };
}

function parseRiskRules(raw: string | null | undefined): RiskRules {
  if (!raw) return DEFAULT_RISK_RULES;
  try {
    const kept = JSON.parse(raw) as Partial<RiskRules>;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
    return { itself: list(kept.itself) ?? DEFAULT_RISK_RULES.itself, person: list(kept.person) ?? DEFAULT_RISK_RULES.person };
  } catch {
    return DEFAULT_RISK_RULES;
  }
}

const linkHandle = (l: { linked: boolean; capabilities: readonly string[] } | undefined) => ({
  linked: l?.linked === true,
  can: (cap: string) => l?.linked === true && l.capabilities.includes(cap),
});

/**
 * The project's settings, with `setup` that of `repo` (or `repoName`) when one is given. Without `machine`, from the
 * workspace's rows alone, at once: none of what only its machine says (its working copies, its computer image, a
 * profile it keeps from before saved sign-ins), which can take seconds.
 */
async function settingsOf(c: Ctx, caller: Caller, r: ProjectRef, repo: ProjectRepo | undefined, repoName?: RepoName, machine = true): Promise<ProjectSettings> {
  const m = r.machineId;
  // Read every DB fact in one transaction (two parallel waves at most), then run any node reads in parallel with no TX open.
  const loaded = await inTx(c, async (tx) => {
    const [[proj], machines, linkRow, projectRepos, projectEnv, signins] = await together(
      tx<{ data: { title?: string; workspaceRoot?: string }; setup: string | null; own_machines_only: boolean | null; merge_mode: string | null; merge_rules: string | null }[]>`
        select p.data, s.setup, s.own_machines_only, s.merge_mode, s.merge_rules
        from projects p
        left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
        where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId}`,
      c.seams.machines.list(tx),
      c.seams.machines.link(tx, m),
      repos.of(tx, r),
      env(tx, r),
      signinsOf(tx, r),
    );
    if (!proj) throw unknownProject(r);
    let resolvedRepo = repo;
    if (resolvedRepo === undefined && repoName !== undefined) {
      resolvedRepo = projectRepos.find((x) => x.name === repoName);
      if (!resolvedRepo) {
        const names = projectRepos.map((x) => x.name);
        const fix =
          names.length === 0 ? "It has no repos: leave repo out for the bot's own settings." : `Name one of its repos (${names.join(", ")}), or leave repo out for the bot's own settings.`;
        throw new ToolError("not_found", `Bot ${r.projectId} on ${r.machineId} has no repo ${repoName}.`, fix);
      }
    }
    const known = machines.some((x) => x.machineId === m);
    const link = linkHandle(linkRow);
    const checkout = resolvedRepo?.checkout ?? r;
    const isOtherRepo = resolvedRepo !== undefined && !(resolvedRepo.checkout.machineId === r.machineId && resolvedRepo.checkout.projectId === r.projectId);
    const ownRepo = resolvedRepo ?? projectRepos.find((x) => x.checkout.machineId === r.machineId && x.checkout.projectId === r.projectId);
    const sharing = sharerRows(tx, r, projectRepos);
    const [setupVal, checkoutLinkRow, shared, upToDateKept, landing] = await together(
      isOtherRepo && resolvedRepo ? setupIn(tx, r, resolvedRepo.repoId) : Promise.resolve(parseSetup(proj.setup)),
      checkout.machineId === m ? Promise.resolve(linkRow) : c.seams.machines.link(tx, checkout.machineId),
      mergeShared(tx, r, sharing),
      readUpToDateIn(tx, r, proj.merge_mode),
      choice(c.service).offered
        ? together(keptLandings(tx, projectRepos), sharing, isHuman(caller) && caller.person && allows(caller, "operate", m) ? mayAdminBot(tx, caller, m) : Promise.resolve(false))
        : Promise.resolve(undefined),
    );
    return {
      title: proj.data.title ?? r.projectId,
      workspaceRoot: proj.data.workspaceRoot ?? "",
      repo: resolvedRepo,
      known,
      link,
      checkout,
      checkoutLink: linkHandle(checkoutLinkRow),
      base: ownRepo?.base,
      setup: setupVal ?? setupOf(undefined),
      env: projectEnv,
      mergeRules: parseRiskRules(proj.merge_rules),
      signins,
      ownMachinesOnly: proj.own_machines_only === true,
      shared,
      upToDateKept,
      landing,
      verifies: (shared?.mode ?? proj.merge_mode) === "verify_after",
    };
  });

  const readWorktrees = async (): Promise<{ worktrees?: ProjectWorktrees & { signinsKept?: boolean }; worktreesUnknown?: string }> => {
    if (!loaded.known) return { worktreesUnknown: `${m} was removed from this workspace.` };
    if (!loaded.link.linked) return { worktreesUnknown: `${m} is offline.` };
    if (!loaded.link.can(CAP_PROJECT_SETTINGS)) return { worktreesUnknown: `${m}'s node is too old to say: update fleetd there.` };
    try {
      return { worktrees: await worktreesOf(c, m, r.projectId) };
    } catch (error) {
      return { worktreesUnknown: fromMachine(error).message };
    }
  };
  const [{ worktrees, worktreesUnknown }, image] = machine
    ? await Promise.all([readWorktrees(), imageFrom(c, loaded.checkout, loaded.checkoutLink, loaded.setup, loaded.base)])
    : [{}, undefined];
  // The node says with the worktrees whether it holds a profile kept from before saved sign-ins, not imported yet.
  const legacyKept = worktrees?.signinsKept === true;
  if (worktrees) delete worktrees.signinsKept;
  // Only while the bot merges, then verifies: the line under How it merges, as last read (GitHub's read goes beside).
  const upToDate = applyUpToDate(c.service, c.team, r, loaded.upToDateKept);
  const [landings, sharing, canSet] = loaded.landing ?? [];
  const landing = landings && landingsShown(c.service, c.team, r, landings, { sharedWith: sharing!.byRepo, canSet: canSet!, verifies: loaded.verifies });
  return {
    machineId: r.machineId,
    projectId: r.projectId,
    title: loaded.title,
    workspaceRoot: loaded.workspaceRoot,
    ...(loaded.repo ? { repo: loaded.repo.name } : {}),
    env: loaded.env,
    mergeRules: loaded.mergeRules,
    ...(upToDate.length > 0 ? { upToDate } : {}),
    ...(loaded.shared ? { mergeShared: loaded.shared } : {}),
    ...(landing ? { landing } : {}),
    setup: loaded.setup,
    ...(image ? { image } : {}),
    ...(worktrees ? { worktrees } : {}),
    ...(worktreesUnknown !== undefined ? { worktreesUnknown } : {}),
    // The workspace's saved set, or a profile from before that the bot's next session imports (none once forgotten).
    signinsKept: loaded.signins.cookies || (legacyKept && loaded.signins.epoch === 0),
    ...((m !== RUNNER_ID || loaded.ownMachinesOnly) && !loaded.repo ? { ownMachinesOnly: loaded.ownMachinesOnly } : {}),
  } as ProjectSettings;
}

/**
 * Renames the project. The name lives on the node, which renames it in place; the cache takes it at once, and
 * project.settings tells every open app to read its projects again.
 */
export async function rename(c: Ctx, project: ProjectSummary, title: string): Promise<void> {
  const m = project.machineId;
  const r = { machineId: m, projectId: project.projectId };
  if (!(await linkOf(c, m)).linked) throw offline(m);
  await nodeCall(c, m, "project", { op: "project_upsert", projectId: r.projectId, title, workspaceRoot: project.workspaceRoot }, READ_TIMEOUT_MS).catch((e) => {
    throw fromMachine(e);
  });
  await inTx(c, async (tx) => {
    await projectNamed(tx, r, title, project.workspaceRoot, isoMs(c.clock.now()));
    await announce(tx, c.clock, r, `${project.title} renamed ${title}`, { title });
  });
}

/** Gives the project's bot a color of the palette, and tells every app that shows it. An earlier name (an older app's)
 * is kept as it came, so that app still shows its pick; a newer app wears the color it became. */
export async function setColor(tx: Tx, clock: Clock, project: ProjectSummary, color: BotColor): Promise<void> {
  const now = botColorOf(color);
  if (now === undefined) throw new ToolError("invalid", `${color} isn't one of the bot's colors.`, `Pick one of ${BOT_COLORS.join(", ")}.`);
  const r = { machineId: project.machineId, projectId: project.projectId };
  if ((botColorOf(project.avatarColor ?? BOT_COLOR_DEFAULT) ?? BOT_COLOR_DEFAULT) === now) return;
  // Grey, the default (slate, as an older app names it), is kept as none.
  await tx`insert into project_settings (machine_id, project_id, avatar_color) values (${r.machineId}, ${r.projectId}, ${now === BOT_COLOR_DEFAULT ? null : color})
    on conflict (team_id, machine_id, project_id) do update set avatar_color = excluded.avatar_color`;
  await announce(tx, clock, r, `${project.title}'s bot is ${now} now`, { avatarColor: color });
}

/** Gives the project's bot one of the shapes, and tells every app that shows it. */
export async function setShape(tx: Tx, clock: Clock, project: ProjectSummary, shape: BotShape): Promise<void> {
  if (!(BOT_SHAPES as readonly string[]).includes(shape)) throw new ToolError("invalid", `${shape} isn't one of the bot's shapes.`, `Pick one of ${BOT_SHAPES.join(", ")}.`);
  const r = { machineId: project.machineId, projectId: project.projectId };
  if ((project.avatarShape ?? BOT_SHAPE_DEFAULT) === shape) return;
  // Pebble, the default, is kept as none.
  await tx`insert into project_settings (machine_id, project_id, avatar_shape) values (${r.machineId}, ${r.projectId}, ${shape === BOT_SHAPE_DEFAULT ? null : shape})
    on conflict (team_id, machine_id, project_id) do update set avatar_shape = excluded.avatar_shape`;
  await announce(tx, clock, r, `${project.title}'s bot is a ${shape} now`, { avatarShape: shape });
}

/**
 * From when a bot that starts or stops taking its repos' issues now does, kept with its switch and its archiving: labels
 * from before are old. Null where a webhook tells of each label as it is made.
 */
export const issuesSince = (c: Pick<Ctx, "seams" | "clock">): number | null => (c.seams.github.ownLogin?.() ? c.clock.now() : null);

/**
 * Refuses a merge setting on a repo's checkout that another bot holds: the train reads its bot's settings, never its
 * checkout's, so one kept there changes nothing and leaves PRs on the old setting. It names the bot whose settings to change.
 */
async function botsOnly(tx: Tx, project: ProjectSummary, what: string): Promise<void> {
  const [held] = await repos.holders(tx, { machineId: project.machineId, projectId: project.projectId });
  if (!held) return;
  const bot = (await projectGet(tx, held.project))?.title ?? held.project.projectId;
  throw new ToolError("invalid", `${project.title} is ${bot}'s repo, not a bot: ${what} is ${bot}'s.`, `Change it in ${bot}'s settings.`);
}

/**
 * Who merges the project's PRs from now on, a person's pick only (the hub's `setWhoMerges`): the merge train reads it
 * before each merge, so a PR in line is held or taken at its next step. Tells every app; false when it was already so.
 */
export async function setWhoMerges(tx: Tx, clock: Clock, caller: Caller, project: ProjectSummary, merges: Merger): Promise<boolean> {
  if (merges !== "people" && merges !== "fleetd") throw new ToolError("invalid", `${merges as string} isn't who merges.`, "Give people or fleetd.");
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person picks who merges a bot's PRs.", "Ask the human to set Who merges in the bot's settings.");
  }
  return await whoMergesTo(tx, clock, project, merges, caller.name);
}

/**
 * Sets who merges, once the caller may (a person, or a lead making it stricter: ./tighten.ts), as the hub's
 * `whoMergesTo`. Tells every app; false when it was already so.
 */
export async function whoMergesTo(tx: Tx, clock: Clock, project: ProjectSummary, merges: Merger, by?: string): Promise<boolean> {
  await botsOnly(tx, project, "Who merges");
  const r = { machineId: project.machineId, projectId: project.projectId };
  if ((await mergesOf(tx, r)) === merges) return false;
  await setMerges(tx, r, merges);
  await announce(tx, clock, r, merges === "people" ? `People merge ${project.title}'s PRs now` : `fleetd merges ${project.title}'s PRs now`, { merges });
  // The lead was told who merges in earlier wakes and digests: it hears the change at once, quietly, so it never says
  // the old one again ("People merge…" after a switch to fleetd), as the hub tells it.
  const who = by ?? "The bot's settings";
  const line =
    merges === "people"
      ? `${who} set Who merges to people: ${PEOPLE_MERGE_NOW}`
      : `${who} set Who merges to fleetd: ${FLEETD_MERGES_NOW} What you said earlier about people merging this bot's PRs no longer holds: say so if the human asks.`;
  await wakeLead(tx, clock, r, { kind: "line", line: "quiet", text: line });
  await stepNow(tx, clock, r);
  return true;
}

/**
 * The train steps now on each repo where the project has a PR in line: one waiting for a person is taken at once once
 * fleetd merges (otherwise a waiting PR can sit idle until another event steps its repo), and one a new rule holds is held at once.
 */
async function stepNow(tx: Tx, clock: Clock, r: ProjectRef): Promise<void> {
  const repos = await tx<{ repo: string }[]>`select distinct repo from changes where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and state not in ('merged', 'refused', 'abandoned')`;
  for (const { repo } of repos) await scheduleStep(tx, repo, clock.now());
}

/**
 * Replaces the project's risk rules, a person's pick only, once each rule is a named kind of its list or a glob (the
 * hub's `setRules`): the train reads them before each merge. Tells every app.
 */
export async function setRules(tx: Tx, clock: Clock, caller: Caller, project: ProjectSummary, rules: RiskRules): Promise<void> {
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person sets which PRs of a bot merge themselves.", "Ask the human to edit the rules under Who merges in the bot's settings.");
  }
  const tidy = tidyRules(rules);
  const problems = rulesProblems(tidy);
  if (problems.length > 0) throw new ToolError("invalid", `These rules can't be saved: ${problems.slice(0, 5).join("; ")}.`, "Write each rule as a path glob or one of the named kinds.");
  await botsOnly(tx, project, "which PRs merge themselves");
  const r = { machineId: project.machineId, projectId: project.projectId };
  await setRiskRules(tx, r, tidy);
  await announce(tx, clock, r, `${project.title}'s merge rules changed`, { mergeRules: tidy });
  await stepNow(tx, clock, r);
}

/**
 * How the train merges the project's PRs from now on, a person's pick only (the hub's `setHowItMerges`): the train
 * reads it at each step, so a PR already in a batch lands with it and the next ones go the new way. Tells every app;
 * false when it was already so.
 */
export async function setHowItMerges(tx: Tx, clock: Clock, caller: Caller, project: ProjectSummary, mode: MergeMode): Promise<boolean> {
  if (mode !== "test_first" && mode !== "verify_after") throw new ToolError("invalid", `${mode as string} isn't a merge mode.`, "Give test_first or verify_after.");
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person picks how a bot's PRs merge.", "Ask the human to set it next to Who merges in the bot's settings.");
  }
  return await mergeModeTo(tx, clock, project, mode);
}

/**
 * Sets how the bot's PRs merge, once the caller may, for every bot sharing one of its repos (the hub's
 * `mergeModeTo`). Tells every app; false when none changed.
 */
export async function mergeModeTo(tx: Tx, clock: Clock, project: ProjectSummary, mode: MergeMode): Promise<boolean> {
  await botsOnly(tx, project, "how its PRs merge");
  const r = { machineId: project.machineId, projectId: project.projectId };
  // One merge train per GitHub repo: every bot sharing one of this bot's repos goes the same way.
  // Those the caller doesn't see too.
  return await forEveryBot(tx, "a repo's one merge train is every bot's that has it", async () => {
    let changed = false;
    for (const b of [r, ...(await sharers(tx, r))]) {
      if ((await mergeModeOf(tx, b)) === mode) continue;
      await setMode(tx, clock, b, mode);
      changed = true;
    }
    return changed;
  });
}

/** Sets the bot's merge mode and tells its apps. */
async function setMode(tx: Tx, clock: Clock, r: ProjectRef, mode: MergeMode): Promise<void> {
  await setMergeMode(tx, r, mode);
  const title = (await projectGet(tx, r))?.title ?? r.projectId;
  await announce(tx, clock, r, mode === "verify_after" ? `${title}'s PRs merge, then verify now` : `${title}'s PRs are tested, then merged now`, { mergeMode: mode });
}

/** The bots `sharerRows` finds, each once, and the titles of those with each repo. */
type Sharers = { others: { ref: ProjectRef; title: string }[]; firstKey?: string; byRepo: Map<string, string[]> };
/**
 * The other live bots that hold one of the project's GitHub repos (the hub's `sharers`): never a checkout one of them
 * holds, nor an archived bot. They share that repo's merge train, so its merge mode.
 * Only what the asker sees: settings name to their reader the bots that share a repo; what changes those runs for every bot.
 */
async function sharerRows(tx: Tx, r: ProjectRef, knownRepos?: ProjectRepo[]): Promise<Sharers> {
  const keys = hostKeysFrom(knownRepos ?? (await repos.of(tx, r)));
  const byRepo = new Map<string, string[]>();
  if (keys.length === 0) return { others: [], byRepo };
  const rows = await tx<{ machine_id: string; project_id: string; repo_key: string; first_n: string; title: string | null }[]>`
    select r.machine_id, r.project_id, lower(r.repo_key) as repo_key, min(r.n) as first_n, p.data ->> 'title' as title
    from repos r
    left join projects p on p.team_id = r.team_id and p.machine_id = r.machine_id and p.project_id = r.project_id
    left join project_settings s on s.team_id = r.team_id and s.machine_id = r.machine_id and s.project_id = r.project_id
    where lower(r.repo_key) = any (string_to_array(${keys.join("\n")}, E'\n'))
      and not (r.machine_id = ${r.machineId} and r.project_id = ${r.projectId})
      and s.archived_ms is null
      and not exists (
        select 1 from repos h
        where h.checkout_machine_id = r.machine_id and h.checkout_project_id = r.project_id
          and not (h.machine_id = r.machine_id and h.project_id = r.project_id)
      )
    group by r.machine_id, r.project_id, lower(r.repo_key), p.data ->> 'title'
    order by min(r.n)`;
  const seen = new Set<string>();
  const others: { ref: ProjectRef; title: string }[] = [];
  let firstKey: string | undefined;
  for (const key of keys) {
    for (const row of rows) {
      if (row.repo_key !== key) continue;
      if (firstKey === undefined) firstKey = key;
      const repo = repoOfKey(key)!;
      byRepo.set(repo, [...(byRepo.get(repo) ?? []), row.title ?? row.project_id]);
      const k = `${row.machine_id}/${row.project_id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      others.push({ ref: { machineId: row.machine_id, projectId: row.project_id }, title: row.title ?? row.project_id });
    }
  }
  return { others, firstKey, byRepo };
}

/** The bot and every other live one with `repo`, by its name on its host. */
async function botsWith(tx: Tx, r: ProjectRef, repo: string): Promise<ProjectRef[]> {
  const its = (await repos.of(tx, r)).filter((x) => x.repoKey && repoOfKey(x.repoKey.toLowerCase()) === repo);
  return [r, ...(await sharerRows(tx, r, its)).others.map((o) => o.ref)];
}

export async function sharers(tx: Tx, r: ProjectRef): Promise<ProjectRef[]> {
  return (await sharerRows(tx, r)).others.map((o) => o.ref);
}

/**
 * A repo's train goes by a live bot (the train follows its bot's How it merges): one that isn't deleted or being
 * deleted, isn't archived and isn't a checkout another bot holds. A train whose bot isn't live goes, with the merges
 * watched for it, to a live bot of the repo: the one that took the repo first, else the one whose pull request waits
 * on it longest, else `asked`, the bot that enqueues one now. With no live bot, the train of an archived bot and of
 * one being deleted stays as it is, and the train of a bot that is gone or of a checkout goes, with its watched
 * merges, once no pull request of the repo is on its way. The same answer in whatever order bots were archived,
 * deleted or took the repo.
 *
 * The team's events counter first, then the train's row, both held to the end: the order every writer of the row
 * takes them in (a delete's end, a merge seen outside the train), and the row read is the one changed.
 */
export const settleTrain = (tx: Tx, repo: string, asked?: ProjectRef): Promise<void> => forEveryBot(tx, TRAIN, () => settle(tx, repo, asked));

/** Why a train is settled past its caller. */
const TRAIN = "a repo's one train goes by any live bot that has the repo";

async function settle(tx: Tx, repo: string, asked?: ProjectRef): Promise<void> {
  const name = repo.toLowerCase();
  await eventsFirst(tx);
  const [train] = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from trains where repo = ${name} for update`;
  if (!train) return;
  const bots = await tx<{ machine_id: string; project_id: string; bound: boolean; there: boolean; leaving: boolean; held: boolean; archived: boolean }[]>`
    with bots as (
      select ${train.machine_id}::text as machine_id, ${train.project_id}::text as project_id, 0 as o, 0::bigint as n
      union all
      select r.machine_id, r.project_id, 1, min(r.n) from repos r where lower(r.repo_key) = ${repoKeyOf(name).toLowerCase()} group by r.machine_id, r.project_id
      union all
      select c.machine_id, c.project_id, 2, min(c.n) from changes c where c.repo = ${name} and c.state not in ('merged', 'refused', 'abandoned') group by c.machine_id, c.project_id
      union all
      select ${asked?.machineId ?? null}::text, ${asked?.projectId ?? null}::text, 3, 0::bigint where ${asked !== undefined}::bool
    )
    select b.machine_id, b.project_id, b.o = 0 as bound,
      exists (select 1 from projects p where p.machine_id = b.machine_id and p.project_id = b.project_id) as there,
      exists (select 1 from project_erases e where e.machine_id = b.machine_id and e.project_id = b.project_id) as leaving,
      exists (select 1 from repos h where h.checkout_machine_id = b.machine_id and h.checkout_project_id = b.project_id
        and not (h.machine_id = b.machine_id and h.project_id = b.project_id)) as held,
      exists (select 1 from project_settings s where s.machine_id = b.machine_id and s.project_id = b.project_id and s.archived_ms is not null) as archived
    from bots b order by b.o, b.n`;
  const live = (b: (typeof bots)[number]) => b.there && !b.leaving && !b.held && !b.archived;
  const bound = bots[0]!;
  if (live(bound)) return;
  const next = bots.find((b) => !b.bound && live(b));
  if (next) {
    await rebindTrain(tx, name, { machineId: next.machine_id, projectId: next.project_id });
    await tx`update train_watches set machine_id = ${next.machine_id}, project_id = ${next.project_id} where repo = ${name}`;
  } else if ((!bound.there || bound.held) && (await tx`select 1 from changes c where c.repo = ${name} and c.state not in ('merged', 'refused', 'abandoned') limit 1`).length === 0) {
    await tx`delete from trains where repo = ${name}`;
    await tx`delete from train_watches where repo = ${name}`;
    await tx`delete from train_watch_checks where repo = ${name}`;
  }
}

/**
 * `settleTrain` for each train one of `bots` has and each train of a repo one of them lists: where a bot was archived
 * or came back, took a repo, or its delete ended.
 */
export const settleTrains = (tx: Tx, bots: readonly ProjectRef[]): Promise<void> => forEveryBot(tx, TRAIN, async () => {
  for (const r of bots) {
    const keys = await tx<{ key: string }[]>`select distinct lower(repo_key) as key from repos where machine_id = ${r.machineId} and project_id = ${r.projectId} and repo_key is not null`;
    const listed = keys.flatMap((row) => repoOfKey(row.key) ?? []);
    const rows = await tx<{ repo: string }[]>`
      select repo from trains where (machine_id = ${r.machineId} and project_id = ${r.projectId}) or repo = any (string_to_array(${listed.join("\n")}, E'\n'))
      order by repo`;
    for (const row of rows) await settle(tx, row.repo);
  }
});

/** The project's repos on a git host fleetd works with, as their keys (`github.com/acme/shop`), lowercased. */
const hostKeysFrom = (list: ProjectRepo[]): string[] => [
  ...new Set(list.flatMap((x) => {
    const key = x.repoKey?.toLowerCase();
    return key && repoOfKey(key) ? [key] : [];
  })),
];

/**
 * A bot that just took a repo other bots share takes that repo's train's mode with it (the hub's `adoptSharedMode`), so
 * its row and its PRs go one way with theirs from the start. Tells its apps when that changed its mode.
 */
export async function adoptSharedMode(tx: Tx, clock: Clock, r: ProjectRef): Promise<void> {
  const shared = await forEveryBot(tx, TRAIN, () => mergeShared(tx, r));
  if (shared === undefined || (await mergeModeOf(tx, r)) === shared.mode) return;
  await setMode(tx, clock, r, shared.mode);
}

/**
 * How it merges while another bot shares one of its repos: that repo's train's mode, the one its PRs go by
 * (./train/lanes.ts `verifying` reads the train's bot), and those bots' titles. Undefined while no other bot does.
 */
async function mergeShared(tx: Tx, r: ProjectRef, sharing: Promise<Sharers> = sharerRows(tx, r)): Promise<MergeShared | undefined> {
  const { others, firstKey } = await sharing;
  if (others.length === 0) return undefined;
  // No train yet: the bots that had the repo first, whose modes a pick keeps as one.
  const first = others[0]!.ref;
  const repo = firstKey === undefined ? undefined : repoOfKey(firstKey);
  const train = repo === undefined ? undefined : await trainOf(tx, repo);
  const mode = await mergeModeOf(tx, train?.projectRef ?? first);
  return { mode, bots: others.map((o) => o.title) };
}

/** What an older app's review settings get, as a call's `next` (the hub's words). */
export const REVIEW_SETTINGS_GONE =
  "The bot's review settings are gone: fleetd runs a review council on risky PRs automatically, and you can steer it in memory.";

/** An older app's call setting the bot's review level or second opinion, both gone. */
const legacyReview = (input: ProjectSettingsSetInput) =>
  input.review !== undefined || input.reviewSecondOpinion !== undefined || input.reviewSecondOpinionModel !== undefined || input.reviewSecondOpinionAuto !== undefined;

/** What a change of how it merges means, as a call's `next` (the hub's `mergeModeNext`). */
export const mergeModeNext = (mode: MergeMode) =>
  mode === "verify_after"
    ? "Each reviewed PR merges once its own CI passes on a fresh rebase, side by side (4 at once unless the repo's .fleetd/train.json sets ciAtOnce); a red main afterwards is bisected and its culprit reverted."
    : "Ready PRs merge in batches whose combined tree passed CI first.";

/** What a change of who merges means, as a call's `next` (the hub's `whoMergesNext`); `host`: where its people merge. */
export const whoMergesNext = (merges: Merger, host: string = HOSTS.github.name) =>
  merges === "people"
    ? `The merge train still reviews its PRs and keeps them up to date, and merges one itself only when every file matches its merges-itself rules; each of the rest gets a Merge button in the chat once it is reviewed and green, and can be merged on ${host} too.`
    : "The merge train merges each of its PRs once it is reviewed and green; one with the `hold` label waits for a person.";

/** The names of the git hosts the project's repos are on ("GitHub or GitCafe"); GitHub's while it has none. */
export async function hostNames(tx: Tx, r: ProjectRef): Promise<string> {
  const names = hostKeysFrom(await repos.of(tx, r)).map((key) => hostOf(repoOfKey(key)!).name);
  return [...new Set(names)].join(" or ") || HOSTS.github.name;
}

/** The repo named in a call, undefined when none is; an unknown one is refused, with the project's repos to pick from. */
export async function repoNamed(tx: Tx, r: ProjectRef, name: RepoName | undefined): Promise<ProjectRepo | undefined> {
  if (name === undefined) return undefined;
  const repo = await repos.byName(tx, r, name);
  if (repo) return repo;
  const names = (await repos.of(tx, r)).map((x) => x.name);
  const fix =
    names.length === 0 ? "It has no repos: leave repo out for the bot's own settings." : `Name one of its repos (${names.join(", ")}), or leave repo out for the bot's own settings.`;
  throw new ToolError("not_found", `Bot ${r.projectId} on ${r.machineId} has no repo ${name}.`, fix);
}

/** The switch's title on the bot's Bot tab (the hub's `PROOF_BY_USE`). */
export const PROOF_BY_USE = "Check changes on screens before merge";

/** The project and the repo a call names, read in one short transaction. */
async function target(c: Ctx, r: ProjectRef, name: RepoName | undefined): Promise<[ProjectSummary, ProjectRepo | undefined]> {
  return await inTx(c, async (tx) => {
    const project = await projectGet(tx, r);
    if (!project) throw unknownProject(r);
    return [project, await repoNamed(tx, r, name)];
  });
}

export async function settingsGet(c: Ctx, caller: Caller, input: ProjectSettingsGetInput): Promise<ProjectSettingsGetOutput> {
  requireRole(caller, "read", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  // The app shows the bot's settings read-only to a caller `project_settings_set` would refuse.
  return { settings: await settingsOf(c, caller, r, undefined, input.repo, input.machine !== false), ...(allows(caller, "operate", input.machineId) ? {} : { readOnly: true }) };
}

export async function settingsSet(c: Ctx, caller: Caller, input: ProjectSettingsSetInput): Promise<ProjectSettingsSetOutput> {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  const r = { machineId: m, projectId: input.projectId };
  if (input.landing && !choice(c.service).offered) throw new ToolError("invalid", "How changes land can't be chosen yet.");
  const [project, repo] = await target(c, r, input.repo);
  const { simpleMode, ownMachinesOnly } = input;
  if (ownMachinesOnly !== undefined) {
    if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person can change where this bot's agents can run.");
    if ((ownMachinesOnly && m === RUNNER_ID) || repo) throw new ToolError("invalid", "Set own machines only on a bot on a linked machine.");
  }
  if (simpleMode !== undefined && !isHuman(caller)) throw new ToolError("forbidden", "Only a person can change Simple mode.", `Ask the person to change it in ${botSettingsPath(project.title, "Simple")}.`);
  // Refused before anything is saved, its rename included: a checkout another bot holds takes none of these.
  const botWords: [unknown, string][] = [
    [input.merges, "Who merges"],
    [input.mergeRules, "which PRs merge themselves"],
    [input.mergeMode, "how its PRs merge"],
    [input.landing, "how its changes land"],
    [input.issueOrders, "whether its GitHub issues open orders"],
    [ownMachinesOnly, "where its agents can run"],
  ];
  const asked = botWords.find(([v]) => v !== undefined);
  if (asked) await inTx(c, (tx) => botsOnly(tx, project, asked[1]));
  const save = async () => {
    if (ownMachinesOnly) {
      const lead = await inTx(c, (tx) => leadGet(tx, r));
      if (lead?.runsOn) throw new ToolError("invalid", `This bot's lead already runs on ${lead.runsOn === RUNNER_ID ? "fleetd's computers" : lead.runsOn}. You can turn this on only when its lead is on ${m}.`);
    }
    if (input.title !== undefined && input.title !== project.title) await rename(c, project, input.title);
    await inTx(c, saveSettings);
  };
  const saveSettings = async (tx: Tx) => {
    // What an older app sends for the removed switch is dropped as the call is decoded: every project is everyone's on
    // the team. So is the chat's tags trial's (`chatTags`), gone: no message is about an order any more.
    if (input.avatarColor !== undefined) await setColor(tx, c.clock, project, input.avatarColor);
    if (input.avatarShape !== undefined) await setShape(tx, c.clock, project, input.avatarShape);
    if (ownMachinesOnly !== undefined) {
      const [changed] = ownMachinesOnly
        ? await tx`insert into project_settings (machine_id, project_id, own_machines_only) values (${m}, ${r.projectId}, true)
            on conflict (team_id, machine_id, project_id) do update set own_machines_only = true where not project_settings.own_machines_only returning 1`
        : await tx`update project_settings set own_machines_only = false where machine_id = ${m} and project_id = ${r.projectId} and own_machines_only returning 1`;
      if (changed) {
        if (ownMachinesOnly) await endAwaySessions(tx, c.service, r);
        else {
          for (const message of await held(tx, r)) {
            if (message.waitingOn) await setWaitingOn(tx, c.clock, message, undefined);
            await chatPorts(c.service).leads.deliver(tx, r, message, { now: false });
          }
        }
        await change(tx, c.clock, () => [undefined, true]);
        if (ownMachinesOnly) await requireHostedIdle(tx, r);
        await retryDue(tx);
        await announce(tx, c.clock, r, `${project.title}: own machines only ${ownMachinesOnly ? "on" : "off"}`, { ownMachinesOnly });
      }
    }
    if (simpleMode !== undefined) {
      // Kept even when it already shows this way: from now on it is the person's pick, whatever repo comes.
      const changed = await setSimpleMode(tx, r, simpleMode);
      if (changed && simpleMode !== project.simpleMode) await announce(tx, c.clock, r, `${project.title}: Simple mode ${simpleMode ? "on" : "off"}`, { simpleMode });
    }
    if (input.merges !== undefined) await setWhoMerges(tx, c.clock, caller, project, input.merges);
    if (input.mergeRules !== undefined) await setRules(tx, c.clock, caller, project, input.mergeRules);
    if (input.issueOrders !== undefined) await botsOnly(tx, project, "whether its GitHub issues open orders");
    if (input.issueOrders !== undefined && input.issueOrders !== (project.issueOrders ?? true)) {
      // Only a person flips it: an order's text (an issue's, among others) never reaches a bot's settings.
      if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person turns issues as orders on or off.", `Ask the person to flip it in ${botSettingsPath(project.title, "Start orders from GitHub issues")}.`);
      // Issues as orders (src/github/issues.ts): on is kept as none.
      await tx`insert into project_settings (machine_id, project_id, issue_orders, issues_since_ms) values (${r.machineId}, ${r.projectId}, ${input.issueOrders ? null : 0}, ${issuesSince(c)})
        on conflict (team_id, machine_id, project_id) do update set issue_orders = excluded.issue_orders, issues_since_ms = excluded.issues_since_ms`;
      await announce(tx, c.clock, r, `${project.title}'s GitHub issues labelled fleetd ${input.issueOrders ? "open orders" : "no longer open orders"}`, { issueOrders: input.issueOrders });
    }
    if (input.proofByUse !== undefined && input.proofByUse !== (project.proofByUse === true)) {
      // A person's alone, like issues as orders: each run costs, and an order's text never reaches a bot's settings.
      if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person turns checks on screens on or off.", `Ask the person to flip it in ${botSettingsPath(project.title, PROOF_BY_USE)}.`);
      // Off, the default, is kept as none.
      await tx`insert into project_settings (machine_id, project_id, proof_by_use) values (${r.machineId}, ${r.projectId}, ${input.proofByUse ? 1 : null})
        on conflict (team_id, machine_id, project_id) do update set proof_by_use = excluded.proof_by_use`;
      await announce(tx, c.clock, r, `${project.title}'s changes ${input.proofByUse ? "are" : "are no longer"} checked on screens before merge`, { proofByUse: input.proofByUse });
    }
    if (input.mergeMode !== undefined) await setHowItMerges(tx, c.clock, caller, project, input.mergeMode);
    // The bot's review settings went (the hub's): risky PRs get the review council by themselves, steered in memory.
    // An older app's review and reviewSecondOpinion* are ignored, kept columns and all.
    // Which profile for what went (model rules live in memory): an older app's profileGuide is ignored.
    if (input.setup !== undefined) await setSetupIn(tx, r, repo?.repoId, input.setup);
  };
  if (ownMachinesOnly) await locked(c.service, c.team, r, save);
  else await save();
  // GitHub's rules are changed with no transaction open; an admin's alone.
  if (input.upToDateOff !== undefined) {
    requireRole(caller, "admin", m);
    const name = await upToDateOff(c.service, c.team, r, input.upToDateOff);
    await inTx(c, (tx) => announce(tx, c.clock, r, `${name} no longer requires branches to be up to date`, { upToDateOff: name }));
  }
  // Its repo is looked at on its host before the choice is kept, so with no transaction open either.
  const landingSaid = input.landing && (await setLanding(c.service, c.team, caller, input.landing, await inTx(c, (tx) => repos.of(tx, r)), (tx, name) => botsWith(tx, r, name)));
  const settings = await settingsOf(c, caller, r, repo);
  let next = "New tasks of the bot use these settings.";
  if (input.avatarShape !== undefined && input.avatarColor === undefined && input.setup === undefined && input.title === undefined) {
    next = `Its bot is a ${input.avatarShape} on every device now.`;
  } else if (input.avatarColor !== undefined && input.setup === undefined && input.title === undefined) next = `Its bot is ${botColorOf(input.avatarColor) ?? input.avatarColor} on every device now.`;
  else if (input.merges !== undefined && input.setup === undefined && input.title === undefined) next = whoMergesNext(input.merges, await inTx(c, (tx) => hostNames(tx, r)));
  else if (input.mergeMode !== undefined && input.setup === undefined && input.title === undefined) next = mergeModeNext(input.mergeMode);
  else if (legacyReview(input) && input.setup === undefined && input.title === undefined && input.mergeRules === undefined) next = REVIEW_SETTINGS_GONE;
  else if (input.profileGuide !== undefined && input.setup === undefined && input.title === undefined) {
    next = "Which profile for what is gone: tell the lead which model fits what (it saves the rule in Memory), or pick its models on its Models.";
  }
  else if (input.mergeRules !== undefined && input.setup === undefined && input.title === undefined) next = "The merge train reads these rules before its next merge of the bot's PRs.";
  else if (input.setup !== undefined && !isEmptySetup(input.setup) && !(await linkOf(c, m)).can(CAP_WORKTREE_SETUP)) {
    next = `New tasks of the bot use these settings. ${m}'s node is too old to run setup commands: update fleetd there.`;
  }
  return { settings, next: landingSaid ?? next };
}

export async function envSet(c: Ctx, caller: Caller, input: ProjectEnvSetInput): Promise<ProjectEnvSetOutput> {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person sets a bot's environment.", `Set it in the app: ${botSettingsPath(undefined, "Environment variables")}.`);
  const r = { machineId: m, projectId: input.projectId };
  await target(c, r, undefined);
  const { env: after, missed } = await setEnv(c, caller, r, input.set ?? [], input.remove ?? []);
  return {
    env: after,
    next:
      missed.length === 0
        ? "Every claude the node starts for the bot from now on gets them; running sessions get them at their next start."
        : `The bot has them, but these didn't take: ${missed.join(", ")}. Set them again to retry.`,
  };
}

/** The project's variables on its node: the fingerprint of each secret it saved. */
async function projectEnv(c: Ctx, m: MachineId, projectId: string, set: EnvVarSet[], remove: EnvVarName[]): Promise<EnvSecretSaved[]> {
  const out = await nodeCall(c, m, "project", { op: "project_env", projectId, set, remove }, READ_TIMEOUT_MS);
  if (out.kind !== "project_env") throw MachineError.failed(m, "project", "the node sent no answer to project_env");
  return out.secrets;
}

/**
 * `project_env_set` once its caller may: the variables set and removed, as `caller` in the vault. Returns the
 * project's variables after it, and what didn't take.
 */
export async function setEnv(c: Ctx, caller: Caller, r: ProjectRef, set: EnvVarSet[], remove: EnvVarName[]): Promise<{ env: ProjectEnvVar[]; missed: string[] }> {
  const m = r.machineId;
  // Each variable after the change, by name, with its value's size.
  const { sizes, checkouts } = await inTx(c, async (tx) => {
    const sizes = new Map((await env(tx, r)).map((v) => [v.name, v.bytes]));
    const checkouts = (await repos.of(tx, r)).map((repo) => repo.checkout).filter((x) => !(x.machineId === r.machineId && x.projectId === r.projectId) && x.machineId === m);
    return { sizes, checkouts };
  });
  for (const name of remove) sizes.delete(name);
  for (const v of set) sizes.set(v.name, setBytes(v));
  if (sizes.size > PROJECT_ENV_MAX) throw new ToolError("invalid", `A bot takes at most ${PROJECT_ENV_MAX} variables; this would make ${sizes.size}.`, "Remove some first.");
  const big = set.find((v) => setBytes(v) > ENV_VALUE_MAX_BYTES);
  if (big) throw new ToolError("invalid", `${big.name}'s value is over 64 KiB.`, "Shorten it, or put a file on the machine and set its path instead.");
  const total = [...sizes.values()].reduce((a, b) => a + b, 0);
  if (total > ENV_TOTAL_MAX_BYTES) throw new ToolError("invalid", envTotalOver(total), "Remove or shorten some, or put large values in files on the machine.");
  // The vault keeps what it takes; what it doesn't goes to the node, a secret still sealed to the node's key.
  const { forNode, missed } = await c.seams.vault.envIntoVault(c.service, c.team, caller, r, set, remove);
  if (forNode.set.length > 0 || forNode.remove.length > 0) {
    await nodeReady(c, m);
    const saved = await projectEnv(c, m, r.projectId, forNode.set, forNode.remove).catch((e) => {
      throw fromMachine(e);
    });
    // Every checkout of the project's repos gets them too, sealed to the same machine.
    for (const checkout of checkouts) {
      try {
        await projectEnv(c, m, checkout.projectId, forNode.set, forNode.remove);
      } catch (error) {
        missed.push(`${checkout.projectId} (${(error as Error).message})`);
      }
    }
    const rows: EnvRow[] = forNode.set.map((v) => {
      if (v.kind === "plain") return { name: v.name, value: v.value, bytes: Buffer.byteLength(v.value) };
      const fingerprint = saved.find((x) => x.name === v.name)?.fingerprint;
      if (fingerprint === undefined) {
        throw new ToolError("failed", `${m}'s node saved ${v.name} but sent no fingerprint for it.`, `Update fleetd on ${m}, then set ${v.name} again.`);
      }
      return { name: v.name, fingerprint, bytes: setBytes(v) };
    });
    await inTx(c, (tx) => envApply(tx, r, rows, forNode.remove, isoMs(c.clock.now())));
    c.seams.vault.adoptSoon(c.service, c.team, m);
  }
  return { env: await inTx(c, (tx) => env(tx, r)), missed };
}

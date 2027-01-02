// The profiles agents and leads run on (the hub's hub/projects/profiles.ts), now kept only for fleetd's own use: each a
// model, a reasoning level and fast mode, one per Leads or Agents pick (./picks.ts makes the one a pick needs). No
// screen shows them; launches, refusals and time spans key by their names. `profiles_list`, `profile_create`,
// `profile_update`, `profile_delete` and `profiles_guide_set` stay one release for apps from before Settings › AI:
// marking one the lead's or the default pins the workspace's Leads or Agents to its model, the list marks the ones the
// workspace's picks run on, and Which profile for what is gone (model rules live in memory).
//
// What differs from the hub:
// - A change that can move what leads run on (a create, update or delete, a refused model) marks the running leads
//   whose session launched on another to switch, once it commits (the leads area's `leadProfileChanged`): the hub
//   marks them only as it restarts from Settings, which this service doesn't.
// - The hub's migration makes its two first profiles (`high`, the default, and `medium`). A team is a row here, so
//   they are made in the team's first transaction that needs them (`seed`), under the table's unique keys: two
//   instances seeding at once make them once.
// - The models offered are what the team's Claude API key lists (the hub asks a machine holding it, and keeps the
//   answer in memory); that is the Claude accounts' part, behind `Seams.claude`. Without one the list is
//   fleetd's own, as on a hub without an API key. Antigravity's follow, as on the hub.
import type { AiPickPart, Effort, Profile, ProfileCreateInput, ProfileCreateOutput, ProfileDeleteOutput, ProfileModel, ProfilesGuideSetOutput, ProfilesListInput, ProfilesListOutput, ProfileUpdateInput, ProfileUpdateOutput, ProjectRef } from "fleetd/contracts";
import { catalogOf, columnSpeed, companyOf, isGrokBeta, pinned, resolvePick, type RunsOn, shortName, type Speed, speedColumn, speedFlags, speedOf, speedsOf } from "fleetd/shared/ai_models";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { isConnectionModel } from "fleetd/shared/connections";
import { EFFORTS, effortsOf } from "fleetd/shared/efforts";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere, type Caller, isHuman, requireRole, type Service, together, type Tx, unknownProject } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import type { Seams } from "./seams.ts";
import { projectGet } from "./store.ts";
import { leadProfileChanged, profileChanged, switchDue } from "../leads/fresh.ts";
import { leadGet } from "../leads/lead_wakes.ts";
import { isModelServed, unservedReason, type ServedModels, servedModels } from "./models.ts";
import { aiPage, autoModelFor, isPinned, offering, pickProfile, picksOf, profileFor, profileOf, runsOn, setPick } from "./picks.ts";

export const PROFILES_MAX = 50;

/** fleetd's own list of current Claude models, for a team without an API key or whose endpoint lists none. */
export const BUILTIN_MODELS: [string, string][] = [
  ["claude-opus-5-6", "Claude Opus 5.6"],
  ["claude-opus-5-5", "Claude Opus 5.5"],
  ["claude-mythos-5-2", "Claude Mythos 5.2"],
  ["claude-fable-5-2", "Claude Fable 5.2"],
  ["claude-fable-5-1", "Claude Fable 5.1"],
  ["claude-sonnet-5-6", "Claude Sonnet 5.6"],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
  ["claude-haiku-5-5", "Claude Haiku 5.5"],
  ["claude-fable-5", "Claude Fable 5"],
  ["claude-opus-5", "Claude Opus 5"],
  ["claude-sonnet-5", "Claude Sonnet 5"],
  ["claude-opus-4-8", "Claude Opus 4.8"],
];

/** Google Antigravity's models (a copy of the hub's ANTIGRAVITY_MODELS): a profile on one runs its agents on `agy acp`.
 * Any other model Antigravity offers runs too, as `antigravity/<model>`. */
export const ANTIGRAVITY_MODELS: [string, string][] = [
  ["gemini-4-neon", "Gemini 4 Neon (Antigravity)"],
  ["gemini-4-argon", "Gemini 4 Argon (Antigravity)"],
  ["gemini-helium", "Gemini Helium (Antigravity)"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen (Antigravity)"],
  ["gemini-4-carbon", "Gemini 4 Carbon (Antigravity)"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash (Antigravity)"],
];
const antigravityModels = (): ProfileModel[] => ANTIGRAVITY_MODELS.map(([id, name]) => ({ id, displayName: name, fast: false }) as ProfileModel);
/** OpenAI's models (a copy of the hub's OPENAI_MODELS): a profile on one runs its agents on the Codex app-server, on
 * its person's ChatGPT sign-in or the workspace's OpenAI key. Any other model Codex offers runs too, as `openai/<model>`. */
export const OPENAI_MODELS: [string, string][] = [
  ["gpt-6.2-sol", "GPT-6.2 Sol (OpenAI)"],
  ["gpt-6.3-astra", "GPT-6.3 Astra (OpenAI)"],
  ["gpt-6.2-astra", "GPT-6.2 Astra (OpenAI)"],
  ["gpt-6.1-sol", "GPT-6.1 Sol (OpenAI)"],
  ["gpt-6.1-terra", "GPT-6.1 Terra (OpenAI)"],
  ["gpt-6-sol", "GPT-6 Sol (OpenAI)"],
  ["gpt-6-astra", "GPT-6 Astra (OpenAI)"],
  ["gpt-6-luna", "GPT-6 Luna (OpenAI)"],
  ["gpt-5.6-luna", "GPT-5.6 Luna (OpenAI)"],
];
const openaiModels = (): ProfileModel[] => OPENAI_MODELS.map(([id, name]) => ({ id, displayName: name, fast: hasFast(id) }) as ProfileModel);
/** A model Antigravity or Codex runs that its list doesn't name. */
const ANY_OTHER = /^(antigravity|openai|xai)\/\S+$/;

/** How a chat line names what a lead runs on (a copy of the hub's `runsOnLabel`): its model's short name and level
 * ("Opus 5.5, high reasoning"), never a profile's name. */
export const runsOnLabel = (c: { model?: string | undefined; effort?: string | undefined; fast?: boolean | undefined; ultrafast?: boolean | undefined }): string =>
  c.model === undefined ? "its default model" : `${shortName(c.model, speedOf(c))}${c.effort === undefined ? "" : `, ${c.effort} reasoning`}`;

/** Whether `model` has a Fast speed: Claude Code's fast mode, OpenAI's Fast. */
export const hasFast = (model: string) => speedsOf(model).includes("fast");

/** `speed` on `model` if the model offers it; an Ultrafast on a model without it Fast if it has that; else Standard. */
const offeredSpeed = (model: string, speed: Speed | undefined): Speed | undefined => {
  if (speed === undefined || speedsOf(model).includes(speed)) return speed;
  return speed === "ultrafast" && hasFast(model) ? "fast" : undefined;
};

/** A profile's model unless claude refused it. An added endpoint's is kept: there is no other of that endpoint to run on. */
export const usableModel = (p: Profile) => (p.refused === undefined || isConnectionModel(p.model) ? p.model : undefined);

/** What a launch on one profile sends the node. */
export type Chosen = { profile: string; model?: string; effort: Effort; fast: boolean; ultrafast?: boolean; helperModel?: string };

export type Listed = [ProfileModel[], "api" | "builtin"];
export const builtinModels = (): Listed => [BUILTIN_MODELS.map(([id, name]) => ({ id, displayName: name, fast: hasFast(id) }) as ProfileModel), "builtin"];

/** A new profile, or what an update changes. */
/** `ultrafast`: Ultrafast (`fast` 2 in the row); `fast` then false. */
export type ProfileEdit = { name?: string; model?: string; effort?: Effort; fast?: boolean; ultrafast?: boolean; default: boolean; lead?: boolean };

/** A change the profiles refuse, in a person's words. */
const refused = (why: string) => new ToolError("invalid", `${why}.`, "Pick another and try again.");

type Row = { id: string; name: string; model: string; effort: string; fast: string; is_default: string; refused: string | null; set_at: string; is_lead: string };

function rowOf(r: Row): Profile {
  const effort = (EFFORTS as string[]).includes(r.effort) ? (r.effort as Effort) : "high";
  const p: Profile = {
    id: Number(r.id),
    name: r.name,
    // Deprecated, always empty: sent one release more so an older app or an open tab that still reads it keeps
    // working (Which profile for what replaced it); a later release drops it, as the hub does.
    note: "",
    model: r.model,
    effort,
    fast: columnSpeed(r.fast) === "fast",
    ...(columnSpeed(r.fast) === "ultrafast" ? { ultrafast: true } : {}),
    default: Number(r.is_default) !== 0,
    lead: Number(r.is_lead) !== 0,
    updatedAt: r.set_at,
  } as Profile;
  if (r.refused !== null) p.refused = r.refused;
  return p;
}

/**
 * The team's first profiles, as the hub's migration makes them, once: `high` (the default, 1) and `medium` (2). Two
 * instances seeding at once take turns on a lock of the team's that ends with the transaction (nothing is held on a
 * pooled connection), so the second finds them made and no number is spent twice.
 */
export async function seed(tx: Tx, clock: Clock): Promise<void> {
  const [any] = await tx`select 1 from profiles limit 1`;
  if (any) return;
  await tx`select pg_advisory_xact_lock(hashtextextended('fleetd.profiles:' || current_setting('fleetd.team'), 0))`;
  const [made] = await tx`select 1 from profiles limit 1`;
  if (made) return;
  const at = isoMs(clock.now());
  await tx`insert into profiles (name, model, effort, is_default, set_at) values ('high', 'claude-opus-5-6', 'high', 1, ${at})`;
  await tx`insert into profiles (name, model, effort, is_default, set_at) values ('medium', 'claude-opus-5-6', 'medium', 0, ${at})`;
}

/** The team's `profiles` rows (the hub's `ProfileStore`), inside the caller's transaction. */
export const profiles = {
  /** Every profile, the default first, then by name. */
  async list(tx: Tx): Promise<Profile[]> {
    return (await tx<Row[]>`select team_id, id, name, model, effort, fast, is_default, refused, set_at, is_lead from profiles order by is_default desc, name`).map(rowOf);
  },

  async get(tx: Tx, id: number): Promise<Profile | undefined> {
    const [row] = await tx<Row[]>`select team_id, id, name, model, effort, fast, is_default, refused, set_at, is_lead from profiles where id = ${id}`;
    return row ? rowOf(row) : undefined;
  },

  async byName(tx: Tx, name: string): Promise<Profile | undefined> {
    const [row] = await tx<Row[]>`select team_id, id, name, model, effort, fast, is_default, refused, set_at, is_lead from profiles where name = ${name}`;
    return row ? rowOf(row) : undefined;
  },

  /** The team's default. */
  async defaultProfile(tx: Tx): Promise<Profile> {
    const [row] = await tx<Row[]>`select team_id, id, name, model, effort, fast, is_default, refused, set_at, is_lead from profiles where is_default = 1`;
    if (!row) throw refused("the workspace has no default profile");
    return rowOf(row);
  },

  /** The profile leads start on: the one marked, else the default. */
  async leadProfile(tx: Tx): Promise<Profile> {
    const [row] = await tx<Row[]>`select team_id, id, name, model, effort, fast, is_default, refused, set_at, is_lead from profiles where is_lead = 1`;
    return row ? rowOf(row) : await profiles.defaultProfile(tx);
  },

  /** The profile a bot's lead runs on now: its Leads pick's (the hub's `leadProfileOf`). */
  async leadProfileFor(tx: Tx, clock: Clock, r: ProjectRef, served?: ServedModels): Promise<Profile> {
    const found = await profiles.byName(tx, await pickProfile(tx, clock, r, "leads", served));
    if (!found) throw new ToolError("failed", "The lead's model was not read.", "Retry.");
    return found;
  },

  /** Adds a profile; `edit` has every field but `fast`. A name taken is refused. */
  async create(tx: Tx, edit: ProfileEdit, at: string): Promise<Profile> {
    const { name, model, effort } = edit;
    if (name === undefined || model === undefined || effort === undefined) throw refused("a profile needs a name, a model and an effort");
    if (await profiles.byName(tx, name)) throw refused(`a profile is already named ${name}`);
    if (edit.default) await tx`update profiles set is_default = 0 where is_default = 1`;
    if (edit.lead === true) await tx`update profiles set is_lead = 0 where is_lead = 1`;
    const [row] = await tx<Row[]>`
      insert into profiles (name, model, effort, fast, is_default, set_at, is_lead)
      values (${name}, ${model}, ${effort}, ${speedColumn(speedOf(edit))}, ${edit.default ? 1 : 0}, ${at}, ${edit.lead === true && !edit.default ? 1 : 0})
      returning team_id, id, name, model, effort, fast, is_default, refused, set_at, is_lead`;
    if (!row) throw refused("the new profile was not read back");
    return rowOf(row);
  },

  /**
   * Changes the fields `edit` sets. A new model clears a refusal; `default` makes it the default. A name another
   * profile has is refused; a rename moves the tasks not yet ended to the new name, ended ones keep the old.
   */
  async update(tx: Tx, id: number, edit: ProfileEdit, at: string): Promise<Profile> {
    const old = await profiles.get(tx, id);
    if (!old) throw refused(`no profile has id ${id}`);
    if (edit.name !== undefined && ((await profiles.byName(tx, edit.name))?.id ?? id) !== id) throw refused(`a profile is already named ${edit.name}`);
    const model = edit.model ?? old.model;
    const keptRefusal = model === old.model ? (old.refused ?? null) : null;
    if (edit.default) await tx`update profiles set is_default = 0 where is_default = 1 and id != ${id}`;
    // Picking it for the lead moves the mark here, or off every profile when this is the default.
    if (edit.lead === true) await tx`update profiles set is_lead = 0 where is_lead = 1 and id != ${id}`;
    const isDefault = edit.default || old.default;
    const lead = (edit.lead ?? old.lead ?? false) && !isDefault;
    await tx`update profiles set name = ${edit.name ?? old.name}, model = ${model}, effort = ${edit.effort ?? old.effort},
        fast = ${speedColumn(edit.fast === undefined && edit.ultrafast === undefined ? speedOf(old) : speedOf(edit))}, is_default = ${isDefault ? 1 : 0}, refused = ${keptRefusal}, set_at = ${at}, is_lead = ${lead ? 1 : 0}
      where id = ${id}`;
    // A rename carries the tasks not yet ended with it: they start again on it, and delete sees them.
    if (edit.name !== undefined && edit.name !== old.name) {
      await forEveryBot(tx, "a profile's new name is every bot's", () => tx`update tasks set data = jsonb_set(data, '{profile}', to_jsonb(${edit.name}::text))
        where state in ('queued', 'running', 'idle') and data ->> 'profile' = ${old.name}`);
    }
    const updated = await profiles.get(tx, id);
    if (!updated) throw refused(`no profile has id ${id}`);
    return updated;
  },

  /**
   * Moves the default mark to `name` when it is a profile and isn't marked already, so the stored default (the list's
   * first row, the fallback for a name that's gone) is the one the workspace's Agents pick runs on.
   */
  async markDefault(tx: Tx, name: string): Promise<boolean> {
    const to = await profiles.byName(tx, name);
    if (to === undefined || to.default) return false;
    await tx`select pg_advisory_xact_lock(hashtextextended('fleetd.profiles:' || current_setting('fleetd.team'), 0))`;
    const again = await profiles.byName(tx, name);
    if (again === undefined || again.default) return false;
    await tx`update profiles set is_default = 0 where is_default = 1 and id != ${again.id}`;
    await tx`update profiles set is_default = 1 where id = ${again.id}`;
    return true;
  },

  /** Removes a profile and every project's choice of it, for its agents and its lead. The caller refuses the default and one in use. */
  async delete(tx: Tx, id: number): Promise<void> {
    await forEveryBot(tx, "no bot keeps a profile that is gone", async () => {
      await tx`delete from project_profiles where profile_id = ${id}`;
      await tx`update project_settings set lead_profile = null where lead_profile = ${id}`;
    });
    await tx`delete from profiles where id = ${id} and is_default = 0`;
  },

  /**
   * The tasks not yet ended that run on `name`, as ids.
   * Only what the asker sees: the delete itself asks again over every bot.
   */
  async inUse(tx: Tx, name: string): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`select 'T' || n as id from tasks where state in ('queued', 'running', 'idle') and data ->> 'profile' = ${name} order by n`;
    return rows.map((r) => r.id);
  },

  /** claude refused `model` for a session launched at `launchedAt`: every profile on it set before then is marked refused. */
  async refuse(tx: Tx, model: string, launchedAt: string, why: string): Promise<boolean> {
    const rows = await tx`update profiles set refused = ${why} where model = ${model} and refused is null and set_at <= ${launchedAt} returning id`;
    // A refused model changes what a profile runs on, the lead's among them.
    if (rows.length > 0) await leadProfileChanged(tx);
    return rows.length > 0;
  },

  /** What a new agent of `name` is launched with; a name no profile has any more runs on the default. */
  async chosen(tx: Tx, clock: Clock, name: string): Promise<Chosen> {
    await seed(tx, clock);
    const profile = (await profiles.byName(tx, name)) ?? (await profiles.defaultProfile(tx));
    const model = usableModel(profile);
    // Kept on Chosen until the fleetd package's launchCall derives helperModel from model; always follows the
    // session's own Claude model, never the hidden default profile row.
    const helper = model !== undefined && companyOf(model) === "claude" ? model : undefined;
    const speed = offeredSpeed(profile.model, speedOf(profile));
    return {
      profile: profile.name,
      ...(model !== undefined ? { model } : {}),
      effort: profile.effort,
      fast: speed === "fast",
      ...(speed === "ultrafast" ? { ultrafast: true } : {}),
      ...(helper !== undefined ? { helperModel: helper } : {}),
    };
  },
};

/** The models a profile may pick: Claude's, what the team's API key lists, else fleetd's own list; then Antigravity's
 * and OpenAI's (filtered by what their workspace endpoints serve).
 * Read with no transaction open. */
export async function models(seams: Seams, service: Service, team: string): Promise<Listed> {
  return (await modelsServed(seams, service, team))[0];
}

/** models, with what Google's and OpenAI's keys serve, read once for a caller that needs both. */
export async function modelsServed(seams: Seams, service: Service, team: string): Promise<[Listed, ServedModels]> {
  const [[claude, from], served] = await Promise.all([
    seams.claude.models(service, team).then((r) => r ?? builtinModels()),
    servedModels(service, team, { providers: ["google", "openai", "xai"] }),
  ]);
  const google = antigravityModels().filter((m) => unservedReason(m.id, served) === undefined);
  const openai = openaiModels().filter((m) => served.openai === undefined || isModelServed("openai", m.id, served.openai));
  const grok = catalogOf("xai", served.xai && [...served.xai]).map(({ id, name }) => ({ id, displayName: `${name} (Grok Build)`, fast: false }));
  return [[[...claude, ...google, ...openai, ...grok], from], served];
}

/** A person's key whose person is an owner or admin, with admin on every machine (the hub's people tools' `administrator`). */
export async function administrator(tx: Tx, caller: Caller): Promise<boolean> {
  if (!isHuman(caller) || !caller.person) return false;
  const [row] = await tx<{ role: string }[]>`select role from people where person_id = ${caller.person.personId} and removed_ms is null`;
  return (row?.role === "owner" || row?.role === "admin") && allowsEverywhere(caller, "admin");
}

async function requireAdministrator(tx: Tx, caller: Caller): Promise<void> {
  if (await administrator(tx, caller)) return;
  throw new ToolError("forbidden", "Only the workspace's owners and admins change which models leads and agents run on.", `Ask an owner or admin; they change it on ${aiPage()}.`);
}

/** What a change of the lead's profile says: where leads run now, and when. */
const leadLine = (lead: Profile) => ` Leads run on ${runsOnLabel(lead)}: each running lead switches automatically, keeping its chat.`;

const unknown = (id: number) => new ToolError("not_found", `No profile has id ${id}.`, "List them with profiles_list.");

/** `model` is one the list offers, or the one the profile already runs on; fast mode only where the model has it. */
function checkModel(offered: ProfileModel[], model: string | undefined, kept: string | undefined, fast: boolean): void {
  if (model !== undefined && model !== kept && !offered.some((m) => m.id === model) && (isGrokBeta(model) || !ANY_OTHER.test(model))) {
    throw new ToolError("invalid", `${model} is not among the models this workspace offers.`, `Pick one of: ${offered.map((m) => m.id).join(", ")}.`);
  }
  const effective = model ?? kept;
  if (effective !== undefined && fast && !hasFast(effective)) {
    throw new ToolError("invalid", `${effective} has no fast mode.`, "Turn fast off, or pick a model whose speeds include Fast.");
  }
}

type Ctx = { tx: Tx; caller: Caller; clock: Clock; service: Service };
const now = (clock: Clock) => isoMs(clock.now());

/** The project's lead asked to restart and waiting on its turn (due), else running on another profile than it would
 * start on now. Both are automatic; older apps understand the pending flag. */
export async function restartOf(tx: Tx, service: Service, clock: Clock, r: ProjectRef, served?: ServedModels): Promise<"due" | undefined> {
  const lead = await leadGet(tx, r);
  if (!lead) return undefined;
  if (await switchDue(tx, r)) return "due";
  return (await profileChanged(tx, service, clock, r, lead, served)) ? "due" : undefined;
}

const pickOfProfile = (p: Profile) => ({ model: p.model, ...speedFlags(speedOf(p)), reasoning: p.effort });

/** An app from before Settings › AI marked `p` the lead's or the default: the workspace's Leads or Agents pick becomes its model. */
async function pinFrom(tx: Tx, clock: Clock, p: Profile, lead: boolean | undefined, isDefault: boolean | undefined): Promise<void> {
  if (lead === true) await setPick(tx, clock, undefined, "leads", pickOfProfile(p));
  if (isDefault === true) await setPick(tx, clock, undefined, "agents", pickOfProfile(p));
}

/**
 * Apps from before Settings › AI read the lead's and the default profile off the list: the profiles the workspace's
 * Leads and Agents picks run on now, so what they show is what runs. The first read of a pick may make its profile.
 */
async function marks(tx: Tx, clock: Clock, served?: ServedModels): Promise<(p: Profile) => Profile> {
  const lead = await pickProfile(tx, clock, undefined, "leads", served);
  const agents = await pickProfile(tx, clock, undefined, "agents", served);
  await profiles.markDefault(tx, agents);
  return (p) => ({ ...p, default: p.name === agents, lead: p.name === lead });
}

/** Why `profileUpdate` looks past its caller. */
const MOVES = "a changed profile moves the picks of every bot that runs on it";

type Scope = { r: ProjectRef | undefined; part: AiPickPart };

/**
 * The picks that run on `old` now: the workspace's (Auto or pinned) and the bots' own pins on its model, level and
 * fast mode, when it is the profile those resolve to (the oldest of them).
 */
async function following(tx: Tx, old: Profile): Promise<Scope[]> {
  const same = (on: RunsOn) => on.model === old.model && on.effort === old.effort && speedOf(on) === speedOf(old);
  if ((await profileOf(tx, { model: old.model, effort: old.effort, ...speedFlags(speedOf(old)), fast: old.fast })) !== old.name) return [];
  const out: Scope[] = [];
  for (const part of ["leads", "agents"] as const) if (same(await runsOn(tx, undefined, part))) out.push({ r: undefined, part });
  const rows = await tx<{ machine_id: string; project_id: string }[]>`
    select distinct machine_id, project_id from ai_picks where project_id <> '' and model = ${old.model} order by machine_id, project_id`;
  for (const row of rows) {
    const r = { machineId: row.machine_id, projectId: row.project_id } as ProjectRef;
    const own = await picksOf(tx, r);
    for (const part of ["leads", "agents"] as const) {
      const pick = own[part];
      if (isPinned(pick) && same(pinned(pick, true))) out.push({ r, part });
    }
  }
  return out;
}

/** The oldest profile in `list` matching `on`, as `profileOf` returns. */
function oldestMatching(list: Profile[], on: RunsOn): string | undefined {
  let best: Profile | undefined;
  for (const p of list) {
    if (p.model === on.model && p.effort === on.effort && speedOf(p) === speedOf(on) && (best === undefined || p.id < best.id)) best = p;
  }
  return best?.name;
}

export async function profilesList({ tx, caller, clock, service }: Ctx, listed: Listed, input: ProfilesListInput, served?: ServedModels): Promise<ProfilesListOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r?.machineId);
  const [proj, initialAll, wsPicks, botPicks, { companies, refused, on, ultrafast }, restart] = await together(
    r ? projectGet(tx, r) : Promise.resolve(true),
    profiles.list(tx),
    picksOf(tx),
    r ? picksOf(tx, r) : Promise.resolve(undefined),
    offering(tx, served),
    r ? restartOf(tx, service, clock, r, served) : Promise.resolve(undefined),
  );
  if (r && !proj) throw unknownProject(r);
  let all = initialAll;
  if (all.length === 0) {
    await seed(tx, clock);
    all = await profiles.list(tx);
  }
  const auto = autoModelFor(companies, refused, served, on);
  const resolveOn = (botPick: typeof wsPicks.leads, wsPick: typeof wsPicks.leads): RunsOn => {
    const pick = resolvePick(botPick, wsPick);
    return isPinned(pick) ? pinned(pick, ultrafast) : auto;
  };
  const wsLeadOn = resolveOn(undefined, wsPicks.leads);
  const wsAgentsOn = resolveOn(undefined, wsPicks.agents);
  const own = botPicks?.leads;
  const botLeadOn = r && own ? resolveOn(own, wsPicks.leads) : undefined;
  let leadName = oldestMatching(all, wsLeadOn);
  let agentsName = oldestMatching(all, wsAgentsOn);
  let botLeadName = botLeadOn ? oldestMatching(all, botLeadOn) : undefined;
  let created = false;
  if (leadName === undefined) {
    leadName = await profileFor(tx, clock, wsLeadOn);
    created = true;
  }
  if (agentsName === undefined) {
    agentsName = await profileFor(tx, clock, wsAgentsOn);
    created = true;
  }
  if (botLeadOn && botLeadName === undefined) {
    botLeadName = await profileFor(tx, clock, botLeadOn);
    created = true;
  }
  if (await profiles.markDefault(tx, agentsName)) created = true;
  if (created) all = await profiles.list(tx);
  const [offered, modelsFrom] = listed;
  return {
    profiles: all.slice(0, PROFILES_MAX).map((p) => ({ ...p, default: p.name === agentsName, lead: p.name === leadName })),
    // Kept one release for apps from before Settings › AI: no text, and every profile allowed.
    guide: "",
    ...(r ? { allowed: all.map((p) => p.name) } : {}),
    ...(r && own && botLeadName !== undefined ? { leadProfile: botLeadName } : {}),
    ...(restart === "due" ? { leadRestarting: true } : {}),
    // Each with the levels it really takes (fleetd's own table, as the hub lists them), so the Reasoning picker offers
    // no level its runner ignores; a launch passes the nearest one below (`fleetd/box/antigravity`'s spec).
    models: offered.slice(0, 200).map((m) => ({ ...m, efforts: effortsOf(m.id) })),
    modelsFrom,
    efforts: EFFORTS,
  };
}

export async function profileCreate({ tx, caller, clock }: Ctx, listed: Listed, input: ProfileCreateInput): Promise<ProfileCreateOutput> {
  await requireAdministrator(tx, caller);
  await seed(tx, clock);
  if ((await profiles.list(tx)).length >= PROFILES_MAX) {
    throw new ToolError("invalid", `The workspace already keeps ${PROFILES_MAX} profiles.`, "Delete one it no longer needs first.");
  }
  const fast = input.fast ?? false;
  checkModel(listed[0], input.model, undefined, fast);
  const profile = await profiles.create(tx, { name: input.name, model: input.model, effort: input.effort, fast, default: input.default ?? false }, now(clock));
  await pinFrom(tx, clock, profile, input.lead, input.default);
  // A change of what leads run on reaches the running leads once this commits (the leads area's mark).
  await leadProfileChanged(tx);
  const lead = input.lead === true ? leadLine(profile) : "";
  return { profile: (await marks(tx, clock))(profile), next: `New agents on ${profile.name} run ${runsOnLabel(profile)}.${lead}` };
}

export async function profileUpdate({ tx, caller, clock }: Ctx, listed: Listed, input: ProfileUpdateInput): Promise<ProfileUpdateOutput> {
  await requireAdministrator(tx, caller);
  await seed(tx, clock);
  const old = await profiles.get(tx, input.id);
  if (!old) throw unknown(input.id);
  if (input.default === false && (await marks(tx, clock))(old).default) throw new ToolError("invalid", `${old.name} is the default.`, "Make another profile the default instead.");
  const model = input.model ?? old.model;
  // A model without the profile's speed drops it unless the update asks for Fast; an Ultrafast falls to Fast where the
  // new model has only that. An app that sends no `fast` keeps the profile's speed.
  const speed = input.fast === true ? "fast" : input.fast === false ? undefined : offeredSpeed(model, speedOf(old));
  const fast = speed === "fast";
  if (model !== old.model) checkModel(listed[0], model, old.model, fast);
  else checkModel([], undefined, model, fast);
  const moving = await forEveryBot(tx, MOVES, () => following(tx, old));
  const profile = await profiles.update(
    tx,
    input.id,
    {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      fast,
      ultrafast: speed === "ultrafast",
      default: input.default === true,
    },
    now(clock),
  );
  const runs = profile.model !== old.model || profile.effort !== old.effort || speedOf(profile) !== speedOf(old);
  // An older app edits the profile a pick runs on to change what runs: the pick moves with it.
  if (runs) {
    await forEveryBot(tx, MOVES, async () => {
      for (const { r, part } of moving) await setPick(tx, clock, r, part, pickOfProfile(profile));
    });
  }
  await pinFrom(tx, clock, profile, input.lead, input.default);
  await leadProfileChanged(tx);
  const lead = input.lead === true ? leadLine(profile) : "";
  const renamed = profile.name !== old.name ? ` Ended tasks keep ${old.name} in their history; the ones not yet ended are on ${profile.name} now.` : "";
  return {
    profile: (await marks(tx, clock))(profile),
    next: `New agents on ${profile.name} run ${profile.model} at ${profile.effort}${speedOf(profile) === undefined ? "" : `, ${speedOf(profile)}`} from their next start; running agents keep theirs${runs && input.lead === undefined ? ", and leads on it switch automatically" : ""}.${renamed}${lead}`,
  };
}

export async function profileDelete({ tx, caller, clock }: Ctx, input: { id: number }): Promise<ProfileDeleteOutput> {
  await requireAdministrator(tx, caller);
  await seed(tx, clock);
  const marked = await marks(tx, clock);
  const profile = await profiles.get(tx, input.id);
  if (!profile) throw unknown(input.id);
  if (profile.default || marked(profile).default) {
    throw new ToolError("invalid", `${profile.name} is the default: every review and helper call runs on it.`, "Make another profile the default first.");
  }
  const running = await profiles.inUse(tx, profile.name);
  if (running.length > 0) throw new ToolError("invalid", `${profile.name} is in use by ${running.join(", ")}.`, "Delete it once those tasks have ended, or stop them first.");
  // A limited bot's too: gone, its queued agents would start on the default. Whose they are isn't said.
  const elsewhere = await forEveryBot(tx, "no bot's agent loses the profile it runs on", () => profiles.inUse(tx, profile.name));
  if (elsewhere.length > 0) throw new ToolError("invalid", `${profile.name} is in use by agents that haven't ended yet.`, "Delete it once they have ended.");
  await profiles.delete(tx, input.id);
  await leadProfileChanged(tx);
  return { ok: true, next: `${profile.name} is gone; a pick on its model makes another when one is needed.` };
}

/** Which profile for what went (model rules live in memory): an app from before Settings › AI still
 * sends it, and nothing is kept. */
export async function profilesGuideSet({ tx, caller }: Ctx): Promise<ProfilesGuideSetOutput> {
  await requireAdministrator(tx, caller);
  return {
    guide: "",
    next: `Which profile for what is gone: tell a lead which model fits what (it saves the rule in Memory), or pick models on ${aiPage()}.`,
  };
}

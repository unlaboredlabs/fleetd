// The profiles agents and leads run on, now kept only for fleetd's own use: each a model, a reasoning level and fast
// mode, one per Leads or Agents pick (projects/picks.ts makes the one a pick needs). No screen shows them; launches,
// refusals and time spans key by their names. `profiles_list`, `profile_create`, `profile_update`, `profile_delete` and
// `profiles_guide_set` stay one release for apps from before Settings › AI: marking one the lead's or the default
// pins the workspace's Leads or Agents to its model, and Which profile for what is gone (its text moved to
// memory).
import { isConnectionModel } from "../../shared/connections.ts";
import type { Database } from "bun:sqlite";
import type { AiPickPart, Effort, Profile, ProfileModel, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { ApiModel } from "../../shared/sessions.ts";
import { CAP_CLAUDE_MODELS } from "../../shared/node_link.ts";
import { isHuman, requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { allowsEverywhere, unknownProject } from "../api/refusals.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import { link } from "../link/server.ts";
import { leads } from "../leads/index.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import type { Chosen } from "./chosen.ts";
import { AI_PAGE, leadProfileOf, pickProfile, picks, profileOf, runsOn } from "./picks.ts";
import { EFFORTS, effortsOf } from "../../shared/efforts.ts";
import { columnSpeed, isModelServed, pinned, type RunsOn, shortName, type Speed, speedColumn, speedFlags, speedOf, speedsOf } from "../../shared/ai_models.ts";
import { refreshServed } from "./served.ts";

export type { Chosen } from "./chosen.ts";

export const PROFILES_MAX = 50;

/** fleetd's own list of current Claude models, for a hub without an API key or whose endpoint lists none. */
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

/** Google Antigravity's models: a profile on one runs its agents on `agy acp` (node/runner/antigravity.ts). Any other
 * model Antigravity offers its account runs too, named `antigravity/<model>`. */
export const ANTIGRAVITY_MODELS: [string, string][] = [
  ["gemini-4-neon", "Gemini 4 Neon (Antigravity)"],
  ["gemini-4-argon", "Gemini 4 Argon (Antigravity)"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen (Antigravity)"],
  ["gemini-4-carbon", "Gemini 4 Carbon (Antigravity)"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash (Antigravity)"],
];
const antigravityModels = (): ProfileModel[] => ANTIGRAVITY_MODELS.map(([id, name]) => ({ id, displayName: name, fast: false }) as ProfileModel);

/** OpenAI's models: a profile on one runs its agents on `codex app-server` (node/runner/codex_spec.ts), on its person's ChatGPT
 * subscription or the workspace's OpenAI key. Any other model Codex offers runs too, named `openai/<model>`. */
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

/** How a chat line names what a lead runs on: its model's short name and level ("Opus 5.5, high reasoning"), never a profile's name. */
export const runsOnLabel = (c: { model?: string | undefined; effort?: string | undefined; fast?: boolean | undefined; ultrafast?: boolean | undefined }): string =>
  c.model === undefined ? "its default model" : `${shortName(c.model, speedOf(c))}${c.effort === undefined ? "" : `, ${c.effort} reasoning`}`;

/** The models Claude Code offers fast mode on (shared/ai_models.ts lists each model's speeds). */
export const FAST_MODELS = ["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"];
/** Whether `model` has a Fast speed: Claude Code's fast mode, OpenAI's Fast. */
export const hasFast = (model: string) => speedsOf(model).includes("fast");

/** `speed` on `model` if the model offers it; an Ultrafast on a model without it Fast if it has that; else Standard. */
const offeredSpeed = (model: string, speed: Speed | undefined): Speed | undefined => {
  if (speed === undefined || speedsOf(model).includes(speed)) return speed;
  return speed === "ultrafast" && hasFast(model) ? "fast" : undefined;
};

/** A profile's model unless claude refused it. */
export const usableModel = (p: Profile) => (p.refused === undefined || isConnectionModel(p.model) ? p.model : undefined);

/** A new profile, or what an update changes. */
export type ProfileEdit = {
  name?: string;
  model?: string;
  effort?: Effort;
  fast?: boolean;
  /** Ultrafast (`fast` 2 in the row); `fast` then false. */
  ultrafast?: boolean;
  default: boolean;
  /** true makes it the lead's (on the default: leads follow the default). */
  lead?: boolean;
};

/** A change the profiles refuse, in a person's words. */
const refused = (why: string) => new ToolError("invalid", `${why}.`, "Pick another and try again.");

const COLUMNS = "id, name, model, effort, fast, is_default, refused, set_at, is_lead";

type Row = {
  id: number;
  name: string;
  model: string;
  effort: string;
  fast: number;
  is_default: number;
  refused: string | null;
  set_at: string;
  is_lead: number;
};

function rowOf(r: Row): Profile {
  const effort = (EFFORTS as string[]).includes(r.effort) ? (r.effort as Effort) : "high";
  const p: Profile = {
    id: r.id,
    name: r.name,
    model: r.model,
    effort,
    fast: columnSpeed(r.fast) === "fast",
    ...(columnSpeed(r.fast) === "ultrafast" ? { ultrafast: true } : {}),
    default: Boolean(r.is_default),
    lead: Boolean(r.is_lead),
    // Always "": an app from before Which profile for what reads it, and a missing one broke it.
    note: "",
    updatedAt: r.set_at,
  } as Profile;
  if (r.refused !== null) p.refused = r.refused;
  return p;
}

/** The `profiles` rows (`HubDb::profiles()`). */
export class ProfileStore {
  constructor(private readonly db: Database) {}

  private one(where: string, ...args: (string | number)[]): Profile | undefined {
    const row = this.db.query<Row, (string | number)[]>(`SELECT ${COLUMNS} FROM profiles WHERE ${where}`).get(...args);
    return row ? rowOf(row) : undefined;
  }

  /** Every profile, the default first, then by name. */
  list(): Profile[] {
    return this.db.query<Row, []>(`SELECT ${COLUMNS} FROM profiles ORDER BY is_default DESC, name`).all().map(rowOf);
  }

  get(id: number): Profile | undefined {
    return this.one("id = ?", id);
  }

  byName(name: string): Profile | undefined {
    return this.one("name = ?", name);
  }

  /** The hub's default; a hub keeps one from its migration on. */
  defaultProfile(): Profile {
    const found = this.one("is_default = 1");
    if (!found) throw refused("the workspace has no default profile");
    return found;
  }

  /** The profile leads start on: the one marked, else the default. */
  leadProfile(): Profile {
    return this.one("is_lead = 1") ?? this.defaultProfile();
  }

  /** Adds a profile; `edit` has every field but `fast`. A name taken is refused. */
  create(edit: ProfileEdit, at: string): Profile {
    const { name, model, effort } = edit;
    if (name === undefined || model === undefined || effort === undefined) throw refused("a profile needs a name, a model and an effort");
    if (this.byName(name)) throw refused(`a profile is already named ${name}`);
    const id = this.db.transaction(() => {
      if (edit.default) this.db.run("UPDATE profiles SET is_default = 0 WHERE is_default = 1");
      if (edit.lead === true) this.db.run("UPDATE profiles SET is_lead = 0 WHERE is_lead = 1");
      return Number(
        this.db
          .query(
            `INSERT INTO profiles (name, model, effort, fast, is_default, set_at, is_lead)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(name, model, effort, speedColumn(speedOf(edit)), edit.default ? 1 : 0, at, edit.lead === true && !edit.default ? 1 : 0)
          .lastInsertRowid,
      );
    })();
    const created = this.get(id);
    if (!created) throw refused("the new profile was not read back");
    return created;
  }

  /**
   * Changes the fields `edit` sets. A new model clears a refusal; `default` makes it the default. A name another
   * profile has is refused; a rename moves the tasks not yet ended to the new name, ended ones keep the old.
   */
  update(id: number, edit: ProfileEdit, at: string): Profile {
    const old = this.get(id);
    if (!old) throw refused(`no profile has id ${id}`);
    if (edit.name !== undefined && (this.byName(edit.name)?.id ?? id) !== id) throw refused(`a profile is already named ${edit.name}`);
    const model = edit.model ?? old.model;
    const keptRefusal = model === old.model ? (old.refused ?? null) : null;
    this.db.transaction(() => {
      if (edit.default) this.db.query("UPDATE profiles SET is_default = 0 WHERE is_default = 1 AND id != ?").run(id);
      // Picking it for the lead moves the mark here, or off every profile when this is the default.
      if (edit.lead === true) this.db.query("UPDATE profiles SET is_lead = 0 WHERE is_lead = 1 AND id != ?").run(id);
      const isDefault = edit.default || old.default;
      const lead = (edit.lead ?? old.lead) && !isDefault;
      this.db
        .query(
          `UPDATE profiles SET name = ?, model = ?, effort = ?, fast = ?, is_default = ?, refused = ?,
                   set_at = ?, is_lead = ? WHERE id = ?`,
        )
        .run(
          edit.name ?? old.name,
          model,
          edit.effort ?? old.effort,
          speedColumn(edit.fast === undefined && edit.ultrafast === undefined ? speedOf(old) : speedOf(edit)),
          isDefault ? 1 : 0,
          keptRefusal,
          at,
          lead ? 1 : 0,
          id,
        );
      // A rename carries the tasks not yet ended with it: they start again on it, and delete sees them.
      if (edit.name !== undefined && edit.name !== old.name) {
        this.db
          .query(
            `UPDATE tasks SET data = json_set(data, '$.profile', ?) WHERE state IN ('queued', 'running', 'idle')
                       AND json_extract(data, '$.profile') = ?`,
          )
          .run(edit.name, old.name);
      }
    })();
    const updated = this.get(id);
    if (!updated) throw refused(`no profile has id ${id}`);
    return updated;
  }

  /**
   * Moves the default mark to `name` when it is a profile and isn't marked already, so the stored default (the list's
   * first row, the fallback for a name that's gone) is the one the workspace's Agents pick runs on.
   */
  markDefault(name: string): void {
    const to = this.byName(name);
    if (to === undefined || to.default) return;
    this.db.transaction(() => {
      this.db.run("UPDATE profiles SET is_default = 0 WHERE is_default = 1");
      this.db.query("UPDATE profiles SET is_default = 1 WHERE id = ?").run(to.id);
    })();
  }

  /** Removes a profile. The caller refuses the default and one in use. */
  delete(id: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE project_settings SET lead_profile = NULL WHERE lead_profile = ?").run(id);
      this.db.query("DELETE FROM profiles WHERE id = ? AND is_default = 0").run(id);
    })();
  }

  /** The tasks not yet ended that run on `name`, as ids. */
  inUse(name: string): string[] {
    return this.db
      .query<{ id: string }, [string]>(
        `SELECT 'T' || n AS id FROM tasks WHERE state IN ('queued', 'running', 'idle')
                   AND json_extract(data, '$.profile') = ? ORDER BY n`,
      )
      .all(name)
      .map((r) => r.id);
  }

  /** claude refused `model` for a session launched at `launchedAt`: every profile on it set before then is marked refused. */
  refuse(model: string, launchedAt: string, why: string): boolean {
    return (
      this.db.query("UPDATE profiles SET refused = ? WHERE model = ? AND refused IS NULL AND set_at <= ?").run(why, model, launchedAt).changes > 0
    );
  }

  /** What a new agent of `name` is launched with; a name no profile has any more runs on the default. */
  chosen(name: string): Chosen {
    const profile = this.byName(name) ?? this.defaultProfile();
    const model = usableModel(profile);
    const speed = offeredSpeed(profile.model, speedOf(profile));
    return {
      profile: profile.name,
      ...(model !== undefined ? { model } : {}),
      effort: profile.effort,
      fast: speed === "fast",
      ...(speed === "ultrafast" ? { ultrafast: true } : {}),
    };
  }
}

export const profiles = (hub: Hub) => new ProfileStore(hub.db.conn);

/** The hub's API key as kept (which machines hold it), and the one of them online that can list its models. */
function apiMachine(hub: Hub): { key: string; endpoint?: string; machine?: string } | undefined {
  const row = hub.db.conn.query<{ data: string }, []>("SELECT data FROM claude_accounts WHERE account = 'hub'").get();
  if (!row) return undefined;
  const api = JSON.parse(row.data) as { endpoint?: string; sealedOn?: { machineId: string }[] };
  const machine = api.sealedOn?.map((s) => s.machineId).find((m) => executors(hub).isConnected(m) && link(hub).can(m, CAP_CLAUDE_MODELS));
  return { key: row.data, ...(api.endpoint !== undefined ? { endpoint: api.endpoint } : {}), ...(machine !== undefined ? { machine } : {}) };
}

/** The host of an endpoint, as logs and errors name it: never its path or anything after. */
export function endpointHost(endpoint: string | undefined): string {
  if (endpoint === undefined) return "api.anthropic.com";
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

/** How long a list the Models API gave is reused. */
export const MODELS_FRESH_MS = 10 * 60_000;
/** How long fleetd's own list stands in after the API couldn't list, before it is asked again. */
export const MODELS_RETRY_MS = 60_000;
/** How long a read waits on the API before it answers with the last list (else fleetd's own) and lets the ask finish. */
export const MODELS_WAIT_MS = 1_000;

type Listed = [ProfileModel[], "api" | "builtin"];
/** The last list asked for the key kept as `key`, the ask still running, and the last failure logged. */
type ModelCache = { key: string; at?: number; listed?: Listed; asking?: Promise<Listed>; logged?: string };
const modelCaches = new WeakMap<Hub, ModelCache>();

const builtinModels = (): Listed => [BUILTIN_MODELS.map(([id, name]) => ({ id, displayName: name, fast: hasFast(id) }) as ProfileModel), "builtin"];

/** The models a profile may pick: Claude's (`claudeModels`), then Antigravity's, then OpenAI's (filtered by what their endpoints serve). */
export async function models(hub: Hub): Promise<Listed> {
  const [[claude, from], served] = await Promise.all([claudeModels(hub), refreshServed(hub, { providers: ["google", "openai", "xai"] })]);
  const google = antigravityModels().filter((m) => served.google === undefined || isModelServed("google", m.id, served.google));
  const openai = openaiModels().filter((m) => served.openai === undefined || isModelServed("openai", m.id, served.openai));
  const grok = ["grok-4.7", "grok-4.6"].filter((id) => !served.xai || isModelServed("xai", id, served.xai))
    .map((id) => ({ id, displayName: `Grok ${id.slice(5)} (Grok Build)`, fast: false }));
  return [[...claude, ...google, ...openai, ...grok], from];
}

/**
 * Claude's models: what the Models API lists on the hub's API key, else fleetd's own list. The API is
 * asked through a machine holding the key at most once per MODELS_FRESH_MS (MODELS_RETRY_MS after it couldn't list),
 * again at once when the key changes, and never waited on past MODELS_WAIT_MS: an endpoint that didn't answer kept
 * every profiles_list waiting 10 s.
 */
async function claudeModels(hub: Hub): Promise<Listed> {
  const api = apiMachine(hub);
  if (api?.machine === undefined) return builtinModels();
  const machine = api.machine;
  let c = modelCaches.get(hub);
  if (c?.key !== api.key) modelCaches.set(hub, (c = { key: api.key }));
  const cache = c;
  const age = hub.clock.now() - (cache.at ?? Number.NaN);
  if (cache.listed && age >= 0 && age < (cache.listed[1] === "api" ? MODELS_FRESH_MS : MODELS_RETRY_MS)) return cache.listed;
  cache.asking ??= askModels(hub, machine, endpointHost(api.endpoint), cache).then((listed) => {
    cache.at = hub.clock.now();
    cache.listed = listed;
    cache.asking = undefined;
    return listed;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), MODELS_WAIT_MS)));
  const answered = await Promise.race([cache.asking, late]);
  clearTimeout(timer);
  return answered ?? cache.listed ?? builtinModels();
}

async function askModels(hub: Hub, machine: string, host: string, cache: ModelCache): Promise<Listed> {
  let fromApi: ApiModel[] = [];
  let failed: string | undefined;
  try {
    const out = await executors(hub).call(machine, "read", { op: "claude_models" }, READ_TIMEOUT_MS);
    if (out.kind !== "claude_models") failed = `${machine} answered ${out.kind}`;
    else if (out.error !== undefined) failed = out.error;
    else fromApi = out.models;
  } catch (error) {
    failed = (error as Error).message;
  }
  // Once per failure, not at every retry: profiles fall back to fleetd's own list, and this says why.
  if (failed !== undefined && failed !== cache.logged) {
    console.warn(`models: the workspace's API key listed no models through ${host} on ${machine}, using fleetd's own list: ${failed}`);
  }
  cache.logged = failed;
  const listed = fromApi
    .filter((m) => m.id !== "")
    .map((m): ProfileModel => ({ id: m.id, ...(m.displayName !== undefined ? { displayName: m.displayName } : {}), fast: hasFast(m.id) }) as ProfileModel);
  if (listed.length > 0) return [listed, "api"];
  return builtinModels();
}

const now = (hub: Hub) => isoMs(hub.clock.now());

/** A person's key whose person is an owner or admin, with admin on every machine (hub/people/tools.rs `administrator`). */
export function administrator(hub: Hub, caller: Caller): boolean {
  if (!isHuman(caller) || !caller.person) return false;
  const row = hub.db.conn
    .query<{ role: string }, [string]>("SELECT role FROM people WHERE person_id = ? AND removed_ms IS NULL")
    .get(caller.person.personId);
  return (row?.role === "owner" || row?.role === "admin") && allowsEverywhere(caller, "admin");
}

function requireAdministrator(hub: Hub, caller: Caller): void {
  if (administrator(hub, caller)) return;
  throw new ToolError(
    "forbidden",
    "Only the workspace's owners and admins change which models leads and agents run on.",
    `Ask an owner or admin; they change it on ${AI_PAGE}.`,
  );
}

/** What a change of the lead's profile says: where leads start now, and when. */
const leadLine = (lead: Profile) => ` Leads run on ${runsOnLabel(lead)}: each affected lead switches automatically, keeping its chat.`;

/** An app from before Settings › AI marked `p` the lead's or the default: the workspace's Leads or Agents pick becomes its model. */
function pinFrom(hub: Hub, p: Profile, lead: boolean | undefined, isDefault: boolean | undefined): void {
  const pick = { model: p.model, ...speedFlags(speedOf(p)), reasoning: p.effort };
  if (lead === true) picks(hub).set(undefined, "leads", pick);
  if (isDefault === true) picks(hub).set(undefined, "agents", pick);
}

/**
 * Apps from before Settings › AI read the lead's and the default profile off the list: the profiles the workspace's
 * Leads and Agents picks run on now, so what they show is what runs. The first read of a pick may make its profile.
 */
function marks(hub: Hub): (p: Profile) => Profile {
  const lead = pickProfile(hub, undefined, "leads");
  const agents = pickProfile(hub, undefined, "agents");
  profiles(hub).markDefault(agents);
  return (p) => ({ ...p, default: p.name === agents, lead: p.name === lead });
}

type Scope = { r: ProjectRef | undefined; part: AiPickPart };

/**
 * The picks that run on `old` now: the workspace's (Auto or pinned) and the bots' own pins on its model, level and
 * fast mode, when it is the profile those resolve to (the oldest of them).
 */
function following(hub: Hub, old: Profile): Scope[] {
  const same = (on: RunsOn) => on.model === old.model && on.effort === old.effort && speedOf(on) === speedOf(old);
  if (profileOf(hub.db.conn, { model: old.model, effort: old.effort, ...speedFlags(speedOf(old)), fast: old.fast }) !== old.name) return [];
  const out: Scope[] = [];
  for (const part of ["leads", "agents"] as const) if (same(runsOn(hub, undefined, part))) out.push({ r: undefined, part });
  const rows = hub.db.conn
    .query<{ machine_id: string; project_id: string; part: AiPickPart }, [string]>(
      "SELECT machine_id, project_id, part FROM ai_picks WHERE project_id != '' AND model = ?",
    )
    .all(old.model);
  for (const row of rows) {
    const r = { machineId: row.machine_id, projectId: row.project_id } as ProjectRef;
    const pick = picks(hub).get(r, row.part);
    if (pick !== undefined && "model" in pick && same(pinned(pick, true))) out.push({ r, part: row.part });
  }
  return out;
}

const unknown = (id: number) => new ToolError("not_found", `No profile has id ${id}.`, "List them with profiles_list.");

/** `model` is one the list offers, or the one the profile already runs on; fast mode only where the model has it. */
async function checkModel(hub: Hub, model: string | undefined, kept: string | undefined, fast: boolean): Promise<void> {
  if (model !== undefined && model !== kept) {
    const [offered] = await models(hub);
    if (!offered.some((m) => m.id === model) && !/^(antigravity|openai|xai)\/\S+$/.test(model)) {
      throw new ToolError("invalid", `${model} is not among the models this workspace offers.`, `Pick one of: ${offered.map((m) => m.id).join(", ")}.`);
    }
  }
  const effective = model ?? kept;
  if (effective !== undefined && fast && !hasFast(effective)) {
    throw new ToolError("invalid", `${effective} has no fast mode.`, "Turn fast off, or pick a model whose speeds include Fast.");
  }
}

export function register(tools: Registry): void {
  tools.add("profiles_list", async (hub, caller, input) => {
    const r = input.projectRef;
    requireRole(caller, "read", r?.machineId);
    if (r && !store(hub).projectGet(r)) throw unknownProject(r);
    const s = profiles(hub);
    const [offered, modelsFrom] = await models(hub);
    const marked = marks(hub);
    // leadRestart: its lead runs on another profile than its pick (the apps offer Restart lead either way).
    const restart = r && (leads(hub).records.leadSwitchDue(r) ? "due" : leads(hub).profileChanged(r) ? "now" : undefined);
    return {
      profiles: s.list().slice(0, PROFILES_MAX).map(marked),
      // Kept one release for apps from before Settings › AI: no text, and every profile allowed.
      guide: "",
      ...(r ? { allowed: s.list().map((p) => p.name) } : {}),
      ...(r && picks(hub).get(r, "leads") ? { leadProfile: leadProfileOf(hub, r).name } : {}),
      ...(restart === "now" ? { leadRestart: true } : {}),
      ...(restart === "due" ? { leadRestarting: true } : {}),
      // Each with the levels it really takes, so the Reasoning picker offers no level its runner ignores.
      models: offered.slice(0, 200).map((m) => ({ ...m, efforts: effortsOf(m.id) })),
      modelsFrom,
      efforts: EFFORTS,
    };
  });

  tools.add("profile_create", async (hub, caller, input) => {
    requireAdministrator(hub, caller);
    const s = profiles(hub);
    if (s.list().length >= PROFILES_MAX) {
      throw new ToolError("invalid", `The workspace already keeps ${PROFILES_MAX} profiles.`, "Delete one it no longer needs first.");
    }
    const fast = input.fast ?? false;
    await checkModel(hub, input.model, undefined, fast);
    return hub.db.transaction(() => {
      const profile = s.create(
        {
          name: input.name,
          model: input.model,
          effort: input.effort,
          fast,
          default: input.default ?? false,
        },
        now(hub),
      );
      pinFrom(hub, profile, input.lead, input.default);
      const lead = input.lead === true ? leadLine(profile) : "";
      if (input.lead === true) leads(hub).selectionChanged();
      return {
        profile: marks(hub)(profile),
        next: `New agents on ${profile.name} run ${runsOnLabel(profile)}.${lead}`,
      };
    });
  });

  tools.add("profile_update", async (hub, caller, input) => {
    requireAdministrator(hub, caller);
    const s = profiles(hub);
    const old = s.get(input.id);
    if (!old) throw unknown(input.id);
    if (input.default === false && marks(hub)(old).default) {
      throw new ToolError("invalid", `${old.name} is the default.`, "Make another profile the default instead.");
    }
    const model = input.model ?? old.model;
    // A model without the profile's speed drops it unless the update asks for Fast; an Ultrafast falls to Fast where
    // the new model has only that. An app that sends no `fast` keeps the profile's speed.
    const speed = input.fast === true ? "fast" : input.fast === false ? undefined : offeredSpeed(model, speedOf(old));
    const fast = speed === "fast";
    await checkModel(hub, model, old.model, fast);
    return hub.db.transaction(() => {
      const moving = following(hub, old);
      const profile = s.update(
        input.id,
        {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          fast,
          ultrafast: speed === "ultrafast",
          default: input.default === true,
        },
        now(hub),
      );
      const runs = profile.model !== old.model || profile.effort !== old.effort || speedOf(profile) !== speedOf(old);
      // An older app edits the profile a pick runs on to change what runs: the pick moves with it.
      if (runs) for (const { r, part } of moving) picks(hub).set(r, part, { model: profile.model, ...speedFlags(speedOf(profile)), reasoning: profile.effort });
      pinFrom(hub, profile, input.lead, input.default);
      const lead = input.lead === true ? leadLine(profile) : "";
      // An edit of the profile leads run on (its model, effort or fast mode) reaches them as a new pick does.
      const affected = runs ? moving.filter((m) => m.part === "leads") : [];
      if (input.lead === true || affected.some((m) => !m.r)) leads(hub).selectionChanged();
      for (const { r } of affected) if (r) leads(hub).selectionChanged(r);
      const renamed =
        profile.name !== old.name ? ` Ended tasks keep ${old.name} in their history; the ones not yet ended are on ${profile.name} now.` : "";
      return {
        profile: marks(hub)(profile),
        next: `New agents on ${profile.name} run ${profile.model} at ${profile.effort}${speedOf(profile) === undefined ? "" : `, ${speedOf(profile)}`} from their next start; running agents keep theirs${runs && input.lead === undefined ? ", and leads on it switch automatically" : ""}.${renamed}${lead}`,
      };
    });
  });

  // Which profile for what went (its text moved to memory): an app from before Settings › AI
  // still sends it, and nothing is kept.
  tools.add("profiles_guide_set", (hub, caller) => {
    requireAdministrator(hub, caller);
    return {
      guide: "",
      next: `Which profile for what is gone: tell the lead which model fits what, or pick models on ${AI_PAGE}.`,
    };
  });

  tools.add("profile_delete", (hub, caller, input) => {
    requireAdministrator(hub, caller);
    const s = profiles(hub);
    const marked = marks(hub);
    const profile = s.get(input.id);
    if (!profile) throw unknown(input.id);
    if (profile.default || marked(profile).default) {
      throw new ToolError(
        "invalid",
        `${profile.name} is the default: every review and helper call runs on it.`,
        "Make another profile the default first.",
      );
    }
    const running = s.inUse(profile.name);
    if (running.length > 0) {
      throw new ToolError("invalid", `${profile.name} is in use by ${running.join(", ")}.`, "Delete it once those tasks have ended, or stop them first.");
    }
    s.delete(input.id);
    return { ok: true, next: `${profile.name} is gone; a pick on its model makes another when one is needed.` };
  });
}

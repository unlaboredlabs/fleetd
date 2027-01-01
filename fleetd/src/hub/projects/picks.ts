// Settings › AI's two picks (W1371): Leads and Agents, the workspace's and each bot's own (`ai_picks`, one row per
// scope and part; the workspace is ('', '')), and the tools the apps read and set them with: `ai_picks_get`,
// `ai_picks_set`. A pick is Auto or a model at a reasoning level; a bot's own wins over the workspace's, and Auto runs
// the strongest model of a connected company (shared/ai_models.ts). Each pick runs on a profile row of its model,
// level and speed, made the first time one is needed, so launches, refusals and time spans go on keying by a
// profile name that no screen shows.
import { AI_SETTINGS } from "../../shared/settings_path.ts";
import type { Database } from "bun:sqlite";
import type { AiCompany, AiModel, AiPick, AiPickLost, AiPickPart, AiPicksGetOutput, Effort, Profile, ProjectRef } from "../../shared/contracts.ts";
import {
  aiModel,
  autoModel,
  columnSpeed,
  companyOf,
  isGrokBeta,
  known,
  listModels,
  modelKey,
  modelsText,
  pinText,
  pickWords,
  pinned,
  refOf,
  resolvePick,
  type RunsOn,
  type ServedModels,
  shortName,
  type Speed,
  SPEED_WORD,
  speedColumn,
  speedFlags,
  speedOf,
  speedsOf,
  tierOf,
  unservedReason,
} from "../../shared/ai_models.ts";
import { connectionModel, isConnectionModel } from "../../shared/connections.ts";
import { EFFORTS } from "../../shared/efforts.ts";
import { ToolError } from "../../shared/errors.ts";
import { requireBotAdmin } from "../api/bot_admin.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { unknownProject } from "../api/refusals.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { effortFor, pickable } from "../connections/rules.ts";
import { ConnectionStore } from "../connections/store.ts";
import { executors } from "../executor/index.ts";
import { threadOf } from "../leads/stored.ts";
import { companies } from "../link/join_uses.ts";
import { leads } from "../leads/index.ts";
import { ModelAccountStore } from "../model_accounts/index.ts";
import { PROVIDERS } from "../model_accounts/providers.ts";
import { cheapHelpersOn } from "../project_lead/store.ts";
import { ROUTINE_LINE } from "../tasks/cheap_rules.ts";
import { store } from "../store/hub_store.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { addedOn, allModels, modelsOn, type ModelsOn, notListed } from "./models.ts";
import { administrator, profiles } from "./profiles.ts";
import { cachedServed, refreshServed } from "./served.ts";

/** Where a person changes the picks. */
export const AI_PAGE = AI_SETTINGS;

const WORKSPACE = { machineId: "", projectId: "" };

type Row = { model: string | null; fast: number; effort: string };

const rowPick = (r: Row): AiPick => {
  if (r.model === null) return { auto: true };
  const effort = (EFFORTS as string[]).includes(r.effort) ? (r.effort as Effort) : "high";
  return { model: r.model, ...speedFlags(columnSpeed(r.fast)), reasoning: effort };
};

/** The `ai_picks` rows. */
export class PickStore {
  /** `changed`: told of each pick set or dropped, so every device reads them again. */
  constructor(
    private readonly db: Database,
    private readonly changed?: (r: ProjectRef | undefined, part: AiPickPart) => void,
  ) {}

  /** The scope's own pick of `part`; undefined: none (the workspace's Auto, a bot following the workspace's). */
  get(r: ProjectRef | undefined, part: AiPickPart): AiPick | undefined {
    const pick = this.row(r, part);
    // One on an added endpoint's model that isn't there (removed; put back since by a setup's undo) is Auto.
    return pick !== undefined && "model" in pick && !new ConnectionStore(this.db).has(pick.model) ? { auto: true } : pick;
  }

  private row(r: ProjectRef | undefined, part: AiPickPart): AiPick | undefined {
    const s = r ?? WORKSPACE;
    const row = this.db
      .query<Row, [string, string, string]>("SELECT model, fast, effort FROM ai_picks WHERE machine_id = ? AND project_id = ? AND part = ?")
      .get(s.machineId, s.projectId, part);
    return row ? rowPick(row) : undefined;
  }

  /** Sets the scope's own pick; undefined drops it. The workspace's Auto is no row. */
  set(r: ProjectRef | undefined, part: AiPickPart, pick: AiPick | undefined): void {
    const s = r ?? WORKSPACE;
    if (pick === undefined || (r === undefined && !("model" in pick))) {
      this.db.query("DELETE FROM ai_picks WHERE machine_id = ? AND project_id = ? AND part = ?").run(s.machineId, s.projectId, part);
      this.changed?.(r, part);
      return;
    }
    const [model, fast, effort] = "model" in pick ? [pick.model, speedColumn(speedOf(pick)), pick.reasoning] : [null, 0, "high"];
    this.db
      .query(
        `INSERT INTO ai_picks (machine_id, project_id, part, model, fast, effort) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (machine_id, project_id, part) DO UPDATE SET model = excluded.model, fast = excluded.fast, effort = excluded.effort, lost = NULL`,
      )
      .run(s.machineId, s.projectId, part, model, fast, effort);
    this.changed?.(r, part);
  }

  /** Every pick on `model`, an added endpoint's that is being removed, goes to Auto: never another's model. `was` is
   * kept until the next pick, for the line that says so. Answers whose they were. */
  lose(model: string, was: string): { r: ProjectRef | undefined; part: AiPickPart }[] {
    const rows = this.db.query<{ m: string; p: string; part: AiPickPart }, [string]>("SELECT machine_id AS m, project_id AS p, part FROM ai_picks WHERE model = ?").all(model);
    this.db.query("UPDATE ai_picks SET model = NULL, fast = 0, effort = 'high', lost = ? WHERE model = ?").run(was, model);
    return rows.map(({ m, p, part }) => {
      const r = p === "" ? undefined : { machineId: m, projectId: p };
      this.changed?.(r, part);
      return { r, part };
    });
  }

  /** The scope's picks that went to Auto as their model was removed. */
  lost(r: ProjectRef | undefined): AiPickLost[] {
    const s = r ?? WORKSPACE;
    return this.db
      .query<{ part: AiPickPart; lost: string }, [string, string]>("SELECT part, lost FROM ai_picks WHERE machine_id = ? AND project_id = ? AND model IS NULL AND lost IS NOT NULL ORDER BY part DESC")
      .all(s.machineId, s.projectId)
      .map((l) => ({ ...(r === undefined ? {} : { bot: true as const }), part: l.part, was: l.lost }));
  }

  /** The pick in force for `r` (none: the workspace's): the bot's own, else the workspace's, else Auto. */
  resolved(r: ProjectRef | undefined, part: AiPickPart): AiPick {
    return resolvePick(r === undefined ? undefined : this.get(r, part), this.get(undefined, part));
  }

  /** A bot's rows go with it. */
  forget(r: ProjectRef): void {
    this.db.query("DELETE FROM ai_picks WHERE machine_id = ? AND project_id = ?").run(r.machineId, r.projectId);
  }
}

export const picks = (hub: Hub) =>
  new PickStore(hub.db.conn, (r, part) =>
    events(hub).append({
      at: now(hub),
      type: "ai_picks.changed",
      ...(r ? { machineId: r.machineId, projectId: r.projectId } : {}),
      summary: `${r ? "A bot's" : "The workspace's"} ${part === "leads" ? "Leads" : "Agents"} pick changed`,
      data: { ...(r ? { projectRef: r } : {}), part },
    }),
  );

/**
 * The companies the workspace has connected. Google Antigravity and OpenAI: a workspace key or someone's own sign-in.
 * Claude: a workspace key or someone's plan, else a machine whose Claude login runs; it counts as connected until every
 * machine that said has said it is logged out, as a machine's own login is how most workspaces run it.
 */
export function connectedCompanies(hub: Hub): AiCompany[] {
  const claude = new ClaudeAccountStore(hub.db);
  const out: AiCompany[] = [];
  if (claudeConnected(hub, claude)) out.push("claude");
  for (const p of PROVIDERS) {
    if (p.hubKey(claude) !== undefined || new ModelAccountStore(hub.db, p).subscriptions().size > 0) out.push(p.name);
  }
  return out;
}

function claudeConnected(hub: Hub, claude: ClaudeAccountStore): boolean {
  if (claude.hubApi() !== undefined || claude.subscriptions().size > 0) return true;
  const machines = hub.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines").all();
  const said = machines.map((m) => executors(hub).cachedRunner(m.machine_id)?.login).filter((l) => l !== undefined);
  return said.length === 0 || said.some((l) => l !== "logged_out");
}

/**
 * Whether Ultrafast runs here: the workspace's OpenAI is an API key, on which Codex sends `service_tier: "ultrafast"`.
 * Codex can't send it on a ChatGPT sign-in, so there an Ultrafast pin runs in Fast.
 */
export const ultrafastRuns = (hub: Hub): boolean => new ClaudeAccountStore(hub.db).openaiKey() !== undefined;

/** Each model Claude refused, with its words, from the profiles a pick ran on. */
export function refusedModels(db: Database): Map<string, string> {
  const rows = db.query<{ model: string; refused: string }, []>("SELECT model, refused FROM profiles WHERE refused IS NOT NULL ORDER BY id").all();
  return new Map(rows.map((r) => [r.model, r.refused]));
}

/** What `part` runs on for `r` (none: the workspace's) now. */
export function runsOn(hub: Hub, r: ProjectRef | undefined, part: AiPickPart, served: ServedModels = cachedServed(hub)): RunsOn {
  const pick = picks(hub).resolved(r, part);
  if ("model" in pick) return fitted(hub.db.conn, pinned(pick, ultrafastRuns(hub)));
  const on = modelsOn(hub, served);
  const refused = refusedModels(hub.db.conn);
  return autoModel(connectedCompanies(hub), refused, served, on.enabled, on.custom, addedOn(hub, refused));
}

/** `on` at a level its model takes: an added endpoint's says its own, which a person may have changed since the pick. */
export function fitted(db: Database, on: RunsOn): RunsOn {
  const found = new ConnectionStore(db).named(on.model);
  return found === undefined ? on : { ...on, effort: effortFor(found.model, on.effort) };
}

/** A profile's name for a pick: its model (a runner's prefix made a dash), speed, and level, as spawn_agent once took. */
export const profileName = (on: RunsOn): string => {
  // An added endpoint's model by its ID's last part, short enough that its level stays; one ID on two endpoints is told
  // apart as any two profiles are.
  const at = connectionModel(on.model);
  if (at !== undefined) return `${at.model.toLowerCase().split("/").at(-1)!.replace(/[^a-z0-9._-]/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 25) || "model"}-${on.effort}`;
  const speed = speedOf(on);
  return `${on.model.replace(/[^a-z0-9._-]/gu, "-")}${speed === undefined ? "" : `-${speed}`}-${on.effort}`.replace(/^[^a-z0-9]+/u, "").slice(0, 32);
};

/** The oldest profile of `on`'s model, level and speed, if one has them: read only. */
export const profileOf = (db: Database, on: RunsOn): string | undefined =>
  db
    .query<{ name: string }, [string, string, number]>("SELECT name FROM profiles WHERE model = ? AND effort = ? AND fast = ? ORDER BY id LIMIT 1")
    .get(on.model, on.effort, speedColumn(speedOf(on)))?.name;

/**
 * The profile `on` runs on: the oldest one of its model, level and speed, else one made for it, named
 * `profileName`. A pick on a model Claude refused clears nothing: a person's new pick does (`ai_picks_set`).
 */
export function profileFor(db: Database, on: RunsOn, at: string): string {
  const found = profileOf(db, on);
  if (found !== undefined) return found;
  let name = profileName(on);
  for (let n = 2; db.query("SELECT 1 FROM profiles WHERE name = ?").get(name); n++) name = `${profileName(on).slice(0, 29)}-${n}`;
  db.query("INSERT INTO profiles (name, model, effort, fast, is_default, set_at, is_lead) VALUES (?, ?, ?, ?, 0, ?, 0)").run(
    name,
    on.model,
    on.effort,
    speedColumn(speedOf(on)),
    at,
  );
  return name;
}

const now = (hub: Hub) => isoMs(hub.clock.now());

/** The profile `part` runs on for `r` (none: the workspace's) now. */
export const pickProfile = (hub: Hub, r: ProjectRef | undefined, part: AiPickPart, served: ServedModels = cachedServed(hub)): string =>
  profileFor(hub.db.conn, runsOn(hub, r, part, served), now(hub));

/**
 * Whether nothing runs `part` of `r` only because no model is switched on: endpoints are added with none of their models
 * on, and there is no other provider, neither the workspace's nor a machine's own Claude login. Auto then names a Claude
 * model that can't start, whose refusal ("claude is not logged in") sends a person to the wrong place.
 */
export function noModelOn(hub: Hub, r: ProjectRef, part: AiPickPart): boolean {
  if (companies(hub.db).length > 0 || new ConnectionStore(hub.db.conn).on().length > 0) return false;
  if (store(hub).machinesList().some((m) => executors(hub).cachedRunner(m.machineId)?.login === "logged_in")) return false;
  return !isConnectionModel(runsOn(hub, r, part).model);
}

/** The models the workspace offers now, for the pickers: those switched on in Settings › AI. */
export function offered(hub: Hub, served: ServedModels = cachedServed(hub)): AiModel[] {
  return offering(hub, served).models;
}

/** Keep the connections, switches and saved refusals that explain why a spawn can't pick a model. */
export function offering(hub: Hub, served: ServedModels) {
  const companies = connectedCompanies(hub);
  const on = modelsOn(hub, served);
  const refused = refusedModels(hub.db.conn);
  const models = [...listModels(companies, refused, served, on.enabled, on.custom, ultrafastRuns(hub)), ...addedOn(hub, refused)];
  return { models, companies, on, refused };
}

/**
 * The picks' models that are not offered now (switched off, or gone from the lists), `off`: they keep running, and the
 * pickers show them with a quiet note.
 */
function offPins(hub: Hub, picked: readonly (AiPick | undefined)[], shown: readonly AiModel[], served: ServedModels): AiModel[] {
  const out: AiModel[] = [];
  const has = (id: string) => [...shown, ...out].some((m) => m.id === id);
  const all = allModels(hub, served);
  const ultrafast = ultrafastRuns(hub);
  const added = new ConnectionStore(hub.db.conn);
  for (const p of picked) {
    if (p === undefined || !("model" in p)) continue;
    if (has(p.model) || (isGrokBeta(p.model) && unservedReason(p.model, served))) continue;
    const own = added.named(p.model);
    if (own !== undefined) {
      out.push({ ...pickable(own.connection, own.model, refusedModels(hub.db.conn).get(p.model)), off: true });
      continue;
    }
    const listed = all.find((m) => m.id === p.model);
    const speeds = [...speedsOf(p.model)];
    const entry = listed ?? {
      id: p.model,
      name: shortName(p.model),
      company: companyOf(p.model),
      tier: tierOf(p.model),
      ...(speeds.length > 0 ? { speeds } : {}),
    };
    out.push({ ...aiModel(entry, refusedModels(hub.db.conn), ultrafast), off: true });
  }
  return out;
}

/** What `ai_picks_get` answers for the workspace, and for `r` when given. */
export function view(hub: Hub, r: ProjectRef | undefined, served: ServedModels = cachedServed(hub)): AiPicksGetOutput {
  const s = picks(hub);
  const { models, companies, on, refused } = offering(hub, served);
  const leads = s.get(undefined, "leads") ?? { auto: true };
  const agents = s.get(undefined, "agents") ?? { auto: true };
  const bot = r && { ...(s.get(r, "leads") ? { leads: s.get(r, "leads")! } : {}), ...(s.get(r, "agents") ? { agents: s.get(r, "agents")! } : {}) };
  const lost = [...s.lost(undefined), ...(r ? s.lost(r) : [])];
  return {
    leads,
    agents,
    ...(bot ? { bot } : {}),
    autoLead: refOf(autoModel(companies, refused, served, on.enabled, on.custom, models.filter((m) => m.connection !== undefined))),
    models: [...models, ...offPins(hub, [leads, agents, bot?.leads, bot?.agents], models, served)],
    ...(lost.length > 0 ? { lost } : {}),
    ...(r ? restartOf(hub, r) : {}),
  };
}

/** The pick is desired state. What runs is the matching thread's: the model it was accepted on, then the one its runner says. */
function restartOf(hub: Hub, r: ProjectRef): Pick<AiPicksGetOutput, "leadRestart" | "leadRestarting" | "leadRunning" | "leadSwitchError"> {
  const area = leads(hub);
  const lead = area.records.leadGet(r);
  if (!lead) return {};
  const error = area.switchError(r);
  if (error) return { leadSwitchError: error };
  if (area.records.leadSwitchDue(r)) return { leadRestarting: true };
  const thread = threadOf(lead);
  const tracked = executors(hub).tracked(thread);
  const summary = tracked?.summary ?? store(hub).threadGet(thread)?.thread;
  const legacy = area.profileChanged(r) ? { leadRestart: true as const } : {};
  if (summary?.stale || summary?.asleep) return legacy;
  const launched = area.records.leadLaunchedGet(r);
  const choice = launched ? JSON.parse(launched) : undefined;
  // The computer accepted the session on the chosen model (a launch it answers with another one is refused). Claude's
  // own word comes only as a turn starts, which an idle bot may not have for hours; if it says another model, that shows.
  const model = tracked?.leadModel ?? choice?.model;
  if (!model) return { ...legacy, leadRestarting: true };
  if (choice?.model && choice.model !== model) return { ...legacy, leadSwitchError: `The computer reported ${model} instead of ${choice.model}. Check the account and select the model again.` };
  return { ...legacy, leadRunning: { model, ...(choice ? speedFlags(speedOf(choice)) : {}) } };
}

const unknownModel = (model: string, speed: Speed | undefined) =>
  new ToolError(
    "invalid",
    `${speed !== undefined && known(model) ? `${shortName(model)} has no ${SPEED_WORD[speed]} speed` : `${model} is not a model fleetd offers`}.`,
    "Pick one of ai_picks_get's models, at a speed its `speeds` list.",
  );

/**
 * A pick as given, checked: a model fleetd offers and the endpoint serves, at a level it takes (the nearest below
 * otherwise) and a speed it offers here (Ultrafast only where it runs: `ultrafast`, the workspace's OpenAI key). With
 * `switched`, it is also one switched on in Settings › AI, or `current`'s own model (a pin on a model switched off or
 * no longer listed since keeps taking a new level, and keeps its speed).
 */
export function checkedPick(pick: AiPick, served?: ServedModels, switched?: ModelsOn, current?: AiPick, ultrafast = false): AiPick {
  if (!("model" in pick)) return { auto: true };
  if (pick.fast === true && pick.ultrafast === true) throw new ToolError("invalid", "A pick is Fast or Ultrafast, not both.", "Send one of them.");
  const speed = speedOf(pick);
  const key = modelKey(pick.model);
  const same = current !== undefined && "model" in current && current.model === pick.model;
  const sameSpeed = same && speedOf(current) === speed;
  if (!same && isConnectionModel(pick.model) && switched?.enabled.has(key) === false) throw new ToolError("invalid", `${shortName(pick.model)} isn't switched on, or no machine online can run it yet.`, "Pick one of ai_picks_get's models.");
  if (!same && !known(pick.model, undefined, switched?.keys)) throw unknownModel(pick.model, undefined);
  if (speed !== undefined && !sameSpeed && !known(pick.model, speed)) throw unknownModel(pick.model, speed);
  if (speed === "ultrafast" && !sameSpeed && !ultrafast) {
    throw new ToolError(
      "invalid",
      `${shortName(pick.model, "ultrafast")} runs only on the workspace's OpenAI API key, which this workspace hasn't added.`,
      `Pick ${shortName(pick.model, "fast")}, or add the workspace's OpenAI API key in ${AI_PAGE}.`,
    );
  }
  const custom = !isGrokBeta(pick.model) && switched?.custom.includes(pick.model) === true;
  const why = custom ? undefined : unservedReason(pick.model, served);
  if (why !== undefined) throw new ToolError("invalid", `${why}.`, "Pick one of ai_picks_get's models.");
  if (switched !== undefined && !switched.enabled.has(key) && !same) {
    // No switch to turn on: one fleetd no longer lists, unless added by its ID since.
    const gone = switched.keys.has(key) ? undefined : notListed(pick.model);
    if (gone !== undefined) throw gone;
    throw new ToolError("invalid", `${shortName(pick.model)} is switched off in ${AI_PAGE}.`, "Switch it on there, or pick one of ai_picks_get's models.");
  }
  const on = pinned(pick, true);
  return { model: on.model, ...speedFlags(speed), reasoning: on.effort };
}

/** Only owners and admins change the workspace's picks. */
function requireWorkspaceAdmin(hub: Hub, caller: Caller): void {
  if (administrator(hub, caller)) return;
  throw new ToolError(
    "forbidden",
    "Only the workspace's owners and admins change which models leads and agents run on.",
    `Ask an owner or admin; they change it on ${AI_PAGE}, or a bot's own under General › Models & limits.`,
  );
}

/** A pick in words, for a chat line or a `next`. */
function said(hub: Hub, r: ProjectRef | undefined, part: AiPickPart, served: ServedModels = cachedServed(hub)): string {
  const pick = picks(hub).resolved(r, part);
  const on = runsOn(hub, r, part, served);
  if ("model" in pick) return pickWords(on);
  return part === "leads" ? `Auto (${shortName(on.model, speedOf(on))} now)` : "Auto (the lead picks per task)";
}

export function register(tools: Registry): void {
  tools.add("ai_picks_get", async (hub, caller, input) => {
    const r = input.machineId !== undefined && input.projectId !== undefined ? { machineId: input.machineId, projectId: input.projectId } : undefined;
    requireRole(caller, "read", r?.machineId);
    if (r && !store(hub).projectGet(r)) throw unknownProject(r);
    const served = await refreshServed(hub);
    return view(hub, r, served);
  });

  tools.add("ai_picks_set", async (hub, caller, input) => {
    const r = input.machineId !== undefined && input.projectId !== undefined ? { machineId: input.machineId, projectId: input.projectId } : undefined;
    requireRole(caller, "operate", r?.machineId);
    const project = r && store(hub).projectGet(r);
    if (r && !project) throw unknownProject(r);
    if (r) requireBotAdmin(hub, caller, r, "models");
    else requireWorkspaceAdmin(hub, caller);
    const part = input.part;
    const served = await refreshServed(hub);
    const checked = input.pick === null ? undefined : checkedPick(input.pick, served, modelsOn(hub, served), picks(hub).get(r, part), ultrafastRuns(hub));
    const pick = checked !== undefined && "model" in checked ? { ...checked, reasoning: fitted(hub.db.conn, pinned(checked, true)).effort } : checked;
    hub.db.transaction(() => {
      picks(hub).set(r, part, pick);
      // A person's new pin on a model Claude refused tries it again.
      if (pick !== undefined && "model" in pick) hub.db.conn.query("UPDATE profiles SET refused = NULL WHERE model = ?").run(pick.model);
      if (part === "leads") leads(hub).selectionChanged(r);
    });
    const words = said(hub, r, part, served);
    const next =
      part === "leads"
        ? `Selected ${words}. Affected leads switch automatically, keeping their chat.`
        : `New agents run on ${words}${r ? "" : " in every bot without its own pick"}; running ones keep theirs.`;
    return { ...view(hub, r, served), next };
  });
}

/** The profile a bot's lead runs on now: its Leads pick's. */
export function leadProfileOf(hub: Hub, r: ProjectRef, served: ServedModels = cachedServed(hub)): Profile {
  const name = pickProfile(hub, r, "leads", served);
  const found = profiles(hub).byName(name);
  if (!found) throw new ToolError("failed", "The lead's model was not read.", "Retry.");
  return found;
}

export { modelsText } from "../../shared/ai_models.ts";

/** The model a person pinned `r`'s agents to, as its lead's session is recorded to have been told
 * (../mcp_servers/model.ts `LeadMcpSet`): nothing on Auto. */
export const agentsPin = (hub: Hub, r: ProjectRef): { agents?: string } => {
  const pick = picks(hub).resolved(r, "agents");
  return "model" in pick ? { agents: JSON.stringify(pick) } : {};
};

/** What the lead of a bot with no repo on a one-lead machine is told of its agents' model: a pin alone. */
export const assistantModels = (hub: Hub, r: ProjectRef): string => ("model" in picks(hub).resolved(r, "agents") ? pinText(runsOn(hub, r, "agents")) : "");

/** `modelsText` for the bot `r` now. */
export const leadModels = (hub: Hub, r: ProjectRef, served: ServedModels = cachedServed(hub)): string => {
  const text = modelsText(picks(hub).resolved(r, "agents"), runsOn(hub, r, "agents", served), offered(hub, served));
  return cheapHelpersOn(hub.db.conn, r) ? `${text.trimEnd()}\n${ROUTINE_LINE}\n` : text;
};

/** The shipped "Which profile for what", folded from the two shipped profiles' notes: it names profiles that are gone. */
export const SHIPPED_GUIDE =
  "high: The default: design, architecture and anything subtle. When in doubt, this one.\n" +
  "medium: Only for mechanical work: dead-code deletions, renames, test removals, doc fixes, moving files, plain wiring, " +
  "screenshot recaptures, cleanup. Never for design, architecture or anything subtle (concurrency, the runner, auth and " +
  "secrets, approvals, the merge train, status math).";

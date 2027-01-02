// The Leads and Agents picks (the hub's hub/projects/picks.ts): what a team's leads and agents run on, Auto or a model
// with its reasoning, the workspace's and each bot's own, in `ai_picks`,
// and the tools the apps read and set them with: `ai_picks_get`, `ai_picks_set`. The workspace is the level ('', ''),
// a bot its ref. No row is Auto for the workspace, and "follows the workspace's" for a bot; a row whose model is NULL
// is a bot's own Auto. Auto runs the strongest model of a connected company that Claude hasn't refused
// (`fleetd/shared/ai_models`, one answer for the hub, the apps and this service).
//
// Each pick runs on a profile row of its model, level and speed, the oldest first, made the first time one is
// needed (`profileName`), as the hub does: launches, refusals and time spans keep keying by a profile's name, and no
// screen shows it.
//
// What differs from the hub:
// - Claude counts as connected by the team's rows: its API key, someone's plan, or a machine whose runner didn't say
//   its Claude login is gone (`machine_links.runner`, as the link keeps what the node said).
// - A Leads change marks the leads it reaches once it commits (the leads area's `switchSelection`).
import type { AiCompany, AiModel, AiPick, AiPickLost, AiPickPart, AiPicksGetInput, AiPicksGetOutput, AiPicksSetInput, AiPicksSetOutput, Effort, ProjectRef } from "fleetd/contracts";
import { effortFor, pickable } from "fleetd/hub/connections/rules";
import { isoMs } from "fleetd/hub/store/time";
import { ROUTINE_LINE } from "fleetd/hub/tasks/cheap_rules";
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
  pickWords,
  pinText,
  pinned,
  refOf,
  resolvePick,
  type RunsOn,
  shortName,
  type Speed,
  SPEED_WORD,
  speedColumn,
  speedFlags,
  speedOf,
  speedsOf,
  tierOf,
} from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import { connectionModel, isConnectionModel } from "fleetd/shared/connections";
import { EFFORTS } from "fleetd/shared/efforts";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { append, type Call, requireRole, type Run, together, type Tx, unknownProject } from "../area.ts";
import { switchSelection, switchState } from "../leads/fresh.ts";
import { AI_SETTINGS } from "../settings_path.ts";
import { requireBotAdmin } from "./admin_only.ts";
import { allModels, type ModelsOn, modelsOn, notListed } from "./ai_models.ts";
import { named, pickables } from "./connections.ts";
import { type ServedModels, unservedReason } from "./models.ts";
import { administrator, seed } from "./profiles.ts";
import { cheapHelpersOn, projectGet } from "./store.ts";

/** Where a person changes the picks. */
export const aiPage = () => AI_SETTINGS;

export type Part = AiPickPart;
/** A model with its reasoning; its speed (`fast`, `ultrafast`) is a flag, never part of the id. */
export type Pinned = Extract<AiPick, { model: string }>;
export type Pick = AiPick;
/** A level's own picks: a part missing is Auto (the workspace) or follows the workspace's (a bot). */
export type Picks = { leads?: Pick; agents?: Pick };

const AUTO: Pick = { auto: true };
export const isPinned = (p: Pick | undefined): p is Pinned => p !== undefined && "model" in p;

const levelOf = (r?: ProjectRef) => ({ machine: r?.machineId ?? "", project: r?.projectId ?? "" });

type Row = { part: string; model: string | null; fast: string; effort: string };
/** A row's columns; one on a team's own endpoint's model that isn't there reads as Auto (`model` null). */
const columns = (tx: Tx) => tx`part, fast, effort, case when model like '@%' and not exists (select 1 from ai_connection_models m
  where m.connection_id = split_part(substr(model, 2), '/', 1) and '@' || m.connection_id || '/' || m.id = model) then null else model end as model`;

const pickOf = (r: Row): Pick => {
  if (r.model === null) return AUTO;
  const effort = (EFFORTS as string[]).includes(r.effort) ? (r.effort as Effort) : "high";
  return { model: r.model, ...speedFlags(columnSpeed(r.fast)), reasoning: effort };
};

/** The level's own picks: the workspace's with no ref, else the bot's. */
export async function picksOf(tx: Tx, r?: ProjectRef): Promise<Picks> {
  const { machine, project } = levelOf(r);
  const rows = await tx<Row[]>`select ${columns(tx)} from ai_picks where machine_id = ${machine} and project_id = ${project}`;
  const out: Picks = {};
  for (const row of rows) if (row.part === "leads" || row.part === "agents") out[row.part] = pickOf(row);
  return out;
}

/** Key for `picksByLevel`: `""` for the workspace, else `${machineId}\u0000${projectId}`. */
export const pickLevelKey = (r?: ProjectRef) => (r === undefined ? "\u0000" : `${r.machineId}\u0000${r.projectId}`);

/**
 * Every level's own picks in one query, keyed by `pickLevelKey`.
 * Only what the asker sees: the picks of other bots are shown to whoever sees those bots.
 */
export async function picksByLevel(tx: Tx): Promise<Map<string, Picks>> {
  const rows = await tx<(Row & { machine_id: string; project_id: string })[]>`select machine_id, project_id, ${columns(tx)} from ai_picks`;
  const out = new Map<string, Picks>();
  for (const row of rows) {
    if (row.part !== "leads" && row.part !== "agents") continue;
    const key = `${row.machine_id}\u0000${row.project_id}`;
    const held = out.get(key) ?? {};
    held[row.part] = pickOf(row);
    out.set(key, held);
  }
  return out;
}

/**
 * The workspace's AI settings' turn, to the end of the transaction: its picks, its model switches and its recommended
 * setup (./setups.ts), which changes all three, are changed one at a time. Taken before any row and before the team's
 * events counter. `wait` false tries, and answers whether it was got.
 */
export async function lockSettings(tx: Tx, wait = true): Promise<boolean> {
  const key = tx`hashtextextended('ai settings ' || current_setting('fleetd.team'), 0)`;
  if (!wait) return (await tx<{ got: boolean }[]>`select pg_try_advisory_xact_lock(${key}) as got`)[0]?.got === true;
  await tx`select pg_advisory_xact_lock(${key})`;
  return true;
}

/** Sets one part at the level; null clears it: Auto for the workspace, the workspace's again for a bot. The
 * workspace's Auto is no row. */
export async function setPick(tx: Tx, clock: Clock, r: ProjectRef | undefined, part: Part, pick: Pick | null, served?: ServedModels): Promise<void> {
  const { machine, project } = levelOf(r);
  if (pick === null || (r === undefined && !isPinned(pick))) {
    await tx`delete from ai_picks where machine_id = ${machine} and project_id = ${project} and part = ${part}`;
  } else {
    const [model, fast, effort] = isPinned(pick) ? [pick.model, speedColumn(speedOf(pick)), pick.reasoning] : [null, 0, "high"];
    await tx`insert into ai_picks (machine_id, project_id, part, model, fast, effort) values (${machine}, ${project}, ${part}, ${model}, ${fast}, ${effort})
      on conflict (team_id, machine_id, project_id, part) do update set model = excluded.model, fast = excluded.fast, effort = excluded.effort, lost = null`;
  }
  await picksChanged(tx, clock, r, part);
  // Shared by AI settings and by profile edits from older apps. Freeze the affected sessions before another
  // instance can deliver a message against the saved choice. An explicit bot Auto is also an override.
  if (part === "leads") await switchSelection(tx, r, () => runsOn(tx, r, part, served));
}

/** Every device reads the picks again (the hub's `ai_picks.changed`). */
async function picksChanged(tx: Tx, clock: Clock, r: ProjectRef | undefined, part: Part): Promise<void> {
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "ai_picks.changed",
    ...(r ? { machineId: r.machineId, projectId: r.projectId } : {}),
    summary: `${r ? "A bot's" : "The workspace's"} ${part === "leads" ? "Leads" : "Agents"} pick changed`,
    data: { ...(r ? { projectRef: r } : {}), part },
  });
}

/**
 * `gone` takes away `models` (each with what a pick on it says it was): every pick on one goes to Auto, never to
 * another endpoint's model of that ID, keeping `was` until the next pick for the line that says so; and the leads that
 * ran on one move to what Auto runs.
 */
export async function losePicks(tx: Tx, clock: Clock, models: readonly { model: string; was: string }[], gone: () => Promise<void>, served?: ServedModels): Promise<void> {
  const lost: { r: ProjectRef | undefined; part: Part }[] = [];
  for (const { model, was } of models) {
    const rows = await tx<{ m: string; p: string; part: Part }[]>`update ai_picks set model = null, fast = 0, effort = 'high', lost = ${was} where model = ${model}
      returning machine_id as m, project_id as p, part`;
    for (const { m, p, part } of rows) lost.push({ r: p === "" ? undefined : ({ machineId: m, projectId: p } as ProjectRef), part });
  }
  await gone();
  for (const { r, part } of lost) {
    await picksChanged(tx, clock, r, part);
    if (part === "leads") await switchSelection(tx, r, () => runsOn(tx, r, part, served));
  }
}

/** The picks of the workspace, and of `r` when given, that went to Auto as their model was removed. */
async function lostPicks(tx: Tx, r: ProjectRef | undefined): Promise<AiPickLost[]> {
  const rows = await tx<{ bot: boolean; part: Part; lost: string }[]>`select project_id <> '' as bot, part, lost from ai_picks
    where model is null and lost is not null and (project_id = '' or (machine_id = ${r?.machineId ?? ""} and project_id = ${r?.projectId ?? ""})) order by project_id <> '', part desc`;
  return rows.map((l) => ({ ...(l.bot ? { bot: true as const } : {}), part: l.part, was: l.lost }));
}

/** The pick in force for `r` (none: the workspace's): the bot's own, else the workspace's, else Auto. */
export async function resolved(tx: Tx, r: ProjectRef | undefined, part: Part): Promise<Pick> {
  const [bot, ws] = await together(r === undefined ? Promise.resolve<Picks>({}) : picksOf(tx, r), picksOf(tx));
  return resolvePick(bot[part], ws[part]);
}

/**
 * The companies the team has connected. Google Antigravity and OpenAI: a workspace key or someone's own sign-in.
 * Claude: a workspace key or someone's plan, else a machine of the team's whose Claude login runs; it counts as
 * connected until every machine that said has said it is logged out. With no machine of the team's, it counts only while no other company is connected and no endpoint is added.
 */
export async function connectedCompanies(tx: Tx): Promise<AiCompany[]> {
  const [[accounts], [signins], [machines], [endpoint]] = await together(
    tx<{ claude: boolean; google: boolean; openai: boolean; xai: boolean }[]>`
      select bool_or(account not in ('gemini', 'openai', 'xai')) as claude, bool_or(account = 'gemini') as google,
        bool_or(account = 'openai') as openai, bool_or(account = 'xai') as xai
      from claude_accounts`,
    tx<{ google: boolean; openai: boolean; xai: boolean }[]>`
      select bool_or(provider = 'google') as google, bool_or(provider = 'openai') as openai, bool_or(provider = 'xai') as xai from model_accounts`,
    tx<{ own: string; said: string; out: string }[]>`
      select count(*) as own, count(*) filter (where runner is not null) as said,
        count(*) filter (where runner is not null and runner ->> 'cause' = 'claude_login') as out
      from machine_links where machine_id <> ${RUNNER_ID}`,
    tx`select 1 from ai_connections limit 1`,
  );
  const google = accounts?.google === true || signins?.google === true;
  const openai = accounts?.openai === true || signins?.openai === true;
  const xai = accounts?.xai === true || signins?.xai === true;
  // A machine's own login only on a machine of the team's: fleetd's computers have none. A workspace with no machine of
  // its own reads as Claude, the default, only while nothing else is connected (the hub's link/join_uses.ts
  // `companies`): with only Google, OpenAI or an added endpoint, Auto picks one of those, which run there.
  const said = Number(machines?.said ?? 0);
  const own = Number(machines?.own ?? 0) > 0;
  const machineLogin = own ? said === 0 || Number(machines?.out ?? 0) < said : !google && !openai && !xai && !endpoint;
  const out: AiCompany[] = [];
  if (accounts?.claude === true || machineLogin) out.push("claude");
  if (google) out.push("google");
  if (openai) out.push("openai");
  if (xai) out.push("xai");
  return out;
}

/**
 * Whether Ultrafast runs here: the workspace's OpenAI is an API key, on which Codex sends `service_tier: "ultrafast"`.
 * Codex can't send it on a ChatGPT sign-in, so there an Ultrafast pin runs in Fast.
 */
export async function ultrafastRuns(tx: Tx): Promise<boolean> {
  const [row] = await tx<{ n: string }[]>`select count(*) as n from claude_accounts where account = 'openai'`;
  return Number(row?.n ?? 0) > 0;
}

/** Each model Claude refused, with its words, from the profiles a pick ran on. */
export async function refusedModels(tx: Tx): Promise<Map<string, string>> {
  const rows = await tx<{ model: string; refused: string }[]>`select model, refused from profiles where refused is not null order by id`;
  return new Map(rows.map((r) => [r.model, r.refused]));
}

/** What the workspace offers now and Auto's answer: read together, as each pick resolves against them. */
export async function offering(tx: Tx, served?: ServedModels): Promise<{ companies: AiCompany[]; refused: Map<string, string>; on: ModelsOn; ultrafast: boolean }> {
  const [companies, refused, on, ultrafast] = await together(connectedCompanies(tx), refusedModels(tx), modelsOn(tx, served), ultrafastRuns(tx));
  return { companies, refused, on, ultrafast };
}

/** The models of `companies` switched on in Settings › AI (`on`), of what each company's endpoint serves, each with the
 * speeds it runs at here (Ultrafast only with `ultrafast`), and those on of the team's own endpoints. */
export function listedModels(companies: readonly AiCompany[], refused: ReadonlyMap<string, string>, served: ServedModels | undefined, on: ModelsOn, ultrafast: boolean): AiModel[] {
  return [...listModels(companies, refused, served, on.enabled, on.custom, ultrafast), ...pickables(on.added, refused)];
}

/** Auto's model: the strongest switched on, skipping refused models and those the workspace's endpoint does not serve. */
export function autoModelFor(companies: readonly AiCompany[], refused: ReadonlyMap<string, string>, served: ServedModels | undefined, on?: ModelsOn): RunsOn {
  const skip = new Map(refused);
  if (served !== undefined) {
    for (const m of listModels(companies, undefined, served, undefined, on?.custom)) {
      const why = on?.custom.includes(m.id) === true ? undefined : unservedReason(m.id, served);
      if (why !== undefined && !skip.has(m.id)) skip.set(m.id, why);
    }
  }
  return autoModel(companies, skip, served, on?.enabled, on?.custom, pickables(on?.added ?? [], refused));
}

/** What `part` runs on for `r` (none: the workspace's) now. */
export async function runsOn(tx: Tx, r: ProjectRef | undefined, part: Part, served?: ServedModels): Promise<RunsOn> {
  const pick = await resolved(tx, r, part);
  if (isPinned(pick)) return await fitted(tx, pinned(pick, await ultrafastRuns(tx)));
  const { companies, refused, on } = await offering(tx, served);
  return autoModelFor(companies, refused, served, on);
}

/** `on` at a level its model takes: a team's own endpoint's says its own, which a person may have changed since the pick. */
export async function fitted(tx: Tx, on: RunsOn): Promise<RunsOn> {
  const found = await named(tx, on.model);
  return found === undefined ? on : { ...on, effort: effortFor(found.model, on.effort) };
}

/** The models the workspace offers now, for the pickers and a lead's `spawn_agent`: those switched on in Settings › AI. */
export async function offered(tx: Tx, served?: ServedModels): Promise<AiModel[]> {
  const { companies, refused, on, ultrafast } = await offering(tx, served);
  return listedModels(companies, refused, served, on, ultrafast);
}

/**
 * The picks' models that are not offered now (switched off, or gone from the lists), `off`: they keep running, and the
 * pickers show them with a quiet note.
 */
async function offPins(
  tx: Tx,
  picked: readonly (Pick | undefined)[],
  shown: readonly AiModel[],
  refused: ReadonlyMap<string, string>,
  served: ServedModels | undefined,
  custom: readonly string[],
  ultrafast: boolean,
): Promise<AiModel[]> {
  const out: AiModel[] = [];
  const has = (id: string) => [...shown, ...out].some((m) => m.id === id);
  const all = allModels(served, custom);
  for (const p of picked) {
    if (!isPinned(p)) continue;
    if (has(p.model) || (isGrokBeta(p.model) && unservedReason(p.model, served))) continue;
    const own = await named(tx, p.model);
    if (own !== undefined) {
      out.push({ ...pickable(own.connection, own.model, refused.get(p.model)), off: true });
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
    out.push({ ...aiModel(entry, refused, ultrafast), off: true });
  }
  return out;
}

/** A profile's name for a pick: its model (a runner's prefix made a dash), speed, and level, as the hub names it. */
export const profileName = (on: RunsOn): string => {
  // A team's own endpoint's model by its ID's last part, short enough that its level stays; one ID on two endpoints is
  // told apart as any two profiles are.
  const at = connectionModel(on.model);
  if (at !== undefined) return `${at.model.toLowerCase().split("/").at(-1)!.replace(/[^a-z0-9._-]/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 25) || "model"}-${on.effort}`;
  const speed = speedOf(on);
  return `${on.model.replace(/[^a-z0-9._-]/gu, "-")}${speed === undefined ? "" : `-${speed}`}-${on.effort}`.replace(/^[^a-z0-9]+/u, "").slice(0, 32);
};

/** The oldest profile of `on`'s model, level and speed, if one has them: read only. */
export async function profileOf(tx: Tx, on: RunsOn): Promise<string | undefined> {
  const [row] = await tx<{ name: string }[]>`
    select name from profiles where model = ${on.model} and effort = ${on.effort} and fast = ${speedColumn(speedOf(on))} order by id limit 1`;
  return row?.name;
}

/**
 * The profile `on` runs on: the oldest one of its model, level and speed, else one made for it, named
 * `profileName` (`-2`, `-3`… when a profile of another model has the name). Two instances making it at once make it
 * once: the name is unique, and the one that lost reads the other's.
 */
export async function profileFor(tx: Tx, clock: Clock, on: RunsOn): Promise<string> {
  // The team's first profiles first, so Auto's model at its level is fleetd's own `high`, never a copy of it.
  await seed(tx, clock);
  const found = await profileOf(tx, on);
  if (found !== undefined) return found;
  const base = profileName(on);
  for (let n = 1; n < 100; n++) {
    const name = n === 1 ? base : `${base.slice(0, 29)}-${n}`;
    const [made] = await tx<{ name: string }[]>`insert into profiles (name, model, effort, fast, is_default, set_at, is_lead)
      values (${name}, ${on.model}, ${on.effort}, ${speedColumn(speedOf(on))}, 0, ${isoMs(clock.now())}, 0) on conflict (team_id, name) do nothing returning name`;
    if (made) return made.name;
    const again = await profileOf(tx, on);
    if (again !== undefined) return again;
  }
  throw new ToolError("failed", "The model's profile was not made.", "Retry.");
}

/** The profile `part` runs on for `r` (none: the workspace's) now. */
export const pickProfile = async (tx: Tx, clock: Clock, r: ProjectRef | undefined, part: Part, served?: ServedModels): Promise<string> =>
  profileFor(tx, clock, await runsOn(tx, r, part, served));

/**
 * What `ai_picks_get` answers for the workspace, and for `r` when given, with the confirmed lead session or the
 * state of its automatic handoff.
 */
export async function view({ tx, service }: Run, r: ProjectRef | undefined, served?: ServedModels): Promise<AiPicksGetOutput> {
  const [ws, bot, { companies, refused, on, ultrafast }, state, lost] = await together(
    picksOf(tx),
    r === undefined ? Promise.resolve(undefined) : picksOf(tx, r),
    offering(tx, served),
    r === undefined ? Promise.resolve(undefined) : switchState(tx, service, r, served),
    lostPicks(tx, r),
  );
  const models = listedModels(companies, refused, served, on, ultrafast);
  return {
    leads: ws.leads ?? AUTO,
    agents: ws.agents ?? AUTO,
    ...(bot ? { bot } : {}),
    autoLead: refOf(autoModelFor(companies, refused, served, on)),
    models: [...models, ...(await offPins(tx, [ws.leads, ws.agents, bot?.leads, bot?.agents], models, refused, served, on.custom, ultrafast))],
    ...(lost.length > 0 ? { lost } : {}),
    ...state,
  };
}

const unknownModel = (model: string, speed: Speed | undefined) =>
  new ToolError(
    "invalid",
    `${speed !== undefined && known(model) ? `${shortName(model)} has no ${SPEED_WORD[speed]} speed` : isConnectionModel(model) ? `${shortName(model)} isn't switched on, or its endpoint was removed` : `${model} is not a model fleetd offers`}.`,
    "Pick one of ai_picks_get's models, at a speed its `speeds` list.",
  );

/**
 * A pick as given, checked: a model fleetd offers and the endpoint serves, at a level it takes (the nearest below
 * otherwise) and a speed it offers here (Ultrafast only where it runs: `ultrafast`, the workspace's OpenAI key). With
 * `switched`, it is also one switched on in Settings › AI, or `current`'s own model (a pin on a model switched off or
 * no longer listed since keeps taking a new level, and keeps its speed).
 */
export function checkedPick(pick: Pick, served?: ServedModels, switched?: ModelsOn, current?: Pick, ultrafast = false): Pick {
  if (!isPinned(pick)) return AUTO;
  if (pick.fast === true && pick.ultrafast === true) throw new ToolError("invalid", "A pick is Fast or Ultrafast, not both.", "Send one of them.");
  const speed = speedOf(pick);
  const key = modelKey(pick.model);
  const same = isPinned(current) && current.model === pick.model;
  const sameSpeed = same && speedOf(current) === speed;
  if (!same && !known(pick.model, undefined, switched?.keys)) throw unknownModel(pick.model, undefined);
  if (speed !== undefined && !sameSpeed && !known(pick.model, speed)) throw unknownModel(pick.model, speed);
  if (speed === "ultrafast" && !sameSpeed && !ultrafast) {
    throw new ToolError(
      "invalid",
      `${shortName(pick.model, "ultrafast")} runs only on the workspace's OpenAI API key, which this workspace hasn't added.`,
      `Pick ${shortName(pick.model, "fast")}, or add the workspace's OpenAI API key in ${aiPage()}.`,
    );
  }
  const custom = !isGrokBeta(pick.model) && switched?.custom.includes(pick.model) === true;
  const why = custom ? undefined : unservedReason(pick.model, served);
  if (why !== undefined) throw new ToolError("invalid", `${why}.`, "Pick one of ai_picks_get's models.");
  if (switched !== undefined && !switched.enabled.has(key) && !same) {
    // No switch to turn on: one fleetd no longer lists, unless added by its ID since.
    const gone = switched.keys.has(key) ? undefined : notListed(pick.model);
    if (gone !== undefined) throw gone;
    throw new ToolError("invalid", `${shortName(pick.model)} is switched off in ${aiPage()}.`, "Switch it on there, or pick one of ai_picks_get's models.");
  }
  const on = pinned(pick, true);
  return { model: on.model, ...speedFlags(speed), reasoning: on.effort };
}

/** A pick in words, for a `next`. */
async function said(tx: Tx, r: ProjectRef | undefined, part: Part, served?: ServedModels): Promise<string> {
  const [pick, on] = await together(resolved(tx, r, part), runsOn(tx, r, part, served));
  if (isPinned(pick)) return pickWords(on);
  return part === "leads" ? `Auto (${shortName(on.model, speedOf(on))} now)` : "Auto (the lead picks per task)";
}

const botOf = (input: { machineId?: string; projectId?: string }): ProjectRef | undefined =>
  input.machineId !== undefined && input.projectId !== undefined ? ({ machineId: input.machineId, projectId: input.projectId } as ProjectRef) : undefined;

export async function aiPicksGet(call: Call, input: AiPicksGetInput, served?: ServedModels): Promise<AiPicksGetOutput> {
  const { tx, caller } = call;
  const r = botOf(input);
  requireRole(caller, "read", r?.machineId);
  if (!r) return await view(call, undefined, served);
  const [proj, out] = await together(projectGet(tx, r), view(call, r, served));
  if (!proj) throw unknownProject(r);
  return out;
}

export async function aiPicksSet(call: Call, input: AiPicksSetInput, served?: ServedModels): Promise<AiPicksSetOutput> {
  const { tx, caller } = call;
  const r = botOf(input);
  requireRole(caller, "operate", r?.machineId);
  if (r && !(await projectGet(tx, r))) throw unknownProject(r);
  if (r) await requireBotAdmin(call, r, "models");
  else if (!(await administrator(tx, caller))) {
    throw new ToolError(
      "forbidden",
      "Only the workspace's owners and admins change which models leads and agents run on.",
      `Ask an owner or admin; they change it on ${aiPage()}, or a bot's own on its Models.`,
    );
  }
  if (!r) await lockSettings(tx);
  const part = input.part;
  const [switched, own, ultrafast] = await together(modelsOn(tx, served), picksOf(tx, r), ultrafastRuns(tx));
  const checked = input.pick === null ? null : checkedPick(input.pick, served, switched, own[part], ultrafast);
  const pick = isPinned(checked ?? undefined) ? { ...(checked as Pinned), reasoning: (await fitted(tx, pinned(checked as Pinned, true))).effort } : checked;
  // A person's new pin on a model Claude refused tries it again.
  if (isPinned(pick ?? undefined)) await tx`update profiles set refused = null where model = ${(pick as Pinned).model}`;
  await setPick(tx, call.clock, r, part, pick, served);
  const words = await said(tx, r, part, served);
  const result = await view(call, r, served);
  if (part === "leads" && "leadSwitchError" in result && result.leadSwitchError) return { ...result, next: `Saved ${words}. ${result.leadSwitchError}` };
  const next =
    part === "leads"
      ? `Saved ${words} for ${r ? "this lead" : "leads following the workspace default"}. Running leads switch automatically and keep their chat.`
      : `New agents run on ${words}${r ? "" : " in every bot without its own pick"}; running ones keep theirs.`;
  return { ...result, next };
}

export { modelsText } from "fleetd/shared/ai_models";

/** The model a person pinned `r`'s agents to, as its lead's session is recorded to have been told
 * (../mcp_servers/store.ts `LeadSet`): nothing on Auto. */
export async function agentsPin(tx: Tx, r: ProjectRef): Promise<{ agents?: string }> {
  const pick = await resolved(tx, r, "agents");
  return "model" in pick ? { agents: JSON.stringify(pick) } : {};
}

/** What the lead of a bot with no repo on a one-lead machine is told of its agents' model: a pin alone. */
export async function assistantModels(tx: Tx, r: ProjectRef): Promise<string> {
  return "model" in (await resolved(tx, r, "agents")) ? pinText(await runsOn(tx, r, "agents")) : "";
}

/** `modelsText` for the bot `r` now. */
export async function leadModels(tx: Tx, r: ProjectRef, served?: ServedModels): Promise<string> {
  const [pick, on, models, cheap] = await together(resolved(tx, r, "agents"), runsOn(tx, r, "agents", served), offered(tx, served), cheapHelpersOn(tx, r));
  const text = modelsText(pick, on, models);
  // The routine ladder, told here as the hub tells it (../tasks/ladder.ts).
  return cheap ? `${text.trimEnd()}\n${ROUTINE_LINE}\n` : text;
}

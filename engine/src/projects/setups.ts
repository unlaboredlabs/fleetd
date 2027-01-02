// Settings › AI & models' recommended setup (the hub's hub/projects/setups.ts): `ai_setups_get`, `ai_setup_preview`,
// `ai_setup_set`. Turning one on pins the workspace's Leads pick, puts Agents on Auto, switches its models on and adds
// its rules to the memory the leads start with; turning it off takes back what still reads as it wrote it. What a change
// does is one plan, the hub's own (`fleetd/hub/projects/setup_plan`): here is only how the service reads what the plan
// needs and writes what it says. No code reads a rule.
//
// What differs from the hub:
// - The setup that is on is a row of `model_setup`, under row security.
// - Two instances may change it at once: a change is one transaction, and one of a team at a time (`lockSettings`,
//   which the workspace's picks and model switches take too).
//
// Lock order: the settings' lock, then the memories it writes, then the team's events counter, then the leads' rows.
// Whoever holds one of those never waits for the settings' lock: a new bot only tries it.
import type { AiCompany, AiPick, AiSetupPreviewInput, AiSetupPreviewOutput, AiSetupSetInput, AiSetupsGetOutput, ProjectRef } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_AGENTS_MAC } from "fleetd/shared/node_link";
import { changeText, chosenSetup, lateRules, noRoom, type On, type Plan, planFor, sameTarget, setupPreview, setupsAdminRefusal, type SetupState, setupsView } from "fleetd/hub/projects/setup_plan";
import { ToolError } from "fleetd/shared/errors";
import type { Clock } from "fleetd/shared/clock";
import { type Call, eventsFirst, failure, projectExists, requireRole, type Service, together, type Tx } from "../area.ts";
import { coreOf, Memory, memoryChanged, projectTarget, type Target, youOf, youTarget } from "../artifacts/memory.ts";
import { taught } from "../artifacts/memory_lines.ts";
import { recordMemoryChanges } from "../chat/area.ts";
import { forEveryBot, hiddenHere } from "../hidden.ts";
import { botKey } from "../viewer.ts";
import { allModels, modelsOn, setSwitch } from "./ai_models.ts";
import type { ServedModels } from "./models.ts";
import { aiPage, connectedCompanies, isPinned, lockSettings, pickLevelKey, picksByLevel, setPick } from "./picks.ts";
import { administrator } from "./profiles.ts";
import { shownTitles } from "./store.ts";

const AUTO: AiPick = { auto: true };

async function current(tx: Tx): Promise<On | undefined> {
  const [row] = await tx<{ data: On }[]>`select data from model_setup where id = 1`;
  return row?.data;
}

async function save(tx: Tx, on: On | undefined): Promise<void> {
  if (on === undefined) await tx`delete from model_setup`;
  else await tx`insert into model_setup (id, data) values (1, ${on}::jsonb) on conflict (team_id, id) do update set data = excluded.data`;
}

/**
 * Whether something says Claude is there: its key, someone's plan, or a machine of the team's that is signed in to it
 * (`said`), or still could, having not said it is signed out (`may`). `connectedCompanies` counts Claude as connected
 * for Auto when nothing else is: on that alone no setup for it is offered, nor does one that is on read as connected.
 * The agents' Mac runs no Claude, so its verdict is always clear.
 */
async function claudeSaid(tx: Tx): Promise<{ said: boolean; may: boolean }> {
  const [row] = await tx<{ account: boolean; signed: boolean; may: boolean }[]>`select
    exists (select 1 from claude_accounts where account not in ('gemini', 'openai', 'xai')) as account,
    coalesce(bool_or(runner is not null and runner ->> 'problem' is null and runner ->> 'cause' is null), false) as signed,
    coalesce(bool_or(runner ->> 'cause' is distinct from 'claude_login'), false) as may
    from machine_links where machine_id <> ${RUNNER_ID} and not capabilities ? ${CAP_AGENTS_MAC}`;
  const account = row?.account === true;
  return { said: account || row?.signed === true, may: account || row?.may === true };
}

/** The memories the setup that is on gave its rules to or took lines from, a bot's as its core. */
const touched = (on: On | undefined): Target[] => [...(on?.given ?? []), ...(on?.taken ?? [])].map((x) => coreOf(x.target));

/** Whose own memory every lead starts with (none on a team of several), and the memories a plan reads and may write. */
type Read = { you: Target | undefined; memories: readonly Target[] };

/** What a change reads and may write: every memory a lead starts with, and those the setup that is on wrote before. */
async function memoriesOf(tx: Tx): Promise<Read> {
  const [on, you, shown] = await together(current(tx), youOf(tx, undefined), shownTitles(tx));
  const mine = youTarget(you);
  return { you: mine, memories: [...(mine ? [mine] : []), ...shown.map((p) => projectTarget({ machineId: p.machineId, projectId: p.projectId })), ...touched(on)] };
}

/**
 * What the plan reads, now, for `viewer` to see. `read`: whose files to read with it; a view needs none. The plan takes
 * a file it wasn't given for an empty one, so it hears only of the memories in `read`: whoever joined or left since, or
 * a bot made since, is as if just after this change, and gets the rules at its lead's next start (`giveRules`).
 * `off`: for turning the setup off, which gives a bot now held as another's repo its lines back too: only a deleted one
 * gets nothing.
 */
async function stateOf(tx: Tx, { served, read, viewer, off = false }: { served?: ServedModels; read?: Read; viewer?: string; off?: boolean } = {}): Promise<SetupState> {
  const [on, you, shown, levels, connected, claude, models, memory] = await together(
    current(tx),
    youOf(tx, undefined),
    shownTitles(tx, off),
    picksByLevel(tx),
    connectedCompanies(tx),
    claudeSaid(tx),
    modelsOn(tx, served),
    Memory.reading(tx),
  );
  const mine = read === undefined ? youTarget(you) : read.you;
  const memories = read?.memories ?? [];
  const bots = shown
    .map((p) => ({ target: projectTarget({ machineId: p.machineId, projectId: p.projectId }), name: p.title }))
    .filter((b) => read === undefined || memories.some((t) => sameProject(t.project, b.target.project)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const named = (t: Target): string => {
    const name = t.project ? (bots.find((b) => sameProject(b.target.project, t.project))?.name ?? t.project.projectId) : "Your memory";
    return t.topic === undefined ? name : `${name}, ${t.topic}`;
  };
  // In the order the conflicts list them: the person's own, then each bot's by name, each core before its topics.
  const order = [...(mine ? [mine] : []), ...bots.map((b) => b.target)];
  const place = (t: Target) => {
    const i = order.findIndex((c) => c.person === t.person && sameProject(c.project, t.project));
    return i < 0 ? order.length : i;
  };
  const files = memories.length === 0 ? [] : await memory.filesOf(memories);
  const held = files.map((f) => ({ ...f, name: named(f.target), at: place(f.target) })).sort((a, b) => a.at - b.at);
  const workspace = levels.get(pickLevelKey()) ?? {};
  return {
    ...(on === undefined ? {} : { on }),
    ...(mine === undefined ? {} : { you: mine }),
    ...(viewer === undefined ? {} : { viewer }),
    bots,
    files: held.map(({ target, name, text }) => ({ target, name, text })),
    picks: { leads: workspace.leads ?? AUTO, agents: workspace.agents ?? AUTO },
    ownPicks: bots.flatMap(({ target, name }) => {
      const own = levels.get(pickLevelKey(target.project)) ?? {};
      const parts = (["leads", "agents"] as const).filter((p) => own[p] !== undefined);
      return parts.length === 0 ? [] : [{ bot: name, parts }];
    }),
    connected: connected.filter((c: AiCompany) => c !== "claude" || claude.may),
    offered: connected.filter((c: AiCompany) => c !== "claude" || claude.said),
    listed: new Set(allModels(served, models.custom).map((m) => m.id)),
    enabled: models.enabled,
    caps: {
      cap: (t) => memory.cap(t),
      projectChars: (r) => files.reduce((n, f) => (sameProject(f.target.project, r) ? n + [...f.text].length : n), 0),
      project: memory.caps.project,
    },
  };
}

const sameProject = (a: ProjectRef | undefined, b: ProjectRef | undefined) => a?.machineId === b?.machineId && a?.projectId === b?.projectId;

type By = { name: string; personId?: string };

/** Writes the plan's memory, each line in Recent changes with its Undo. Its memories are locked already. */
async function writeMemory(tx: Tx, team: string, clock: Clock, plan: Pick<Plan, "texts" | "items" | "on">, by: By): Promise<void> {
  const memory = await Memory.of(tx, team, clock);
  // Cores before topics: writing a topic also keeps its line in its core's index.
  for (const x of [...plan.texts].sort((a, b) => Number(a.target.topic !== undefined) - Number(b.target.topic !== undefined))) await memory.set(x.target, x.text);
  // A line a setup had taken stays by whoever wrote it, from when they did: all that turning it off adds, and a rule of
  // the next setup that reads the same.
  const { on } = plan;
  if (on === undefined) return;
  const now = clock.now();
  for (const { target, item } of plan.items) {
    if (on.taken.some((t) => t.text === item.text && sameTarget(t.target, target))) continue;
    if (target.project && item.forgotten !== true) await taught(tx, target.project, target.topic, item.text, by.personId, now);
  }
}

/** Where a personal line's change hangs: no bot's, so its person's Memory lists it and no bot's deletion takes it. */
const NO_BOT: ProjectRef = { machineId: RUNNER_ID, projectId: "workspace" };

/** Tells of what `writeMemory` wrote: from here on the transaction holds the team's events counter. */
async function tellMemory(tx: Tx, clock: Clock, plan: Pick<Plan, "texts" | "items">, by: By): Promise<void> {
  await eventsFirst(tx);
  await recordMemoryChanges(
    tx,
    clock,
    plan.items.map(({ target, item }) => ({ projectRef: target.project ?? NO_BOT, text: changeText(item), remembered: item })),
  );
  for (const x of plan.texts) await memoryChanged(tx, clock, x.target.project, x.target.topic, by.name);
}

/**
 * Gives the lead's memory the rules of the setup that is on, once: a bot made since, or the bots of a workspace a second
 * person joined. A memory that got them before is left as it reads now; one with no room is tried again at the lead's
 * next start, and the section says so. `wait` false: only when no change of the settings runs, as in a transaction that
 * holds locks of its own (a new bot's; its lead's start gives them then).
 */
export async function giveRules(tx: Tx, team: string, clock: Clock, r: ProjectRef, wait = true): Promise<void> {
  // Most starts end here, with nothing locked.
  const due = async () => {
    const [on, you] = await together(current(tx), youOf(tx, undefined));
    if (on === undefined) return undefined;
    const target = youTarget(you) ?? projectTarget(r);
    return touchedBy(on, target) ? undefined : target;
  };
  if ((await due()) === undefined || !(await projectExists(tx, r)) || !(await lockSettings(tx, wait))) return;
  const target = await due();
  if (target === undefined) return;
  await (await Memory.of(tx, team, clock)).lock(target);
  const late = lateRules(await stateOf(tx, { read: { you: target.project ? undefined : target, memories: [target] } }), r);
  if (late === undefined) return;
  const by = { name: "fleetd", ...(late.on.by === undefined ? {} : { personId: late.on.by }) };
  await writeMemory(tx, team, clock, late, by);
  await save(tx, late.on);
  await tellMemory(tx, clock, late, by);
}

const touchedBy = (on: On, target: Target) => on.given.some((g) => g.target.person === target.person && sameProject(g.target.project, target.project));

/** `giveRules` as a lead starts, in a transaction of its own: a start never fails for it. */
export async function giveRulesAtStart(service: Service, team: string, r: ProjectRef): Promise<void> {
  try {
    await service.db.transaction(team, (tx) => giveRules(tx, team, service.clock, r));
  } catch (error) {
    console.warn(`the model setup's rules were not added: ${failure(error)}`);
  }
}

/** Machine `from`'s bots are `to`'s now, in what the setup changed too. First in its transaction (the lock order above). */
export async function setupMoved(tx: Tx, from: string, to: string): Promise<void> {
  await lockSettings(tx);
  const moved = <T extends { target: Target }>(x: T): T => (x.target.project?.machineId === from ? { ...x, target: { ...x.target, project: { ...x.target.project, machineId: to } } } : x);
  const on = await current(tx);
  if (on && touched(on).some((t) => t.project?.machineId === from)) await save(tx, { ...on, given: on.given.map(moved), taken: on.taken.map(moved) });
}

/** Bot `r` is deleted: the setup keeps none of its memory's lines. Before any event of its transaction. */
export async function setupErased(tx: Tx, r: ProjectRef): Promise<void> {
  // Like machineRemove, take this before tasks or chat even with no setup. A bot can
  // also have a lead or tasks running on a computer other than its own.
  await lockSettings(tx);
  const on = await current(tx);
  if (!on || !touched(on).some((t) => sameProject(t.project, r))) return;
  const others = (x: { target: Target }) => !sameProject(x.target.project, r);
  await save(tx, { ...on, given: on.given.filter(others), taken: on.taken.filter(others) });
}

async function requireAdmin(call: Pick<Call, "tx" | "caller">): Promise<void> {
  requireRole(call.caller, "operate");
  if (!(await administrator(call.tx, call.caller))) throw setupsAdminRefusal(aiPage());
}

export async function aiSetupsGet({ tx, caller }: Call, served?: ServedModels): Promise<AiSetupsGetOutput> {
  requireRole(caller, "read");
  const [state, canEdit] = await together(stateOf(tx, { served, viewer: caller.person?.personId }), administrator(tx, caller));
  return setupsView(state, canEdit);
}

export async function aiSetupPreview(call: Call, input: AiSetupPreviewInput, served?: ServedModels): Promise<AiSetupPreviewOutput> {
  await requireAdmin(call);
  const state = await stateOf(call.tx, { served, read: await memoriesOf(call.tx), viewer: call.caller.person?.personId, off: input.setup === null });
  return setupPreview(state, chosenSetup(state, input.setup, aiPage()));
}

export async function aiSetupSet(call: Call, input: AiSetupSetInput, served?: ServedModels): Promise<AiSetupsGetOutput> {
  const { tx, team, clock, caller } = call;
  await requireAdmin(call);
  await lockSettings(tx);
  const hidden = (await hiddenHere(tx)).bots;
  const read = await forEveryBot(tx, "the setup that is on wrote in every bot's memory", () => memoriesOf(tx));
  await (await Memory.of(tx, team, clock)).lockAll(read.memories);
  const state = await stateOf(tx, { served, read, viewer: caller.person?.personId, off: input.setup === null });
  const next = chosenSetup(state, input.setup, aiPage());
  const plan = planFor(state, next, input.replace ?? []);
  const why = noRoom(state, plan);
  if (why !== undefined) throw new ToolError("invalid", why);
  // A limited bot the caller isn't on gives the old rules up too, and gets its own lines back when the setup goes off.
  // Nothing of it is said; the next setup's rules it gets at its lead's next start (`giveRules`).
  const unseen: Pick<Plan, "texts" | "items" | "on"> = { texts: [], items: [], on: plan.on };
  if (hidden.size > 0) {
    const all = await forEveryBot(tx, "a setup leaves every bot's memory it wrote in", () => stateOf(tx, { served, read, off: input.setup === null }));
    const theirs = planFor(all, next && { ...next, rules: [] });
    const limited = (x: { target: Target }) => x.target.project !== undefined && hidden.has(botKey(x.target.project));
    unseen.texts.push(...theirs.texts.filter(limited));
    unseen.items.push(...theirs.items.filter(limited));
  }
  const personId = caller.person?.personId;
  const by = { name: caller.name, ...(personId === undefined ? {} : { personId }) };
  // As a person's own new pin: one Claude refused before is tried again.
  if (isPinned(plan.leads)) await tx`update profiles set refused = null where model = ${plan.leads.model}`;
  await writeMemory(tx, team, clock, plan, by);
  try {
    await forEveryBot(tx, "a setup's lines in every bot's memory", () => writeMemory(tx, team, clock, unseen, by));
  } catch (error) {
    // Its own refusal names the file and its size.
    if (!(error instanceof ToolError)) throw error;
    throw new ToolError("invalid", "A bot's memory has no room for the lines the setup replaced there. Nothing was changed.", "Ask your team to shorten their bots' memories, then try again.");
  }
  await save(tx, plan.on && { ...plan.on, ...(personId === undefined ? {} : { by: personId }) });
  await forEveryBot(tx, "each bot hears of its own memory", () => tellMemory(tx, clock, { texts: [...plan.texts, ...unseen.texts], items: [...plan.items, ...unseen.items] }, by));
  for (const m of plan.models) await setSwitch(tx, clock, m, true);
  if (plan.agents !== undefined) await setPick(tx, clock, undefined, "agents", plan.agents, served);
  // Last: the sessions its switch starts read the rules.
  if (plan.leads !== undefined) await setPick(tx, clock, undefined, "leads", plan.leads, served);
  return await aiSetupsGet(call, served);
}

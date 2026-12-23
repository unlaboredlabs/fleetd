// The recommended setups (shared/model_setups.ts) worked out over a state each server reads its own way, the hub from SQLite
// and fleetd cloud from Postgres: what turning one on, off or over to another does (`planFor`, for the preview and the
// change alike), what a memory that comes later gets, and what the page shows. Nothing here reads or writes a store.
import { companyOf, shortName, speedOf } from "../../shared/ai_models.ts";
import type { AiCompany, AiPick, AiSetup, AiSetupLines, AiSetupModel, AiSetupPreviewOutput, AiSetupsGetOutput, ProjectRef, RememberedItem } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { fittingSetups, MODEL_SETUPS, type ModelSetup, setupModels, speaksOfModels } from "../../shared/model_setups.ts";
import { isIndexLine } from "../memory/render.ts";
import { charCount, coreOf, linesOf, projectTarget, scopeOf, type Target } from "../memory/target.ts";

/** A line a setup took out of a memory, to put back when it is turned off. */
export type Taken = { target: Target; text: string };
/** The setup that is on: its words when it was turned on, who did, and what it changed. Kept as JSON, whose keys come back in any order. */
export type On = {
  setup: ModelSetup;
  by?: string;
  /** The workspace's picks before it. */
  leads: AiPick;
  agents: AiPick;
  /** Each memory it gave its rules to, and the lines it added there. */
  given: { target: Target; rules: string[] }[];
  taken: Taken[];
};

/** A memory, by the name a person knows it by. */
type Named = { target: Target; name: string };
/** All a setup's change turns on, read beforehand. */
export type SetupState = {
  on?: On;
  /** The memory every lead starts with, when there is one: the one person's, or a workspace's with no people. */
  you?: Target;
  /** Who is looking, by person id: another person's own memory is told of to nobody else. */
  viewer?: string;
  /** The bots shown, by name. */
  bots: Named[];
  /**
   * Every memory file of `you` and of each bot, and of each target in `on`'s given and taken, read empty where there is
   * none. For `lateRules`, the bot's own too.
   */
  files: (Named & { text: string })[];
  /** The workspace's picks, Auto where none is set. */
  picks: { leads: AiPick; agents: AiPick };
  /** The bots whose own pick wins over the workspace's, so the setup doesn't reach that part of them. */
  ownPicks: AiSetupPreviewOutput["ownPicks"];
  /** The providers connected. */
  connected: readonly AiCompany[];
  /** The same as a setup may be offered for: Claude only once something says it is there. */
  offered: readonly AiCompany[];
  /** The models in the workspace's list, and those switched on. */
  listed: ReadonlySet<string>;
  enabled: ReadonlySet<string>;
  /** The memory's limits: a file's, a bot's whole memory's, and how much of that is used. */
  caps: { cap(t: Target): number; projectChars(r: ProjectRef): number; project: number };
};

const AUTO: AiPick = { auto: true };
const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b);
export const sameTarget = (a: Target, b: Target) =>
  a.topic === b.topic && a.person === b.person && a.project?.machineId === b.project?.machineId && a.project?.projectId === b.project?.projectId;
const line = (text: string) => `- ${text}`;
const entry = (l: string) => l.replace(/^(- )+/u, "").trimEnd();
const leadPick = (s: ModelSetup): AiPick => ({ model: s.lead, reasoning: "high" });
const words = (p: AiPick): string => ("model" in p ? `${shortName(p.model, speedOf(p))}, ${p.reasoning}` : "Auto");
const read = (state: SetupState, t: Target) => state.files.find((f) => sameTarget(f.target, t))?.text ?? "";
/** The memory every lead starts with, which gets the rules: yours, else each bot's. */
const homes = (state: SetupState): Named[] => (state.you ? [{ target: state.you, name: "Your memory" }] : state.bots);
/** Whether a memory is the viewer's own, or the one person's every lead starts with. */
const yours = (state: SetupState, t: Target) => (state.you !== undefined && sameTarget(coreOf(t), state.you)) || (t.person !== undefined && t.person === state.viewer);
const fitting = (state: SetupState) => fittingSetups(state.offered, (m) => state.listed.has(m));

/** What applying `next` (undefined: turning the setup off) does, and nothing done yet. */
export type Plan = {
  leads?: AiPick;
  agents?: AiPick;
  models: string[];
  /** Each file as it will read. */
  texts: { target: Target; name: string; text: string }[];
  /** The same as items of Recent changes, each with its Undo. */
  items: { target: Target; item: RememberedItem }[];
  conflicts: { id: string; text: string; where: string[]; targets: Target[] }[];
  on: On | undefined;
};

export function planFor(state: SetupState, next: ModelSetup | undefined, replace: readonly string[] = []): Plan {
  const was = state.on;
  const texts: Plan["texts"] = [];
  const items: Plan["items"] = [];
  // What a lead reads now. `on` may name files none reads any more: the one person's own, once a second joined.
  const cores = [...(state.you ? [state.you] : []), ...state.bots.map((b) => b.target)];
  const every = state.files.filter((f) => cores.some((c) => sameTarget(c, coreOf(f.target))));
  const at = (target: Target) => every.find((f) => sameTarget(f.target, target))?.name ?? (target.project ? target.project.projectId : yours(state, target) ? "Your memory" : "Another person's memory");
  const linesAt = (target: Target) => linesOf(texts.find((x) => sameTarget(x.target, target))?.text ?? read(state, target));
  const put = (target: Target, lines: string[]) => {
    const text = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
    const found = texts.find((x) => sameTarget(x.target, target));
    if (found) found.text = text;
    else texts.push({ target, name: at(target), text });
  };
  const item = (target: Target, text: string, forgotten = false) =>
    items.push({
      target,
      item: {
        scope: scopeOf(target),
        ...(target.person === undefined ? {} : { person: target.person }),
        ...(target.topic === undefined ? {} : { topic: target.topic }),
        text,
        ...(forgotten ? { forgotten: true as const } : {}),
      },
    });
  const add = (target: Target, text: string): boolean => {
    const lines = linesAt(target);
    if (lines.some((l) => l.trimEnd() === line(text))) return false;
    const index = target.topic === undefined ? lines.findIndex(isIndexLine) : -1;
    lines.splice(index < 0 ? lines.length : index, 0, line(text));
    put(target, lines);
    item(target, text);
    return true;
  };
  const drop = (target: Target, text: string): boolean => {
    const lines = linesAt(target);
    const i = lines.findIndex((l) => !isIndexLine(l) && entry(l) === text);
    if (i < 0) return false;
    lines.splice(i, 1);
    put(target, lines);
    item(target, text, true);
    return true;
  };

  // The old setup's own lines go first, so none reads as a conflict; one the next setup says too stays where it is.
  // A memory no lead starts with any more gives all of them up: should one again, it gets the rules then (`lateRules`).
  const own = new Set<string>();
  const given: On["given"] = [];
  for (const g of was?.given ?? []) {
    const home = next !== undefined && homes(state).some((h) => sameTarget(h.target, g.target));
    const kept = g.rules.filter((r) => home && next.rules.includes(r) === true && linesAt(g.target).some((l) => entry(l) === r));
    for (const r of g.rules) if (!kept.includes(r)) drop(g.target, r);
    for (const r of kept) own.add(r);
    if (home) given.push({ target: g.target, rules: kept });
  }

  const conflicts: Plan["conflicts"] = [];
  const taken: Taken[] = [];
  if (next === undefined) {
    // A bot deleted since gets nothing back.
    for (const t of was?.taken ?? []) if (!t.target.project || state.bots.some((b) => sameTarget(b.target, coreOf(t.target)))) add(t.target, t.text);
  } else {
    taken.push(...(was?.taken ?? []));
    for (const f of every) {
      for (const l of linesAt(f.target)) {
        const text = entry(l);
        if (isIndexLine(l) || own.has(text) || next.rules.includes(text) || !speaksOfModels(text)) continue;
        const found = conflicts.find((c) => c.text === text);
        if (!found) conflicts.push({ id: "", text, where: [f.name], targets: [f.target] });
        else if (!found.targets.some((t) => sameTarget(t, f.target))) {
          found.where.push(f.name);
          found.targets.push(f.target);
        }
      }
    }
    // The id covers where the line is, so a line that turned up somewhere since the preview is never taken out unseen.
    for (const c of conflicts) c.id = new Bun.CryptoHasher("sha256").update(JSON.stringify([c.text, c.targets])).digest("hex").slice(0, 16);
    const gone = replace.filter((id) => !conflicts.some((c) => c.id === id));
    if (gone.length > 0) throw new ToolError("invalid", "Memory changed since you looked, so nothing was changed.", "Look at the setup again, then confirm.");
    for (const c of conflicts.filter((x) => replace.includes(x.id))) {
      for (const target of c.targets) if (drop(target, c.text)) taken.push({ target, text: c.text });
    }
    for (const h of homes(state)) {
      const added = next.rules.filter((r) => add(h.target, r));
      const g = given.find((x) => sameTarget(x.target, h.target));
      if (g) g.rules.push(...added);
      else given.push({ target: h.target, rules: added });
    }
  }

  const [leadsNow, agentsNow] = [state.picks.leads, state.picks.agents];
  // The picks from before the first setup, unless a person changed one since: then that is what comes back.
  const before = {
    leads: was && same(leadsNow, leadPick(was.setup)) ? was.leads : leadsNow,
    agents: was && !("model" in agentsNow) ? was.agents : agentsNow,
  };
  const target = next === undefined ? before : { leads: leadPick(next), agents: AUTO };
  return {
    ...(same(target.leads, leadsNow) ? {} : { leads: target.leads }),
    ...(same(target.agents, agentsNow) ? {} : { agents: target.agents }),
    models: next === undefined ? [] : setupModels(next).filter((m) => !state.enabled.has(m)),
    texts,
    items,
    conflicts,
    on: next && { setup: next, ...before, given, taken },
  };
}

/** Why the plan's lines don't fit: the first memory they would push past its limit, said as a person reads it. */
export function noRoom(state: SetupState, plan: Pick<Plan, "texts">): string | undefined {
  for (const { target, name, text } of plan.texts) {
    const [len, was, cap] = [charCount(text), charCount(read(state, target)), state.caps.cap(target)];
    const n = (x: number) => x.toLocaleString("en-US");
    if (len > cap && len > was) return `${name} has no room for these rules: it would be ${n(len)} characters, and its limit is ${n(cap)}. Shorten it in Memory, then try again.`;
    if (target.project) {
      const total = state.caps.projectChars(target.project) - was + len;
      if (len > was && total > state.caps.project) return `${name}'s whole memory has no room for these rules: it would be ${n(total)} characters, and its limit is ${n(state.caps.project)}. Shorten it in Memory, then try again.`;
    }
  }
  return undefined;
}

/** A changed line as Recent changes has it. */
export const changeText = (item: RememberedItem) => `${item.forgotten === true ? "Took out" : "Added"}: ${item.text}`;

/**
 * What the lead's memory of bot `r` still gets of the setup that is on: a bot made since, or the bots of a workspace a
 * second person joined. Undefined when it got the rules before, however it reads now, or has no room for them.
 */
export function lateRules(state: SetupState, r: ProjectRef): (Pick<Plan, "texts" | "items"> & { on: On }) | undefined {
  const on = state.on;
  if (on === undefined) return undefined;
  const target = state.you ?? projectTarget(r);
  // A memory that wasn't read is left alone: writing it would lose what it says.
  if (on.given.some((g) => sameTarget(g.target, target)) || !state.files.some((f) => sameTarget(f.target, target))) return undefined;
  const lines = linesOf(read(state, target));
  const rules = on.setup.rules.filter((x) => !lines.some((l) => entry(l) === x));
  const index = lines.findIndex(isIndexLine);
  lines.splice(index < 0 ? lines.length : index, 0, ...rules.map(line));
  const plan = {
    texts: [{ target, name: "", text: `${lines.join("\n")}\n` }],
    items: rules.map((text) => ({ target, item: { scope: scopeOf(target), ...(target.person === undefined ? {} : { person: target.person }), text } })),
  };
  if (noRoom(state, plan) !== undefined) return undefined;
  return { ...plan, on: { ...on, given: [...on.given, { target, rules }] } };
}

const shownModel = (model: string): AiSetupModel => ({ model, name: shortName(model), company: companyOf(model) });
const shown = (s: ModelSetup): AiSetup => ({
  id: s.id,
  companies: [...s.companies],
  lead: shownModel(s.lead),
  agents: s.agents.map(shownModel),
  reviews: s.reviews.map(shownModel),
  reviewed: s.reviewed,
  rules: [...s.rules],
});

const COMPANY: Record<string, string> = { claude: "Claude", openai: "OpenAI", google: "Google" };

/** "Claude, OpenAI and Google". */
const listed = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What no longer matches the setup that is on, each in a short line. */
function drift(state: SetupState, on: On): string[] {
  const s = on.setup;
  const out: string[] = [];
  const [l, a] = [state.picks.leads, state.picks.agents];
  if (!same(l, leadPick(s))) out.push(`Leads now run on ${words(l)}`);
  if ("model" in a) out.push(`Agents are pinned to ${words(a)}`);
  const have = state.connected;
  const gone = s.companies.filter((c) => !have.includes(c)).map((c) => COMPANY[c] ?? c);
  if (gone.length > 0) out.push(`${listed(gone)} ${gone.length === 1 ? "isn't" : "aren't"} connected`);
  const off = setupModels(s).filter((m) => have.includes(companyOf(m)) && !state.enabled.has(m)).map((m) => shortName(m));
  if (off.length > 0) out.push(`${listed(off)} ${off.length === 1 ? "is" : "are"} switched off`);
  const without = homes(state).filter((h) => !on.given.some((g) => sameTarget(g.target, h.target))).map((h) => h.name);
  if (without.length > 0) out.push(`${without.length > 2 ? `${without.length} bots don't` : `${without.join(" and ")} ${without.length === 1 ? "doesn't" : "don't"}`} have its rules yet`);
  return out;
}

/** What the page shows; `canEdit`: whether this person turns one on or off. */
export function setupsView(state: SetupState, canEdit: boolean): AiSetupsGetOutput {
  const { on } = state;
  const latest = on && MODEL_SETUPS.find((s) => s.id === on.setup.id);
  return {
    canEdit,
    setups: fitting(state).map(shown),
    ...(on === undefined ? {} : { on: { setup: shown(on.setup), drift: drift(state, on), ...(latest !== undefined && !same(latest, on.setup) ? { newer: true as const } : {}) } }),
  };
}

/** `page` is where the setups are, as this server's app names it. */
export const setupsAdminRefusal = (page: string) =>
  new ToolError("forbidden", "Only the workspace's owners and admins turn a recommended setup on or off.", `Ask an owner or admin; they do it on ${page}.`);

/** The setup `id` names, one that fits; undefined for null (off). `page` as above. */
export function chosenSetup(state: SetupState, id: string | null, page: string): ModelSetup | undefined {
  if (id === null) {
    if (state.on === undefined) throw new ToolError("invalid", "No recommended setup is on.");
    return undefined;
  }
  const found = fitting(state).find((s) => s.id === id);
  if (!found) throw new ToolError("invalid", "That setup doesn't fit the providers connected now.", `Look at ${page} again for the ones that do.`);
  return found;
}

/** The lines a plan adds, or takes out, by the memory each is in; another person's own only counted. */
function linesBy(state: SetupState, plan: Plan, forgotten: boolean): AiSetupLines[] {
  const mine = new Set<string>();
  const inBots = new Map<string, ProjectRef[]>();
  let hidden = 0;
  for (const { target, item } of plan.items) {
    if ((item.forgotten === true) !== forgotten) continue;
    if (target.project) inBots.set(item.text, [...(inBots.get(item.text) ?? []), target.project]);
    else if (yours(state, target)) mine.add(item.text);
    else hidden += 1;
  }
  const bots = new Map<string, string[]>();
  for (const [text, refs] of inBots) {
    const has = (r: ProjectRef) => refs.some((x) => sameTarget({ project: x }, { project: r }));
    const each = state.bots.every((b) => b.target.project !== undefined && has(b.target.project)) && (state.you === undefined || state.bots.length > 1);
    const names = refs.map((r) => state.bots.find((b) => sameTarget(b.target, { project: r }))?.name ?? r.projectId);
    const where = each ? "each bot's memory" : `${listed([...new Set(names)].map((n) => `${n}'s`))} memory`;
    bots.set(where, [...(bots.get(where) ?? []), text]);
  }
  return [
    ...(mine.size > 0 ? [{ where: "your memory", lines: [...mine] }] : []),
    ...[...bots].map(([where, lines]) => ({ where, lines })),
    ...(hidden > 0 ? [{ where: "another person's memory", lines: [], hidden }] : []),
  ];
}

/** What turning `next` on (undefined: off) would change. */
export function setupPreview(state: SetupState, next: ModelSetup | undefined): AiSetupPreviewOutput {
  const plan = planFor(state, next);
  const why = noRoom(state, plan);
  return {
    ...(next === undefined ? {} : { setup: shown(next) }),
    ...(plan.leads === undefined ? {} : { leads: { from: words(state.picks.leads), to: words(plan.leads) } }),
    ...(plan.agents === undefined ? {} : { agents: { from: words(state.picks.agents), to: words(plan.agents) } }),
    switchedOn: plan.models.map(shownModel),
    adds: linesBy(state, plan, false),
    removes: linesBy(state, plan, true),
    conflicts: plan.conflicts.map(({ id, text, where }) => ({ id, text, where })),
    ownPicks: state.ownPicks,
    ...(why === undefined ? {} : { full: why }),
  };
}

// Settings › AI & models' Recommended setup: `ai_setups_get`, `ai_setup_preview`, `ai_setup_set`. Turning one on
// (shared/model_setups.ts) pins the workspace's Leads pick, puts Agents on Auto, switches its models on and adds its
// rules to the memory the leads start with: the person's own on a one-person workspace, else every bot's, a new bot's
// as it is made. The rules are plain lines of memory from then on; no code reads them. Turning it off takes out the
// lines that still read as it wrote them, puts back the ones a person let it replace, and gives back the picks from
// before where they are still the setup's. The preview and the change come from one plan (`planFor`), so a person sees
// exactly what happens.
import type { AiPick, AiSetup, AiSetupModel, AiSetupPreviewOutput, AiSetupsGetOutput, MemoryChange, ProjectRef, RememberedItem } from "../../shared/contracts.ts";
import { companyOf, shortName, speedOf } from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";
import { fittingSetups, MODEL_SETUPS, type ModelSetup, setupModels, speaksOfModels } from "../../shared/model_setups.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { executors } from "../executor/index.ts";
import { leads } from "../leads/index.ts";
import { changed } from "../memory/calls.ts";
import { putMemoryChange } from "../memory/changes_store.ts";
import { Memory, charCount, isIndexLine, linesOf, projectTarget, scopeOf, type Target, youForLead, youTarget } from "../memory/index.ts";
import { taught } from "../memory/lines.ts";
import { reserveMessageId } from "../memory/tidy_store.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { allModels, modelsOn, switches } from "./models.ts";
import { AI_PAGE, connectedCompanies, picks } from "./picks.ts";
import { administrator } from "./profiles.ts";
import { cachedServed, refreshServed } from "./served.ts";

/** A line a setup took out of a memory, to put back when it is turned off. */
type Taken = { target: Target; text: string };
/** The setup that is on: its words when it was turned on, who did, and what it changed. */
type On = {
  setup: ModelSetup;
  by?: string;
  /** The workspace's picks before it. */
  leads: AiPick;
  agents: AiPick;
  /** Each memory it gave its rules to, and the lines it added there. */
  given: { target: Target; rules: string[] }[];
  taken: Taken[];
};

const AUTO: AiPick = { auto: true };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameTarget = (a: Target, b: Target) =>
  a.topic === b.topic && a.person === b.person && a.project?.machineId === b.project?.machineId && a.project?.projectId === b.project?.projectId;
const line = (text: string) => `- ${text}`;
const entry = (l: string) => l.replace(/^(- )+/u, "").trimEnd();

function current(hub: Hub): On | undefined {
  const row = hub.db.conn.query<{ data: string }, []>("SELECT data FROM model_setup WHERE id = 1").get();
  return row ? (JSON.parse(row.data) as On) : undefined;
}

function save(hub: Hub, on: On | undefined): void {
  if (on === undefined) hub.db.conn.run("DELETE FROM model_setup");
  else hub.db.conn.query("INSERT INTO model_setup (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data").run(JSON.stringify(on));
}

const leadPick = (s: ModelSetup): AiPick => ({ model: s.lead, reasoning: "high" });
const pickOf = (hub: Hub, part: "leads" | "agents"): AiPick => picks(hub).get(undefined, part) ?? AUTO;
const words = (p: AiPick): string => ("model" in p ? `${shortName(p.model, speedOf(p))}, ${p.reasoning}` : "Auto");

/** The bots shown, oldest name first. */
const bots = (hub: Hub) =>
  store(hub)
    .projectsShown()
    .map((p) => ({ target: projectTarget({ machineId: p.machineId, projectId: p.projectId }), name: p.title }))
    .sort((a, b) => a.name.localeCompare(b.name));

/** The memory every lead starts with, which gets the rules: the one person's (or a workspace's with no people), else each bot's. */
function homes(hub: Hub): { target: Target; name: string }[] {
  const you = youTarget(youForLead(hub.db));
  return you ? [{ target: you, name: "Your memory" }] : bots(hub);
}

/** Every file a lead reads its rules from, by the name a person knows it by. */
function files(hub: Hub, memory: Memory): { target: Target; name: string }[] {
  const you = youTarget(youForLead(hub.db));
  return [...(you ? [{ target: you, name: "Your memory" }] : []), ...bots(hub)].flatMap(({ target, name }) => [
    { target, name },
    ...memory.topicsOf(target).map((topic) => ({ target: { ...target, topic }, name: `${name}, ${topic}` })),
  ]);
}

/**
 * The providers a setup may need: `connectedCompanies`, with Claude only once something says it is there. A workspace
 * where no machine has said anything yet counts Claude as connected elsewhere, and would be offered a setup for it.
 */
function connected(hub: Hub) {
  const claude = new ClaudeAccountStore(hub.db);
  const machines = hub.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines").all();
  const said = claude.hubApi() !== undefined || claude.subscriptions().size > 0 || machines.some((m) => executors(hub).cachedRunner(m.machine_id)?.login !== undefined);
  return connectedCompanies(hub).filter((c) => c !== "claude" || said);
}

function fitting(hub: Hub): ModelSetup[] {
  const listed = new Set(allModels(hub, cachedServed(hub)).map((m) => m.id));
  return fittingSetups(connected(hub), (m) => listed.has(m));
}

/** What applying `next` (undefined: turning the setup off) does, and nothing done yet. */
type Plan = {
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

function planFor(hub: Hub, next: ModelSetup | undefined, replace: readonly string[] = []): Plan {
  const memory = Memory.of(hub);
  const was = current(hub);
  const texts: Plan["texts"] = [];
  const items: Plan["items"] = [];
  const every = files(hub, memory);
  const at = (target: Target) => every.find((f) => sameTarget(f.target, target))?.name ?? (target.project ? target.project.projectId : "Your memory");
  const linesAt = (target: Target) => linesOf(texts.find((x) => sameTarget(x.target, target))?.text ?? memory.read(target));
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
  const own = new Set<string>();
  const given: On["given"] = [];
  for (const g of was?.given ?? []) {
    const kept = g.rules.filter((r) => next?.rules.includes(r) === true && linesAt(g.target).some((l) => entry(l) === r));
    for (const r of g.rules) if (!kept.includes(r)) drop(g.target, r);
    for (const r of kept) own.add(r);
    if (next !== undefined) given.push({ target: g.target, rules: kept });
  }

  const conflicts: Plan["conflicts"] = [];
  const taken: Taken[] = [];
  if (next === undefined) {
    // A bot deleted since gets nothing back.
    for (const t of was?.taken ?? []) if (!t.target.project || every.some((f) => sameTarget(f.target, projectTarget(t.target.project!)))) add(t.target, t.text);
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
    for (const h of homes(hub)) {
      const added = next.rules.filter((r) => add(h.target, r));
      const g = given.find((x) => sameTarget(x.target, h.target));
      if (g) g.rules.push(...added);
      else given.push({ target: h.target, rules: added });
    }
  }

  const [leadsNow, agentsNow] = [pickOf(hub, "leads"), pickOf(hub, "agents")];
  // The picks from before the first setup, unless a person changed one since: then that is what comes back.
  const before = {
    leads: was && same(leadsNow, leadPick(was.setup)) ? was.leads : leadsNow,
    agents: was && !("model" in agentsNow) ? was.agents : agentsNow,
  };
  const target = next === undefined ? before : { leads: leadPick(next), agents: AUTO };
  const enabled = modelsOn(hub, cachedServed(hub)).enabled;
  return {
    ...(same(target.leads, leadsNow) ? {} : { leads: target.leads }),
    ...(same(target.agents, agentsNow) ? {} : { agents: target.agents }),
    models: next === undefined ? [] : setupModels(next).filter((m) => !enabled.has(m)),
    texts,
    items,
    conflicts,
    on: next && { setup: next, ...before, given, taken },
  };
}

/** Why the plan's lines don't fit: the first memory they would push past its limit, said as a person reads it. */
function full(memory: Memory, plan: Pick<Plan, "texts">): string | undefined {
  for (const { target, name, text } of plan.texts) {
    const [len, was, cap] = [charCount(text), charCount(memory.read(target)), memory.cap(target)];
    const n = (x: number) => x.toLocaleString("en-US");
    if (len > cap && len > was) return `${name} has no room for these rules: it would be ${n(len)} characters, and its limit is ${n(cap)}. Shorten it in Memory, then try again.`;
    if (target.project) {
      const total = memory.projectChars(target.project) - was + len;
      if (len > was && total > memory.caps.project) return `${name}'s whole memory has no room for these rules: it would be ${n(total)} characters, and its limit is ${n(memory.caps.project)}. Shorten it in Memory, then try again.`;
    }
  }
  return undefined;
}

/** Writes the plan's memory, each line in Recent changes with its Undo, then does `after`: all of it or none. */
function writeMemory(hub: Hub, plan: Pick<Plan, "texts" | "items">, by: { name: string; personId?: string }, after: () => void): void {
  const memory = Memory.of(hub);
  // Cores before topics: writing a topic also keeps its line in its core's index.
  const texts = [...plan.texts].sort((a, b) => Number(a.target.topic !== undefined) - Number(b.target.topic !== undefined));
  const old = texts.map((x) => ({ target: x.target, text: memory.read(x.target) }));
  const done: typeof old = [];
  try {
    for (const [i, x] of texts.entries()) {
      done.push(old[i]!);
      memory.set(x.target, x.text);
    }
    record(hub, plan, by);
    after();
  } catch (error) {
    for (const x of done.reverse()) {
      try {
        memory.set(x.target, x.text);
      } catch {}
    }
    throw error;
  }
}

/** Each line of the plan as a change with its Undo, and `memory.changed` for each file. */
function record(hub: Hub, plan: Pick<Plan, "texts" | "items">, by: { name: string; personId?: string }): void {
  const now = hub.clock.now();
  // A personal line's change hangs on a bot in the store; a workspace with none yet lists it nowhere.
  const anyBot = store(hub).projectsShown()[0];
  for (const { target, item } of plan.items) {
    const r = target.project ?? (anyBot && { machineId: anyBot.machineId, projectId: anyBot.projectId });
    if (target.project && item.forgotten !== true) taught(hub.db, target.project, target.topic, item.text, by.personId, now);
    if (r === undefined) continue;
    const change: MemoryChange = { messageId: reserveMessageId(hub.db), projectRef: r, createdAt: isoMs(now), text: `${item.forgotten === true ? "Took out" : "Added"}: ${item.text}`, remembered: item };
    putMemoryChange(hub.db, change, now, target.person);
  }
  for (const x of plan.texts) changed(hub, x.target.project, x.target.topic, by.name);
}

/**
 * Gives the lead's memory the rules of the setup that is on, once: a bot made since, or the bots of a workspace a
 * second person joined. A memory that got them before is left as it reads now; one with no room is tried again at the
 * lead's next start, and the section says so.
 */
export function giveRules(hub: Hub, r: ProjectRef): void {
  try {
    const on = current(hub);
    if (on === undefined) return;
    const target = youTarget(youForLead(hub.db)) ?? projectTarget(r);
    if (on.given.some((g) => sameTarget(g.target, target))) return;
    const memory = Memory.of(hub);
    const lines = linesOf(memory.read(target));
    const rules = on.setup.rules.filter((x) => !lines.some((l) => entry(l) === x));
    const index = lines.findIndex(isIndexLine);
    lines.splice(index < 0 ? lines.length : index, 0, ...rules.map(line));
    const plan: Pick<Plan, "texts" | "items"> = {
      texts: [{ target, name: "", text: `${lines.join("\n")}\n` }],
      items: rules.map((text) => ({ target, item: { scope: scopeOf(target), ...(target.person === undefined ? {} : { person: target.person }), text } })),
    };
    if (full(memory, plan) !== undefined) return;
    hub.db.transaction(() => {
      writeMemory(hub, plan, { name: "fleetd", ...(on.by === undefined ? {} : { personId: on.by }) }, () =>
        save(hub, { ...on, given: [...on.given, { target, rules }] }),
      );
    });
  } catch (error) {
    console.warn("the model setup's rules were not added:", error);
  }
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
function drift(hub: Hub, on: On): string[] {
  const s = on.setup;
  const out: string[] = [];
  const [l, a] = [pickOf(hub, "leads"), pickOf(hub, "agents")];
  if (!same(l, leadPick(s))) out.push(`Leads now run on ${words(l)}`);
  if ("model" in a) out.push(`Agents are pinned to ${words(a)}`);
  const have = connectedCompanies(hub);
  const gone = s.companies.filter((c) => !have.includes(c)).map((c) => COMPANY[c] ?? c);
  if (gone.length > 0) out.push(`${listed(gone)} ${gone.length === 1 ? "isn't" : "aren't"} connected`);
  const { enabled } = modelsOn(hub, cachedServed(hub));
  const off = setupModels(s).filter((m) => have.includes(companyOf(m)) && !enabled.has(m)).map((m) => shortName(m));
  if (off.length > 0) out.push(`${listed(off)} ${off.length === 1 ? "is" : "are"} switched off`);
  const without = homes(hub).filter((h) => !on.given.some((g) => sameTarget(g.target, h.target))).map((h) => h.name);
  if (without.length > 0) out.push(`${without.length > 2 ? `${without.length} bots don't` : `${without.join(" and ")} ${without.length === 1 ? "doesn't" : "don't"}`} have its rules yet`);
  return out;
}

function view(hub: Hub, caller: Caller): AiSetupsGetOutput {
  const on = current(hub);
  const latest = on && MODEL_SETUPS.find((s) => s.id === on.setup.id);
  return {
    canEdit: administrator(hub, caller),
    setups: fitting(hub).map(shown),
    ...(on === undefined ? {} : { on: { setup: shown(on.setup), drift: drift(hub, on), ...(latest !== undefined && !same(latest, on.setup) ? { newer: true as const } : {}) } }),
  };
}

function requireAdmin(hub: Hub, caller: Caller): void {
  if (administrator(hub, caller)) return;
  throw new ToolError("forbidden", "Only the workspace's owners and admins turn a recommended setup on or off.", `Ask an owner or admin; they do it on ${AI_PAGE}.`);
}

/** The setup `id` names, one that fits; undefined for null (off). */
function chosen(hub: Hub, id: string | null): ModelSetup | undefined {
  if (id === null) {
    if (current(hub) === undefined) throw new ToolError("invalid", "No recommended setup is on.");
    return undefined;
  }
  const found = fitting(hub).find((s) => s.id === id);
  if (!found) throw new ToolError("invalid", "That setup doesn't fit the providers connected now.", `Look at ${AI_PAGE} again for the ones that do.`);
  return found;
}

/** The bots whose own pick wins over the workspace's, so the setup doesn't reach that part of them. */
const ownPicks = (hub: Hub): AiSetupPreviewOutput["ownPicks"] =>
  bots(hub).flatMap(({ target, name }) => {
    const parts = (["leads", "agents"] as const).filter((p) => picks(hub).get(target.project, p) !== undefined);
    return parts.length === 0 ? [] : [{ bot: name, parts }];
  });

function preview(hub: Hub, next: ModelSetup | undefined): AiSetupPreviewOutput {
  const plan = planFor(hub, next);
  const told = (forgotten: boolean) => [...new Set(plan.items.filter((x) => (x.item.forgotten === true) === forgotten).map((x) => x.item.text))];
  const you = youTarget(youForLead(hub.db)) !== undefined;
  const why = full(Memory.of(hub), plan);
  return {
    ...(next === undefined ? {} : { setup: shown(next) }),
    ...(plan.leads === undefined ? {} : { leads: { from: words(pickOf(hub, "leads")), to: words(plan.leads) } }),
    ...(plan.agents === undefined ? {} : { agents: { from: words(pickOf(hub, "agents")), to: words(plan.agents) } }),
    switchedOn: plan.models.map(shownModel),
    memory: you ? "yours" : "bots",
    adds: told(false),
    removes: told(true),
    conflicts: plan.conflicts.map(({ id, text, where }) => ({ id, text, where })),
    ownPicks: ownPicks(hub),
    ...(why === undefined ? {} : { full: why }),
  };
}

export function register(tools: Registry): void {
  tools.add("ai_setups_get", async (hub, caller) => {
    requireRole(caller, "read");
    await refreshServed(hub);
    return view(hub, caller);
  });

  tools.add("ai_setup_preview", async (hub, caller, input) => {
    requireRole(caller, "operate");
    requireAdmin(hub, caller);
    await refreshServed(hub);
    return preview(hub, chosen(hub, input.setup));
  });

  tools.add("ai_setup_set", async (hub, caller, input) => {
    requireRole(caller, "operate");
    requireAdmin(hub, caller);
    await refreshServed(hub);
    const next = chosen(hub, input.setup);
    const plan = planFor(hub, next, input.replace ?? []);
    const why = full(Memory.of(hub), plan);
    if (why !== undefined) throw new ToolError("invalid", why);
    const by = caller.person?.personId;
    hub.db.transaction(() => {
      for (const m of plan.models) switches(hub).set(m, true);
      if (plan.agents !== undefined) picks(hub).set(undefined, "agents", plan.agents);
      if (plan.leads !== undefined) {
        picks(hub).set(undefined, "leads", plan.leads);
        // As a person's own new pin: one Claude refused before is tried again.
        if ("model" in plan.leads) hub.db.conn.query("UPDATE profiles SET refused = NULL WHERE model = ?").run(plan.leads.model);
      }
      save(hub, plan.on && { ...plan.on, ...(by === undefined ? {} : { by }) });
      // Before the leads switch, so the sessions they start read the rules.
      writeMemory(hub, plan, { name: caller.name, ...(by === undefined ? {} : { personId: by }) }, () => {
        if (plan.leads !== undefined) leads(hub).selectionChanged();
      });
    });
    return view(hub, caller);
  });
}

// Settings › AI & models' Recommended setup: `ai_setups_get`, `ai_setup_preview`, `ai_setup_set`. Turning one on
// (shared/model_setups.ts) pins the workspace's Leads pick, puts Agents on Auto, switches its models on and adds its
// rules to the memory the leads start with: the person's own on a one-person workspace, else every bot's, a new bot's
// as it is made. The rules are plain lines of memory from then on; no code reads them. Turning it off takes out the
// lines that still read as it wrote them, puts back the ones a person let it replace, and gives back the picks from
// before where they are still the setup's. What a change does is worked out in setup_plan.ts, for the
// preview and the change alike; this file reads the state for it and writes what it says.
import type { AiPick, MemoryChange, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { RUNNER_ID } from "../../shared/sandbox.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { executors } from "../executor/index.ts";
import { leads } from "../leads/index.ts";
import { changed } from "../memory/calls.ts";
import { putMemoryChange } from "../memory/changes_store.ts";
import { Memory, projectTarget, youForLead, youTarget } from "../memory/index.ts";
import { taught } from "../memory/lines.ts";
import { reserveMessageId } from "../memory/tidy_store.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { allModels, modelsOn, switches } from "./models.ts";
import { AI_PAGE, connectedCompanies, picks } from "./picks.ts";
import { administrator } from "./profiles.ts";
import { cachedServed, refreshServed } from "./served.ts";
import { changeText, chosenSetup, lateRules, noRoom, type On, type Plan, planFor, sameTarget, setupPreview, setupsAdminRefusal, setupsView, type SetupState } from "./setup_plan.ts";

const AUTO: AiPick = { auto: true };

function current(hub: Hub): On | undefined {
  const row = hub.db.conn.query<{ data: string }, []>("SELECT data FROM model_setup WHERE id = 1").get();
  return row ? (JSON.parse(row.data) as On) : undefined;
}

function save(hub: Hub, on: On | undefined): void {
  if (on === undefined) hub.db.conn.run("DELETE FROM model_setup");
  else hub.db.conn.query("INSERT INTO model_setup (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data").run(JSON.stringify(on));
}

/** The bots shown, oldest name first. */
const bots = (hub: Hub) =>
  store(hub)
    .projectsShown()
    .map((p) => ({ target: projectTarget({ machineId: p.machineId, projectId: p.projectId }), name: p.title }))
    .sort((a, b) => a.name.localeCompare(b.name));

/**
 * The providers a setup may need: `connectedCompanies`, with Claude only once something says it is there. A workspace
 * where no machine has said anything yet counts Claude as connected elsewhere, and so does one whose Claude couldn't be
 * asked: neither is offered a setup for it.
 */
function connected(hub: Hub) {
  const claude = new ClaudeAccountStore(hub.db);
  const machines = hub.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines").all();
  const said = claude.hubApi() !== undefined || claude.subscriptions().size > 0 || machines.some((m) => executors(hub).cachedRunner(m.machine_id)?.login === "logged_in");
  return connectedCompanies(hub).filter((c) => c !== "claude" || said);
}

/** All the plan turns on, as the hub has it now, for `caller` to see; `r`'s memory too, which may be a bot that isn't shown. */
function stateOf(hub: Hub, { caller, r }: { caller?: Caller; r?: ProjectRef }): SetupState {
  const memory = Memory.of(hub);
  const on = current(hub);
  const you = youTarget(youForLead(hub.db));
  const shown = bots(hub);
  const files = [...(you ? [{ target: you, name: "Your memory" }] : []), ...shown].flatMap(({ target, name }) => [
    { target, name },
    ...memory.topicsOf(target).map((topic) => ({ target: { ...target, topic }, name: `${name}, ${topic}` })),
  ]);
  for (const { target } of [...(on?.given ?? []), ...(on?.taken ?? []), ...(r ? [{ target: projectTarget(r) }] : [])]) {
    if (!files.some((f) => sameTarget(f.target, target))) files.push({ target, name: target.project?.projectId ?? "Your memory" });
  }
  const pick = (part: "leads" | "agents") => picks(hub).get(undefined, part) ?? AUTO;
  const served = cachedServed(hub);
  return {
    ...(on && { on }),
    ...(you && { you }),
    ...(caller?.person && { viewer: caller.person.personId }),
    bots: shown,
    files: files.map((f) => ({ ...f, text: memory.read(f.target) })),
    picks: { leads: pick("leads"), agents: pick("agents") },
    ownPicks: shown.flatMap(({ target, name }) => {
      const parts = (["leads", "agents"] as const).filter((p) => picks(hub).get(target.project, p) !== undefined);
      return parts.length === 0 ? [] : [{ bot: name, parts }];
    }),
    connected: connectedCompanies(hub),
    offered: connected(hub),
    listed: new Set(allModels(hub, served).map((m) => m.id)),
    enabled: modelsOn(hub, served).enabled,
    caps: { cap: (t) => memory.cap(t), projectChars: (r) => memory.projectChars(r), project: memory.caps.project },
  };
}

/** Writes the plan's memory, each line in Recent changes with its Undo, then does `after`: all of it or none. */
function writeMemory(hub: Hub, plan: Pick<Plan, "texts" | "items" | "on">, by: { name: string; personId?: string }, after: () => void): void {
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
function record(hub: Hub, plan: Pick<Plan, "texts" | "items" | "on">, by: { name: string; personId?: string }): void {
  const now = hub.clock.now();
  // Before the first bot, use the same reserved ref as cloud for personal changes. Undo takes it back unchanged.
  const anyBot = store(hub).projectsShown()[0];
  const personal = anyBot ? { machineId: anyBot.machineId, projectId: anyBot.projectId } : { machineId: RUNNER_ID, projectId: "workspace" };
  for (const { target, item } of plan.items) {
    // Off only restores lines. A switch can also bring back a replaced line as one of its own rules.
    // Both keep the original author and time in memory_lines.
    if (plan.on && target.project && item.forgotten !== true && !plan.on.taken.some((t) => t.text === item.text && sameTarget(t.target, target))) {
      taught(hub.db, target.project, target.topic, item.text, by.personId, now);
    }
    const change: MemoryChange = { messageId: reserveMessageId(hub.db), projectRef: target.project ?? personal, createdAt: isoMs(now), text: changeText(item), remembered: item };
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
    const target = youTarget(youForLead(hub.db)) ?? projectTarget(r);
    // Most leads start here with them, before every memory is read.
    if (on === undefined || on.given.some((g) => sameTarget(g.target, target))) return;
    const late = lateRules(stateOf(hub, { r }), r);
    if (late === undefined) return;
    const by = late.on.by;
    hub.db.transaction(() => writeMemory(hub, late, { name: "fleetd", ...(by === undefined ? {} : { personId: by }) }, () => save(hub, late.on)));
  } catch (error) {
    console.warn("the model setup's rules were not added:", error);
  }
}

const view = (hub: Hub, caller: Caller) => setupsView(stateOf(hub, { caller }), administrator(hub, caller));

function requireAdmin(hub: Hub, caller: Caller): void {
  if (!administrator(hub, caller)) throw setupsAdminRefusal(AI_PAGE);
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
    const state = stateOf(hub, { caller });
    return setupPreview(state, chosenSetup(state, input.setup, AI_PAGE));
  });

  tools.add("ai_setup_set", async (hub, caller, input) => {
    requireRole(caller, "operate");
    requireAdmin(hub, caller);
    await refreshServed(hub);
    const state = stateOf(hub, { caller });
    const plan = planFor(state, chosenSetup(state, input.setup, AI_PAGE), input.replace ?? []);
    const why = noRoom(state, plan);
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

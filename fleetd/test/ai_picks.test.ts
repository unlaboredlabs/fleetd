// Settings › AI's Leads and Agents picks: how a pick resolves (a bot's own > the workspace's > Auto, Auto the
// strongest connected model Claude hasn't refused), what spawn_agent's model and reasoning run on, the tools the apps
// call, the lead's Models text, and the migration from profiles that loses nothing a person set.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { leadModels, leadProfileOf, moveGuides, modelsText, picks, runsOn, SHIPPED_GUIDE, withModels } from "../src/hub/projects/picks.ts";
import { ModelAccountStore } from "../src/hub/model_accounts/index.ts";
import { providerFor } from "../src/hub/model_accounts/providers.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { INSTRUCTIONS } from "../src/hub/prompts/entry.ts";
import { entryOr, prompts } from "../src/hub/prompts/store.ts";
import { modelShown } from "../src/hub/orders/cards.ts";
import { RUNS_ON_GONE } from "../src/hub/claude_accounts/people.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { spawnProfile } from "../src/hub/tasks/ports.ts";
import { resolveRunsOn } from "../src/hub/tasks/resolve.ts";
import { autoModel, capacityAlternatives, catalogOf, closestModel, companyOf, defaultEnabled, enabledOf, hintOf, isModelServed, listed, listModels, modelsGuide, resolvePick, runsOnPick, shortName, testRefusal, testRefusalOf, tierOf, unservedReason, validModelId } from "../src/shared/ai_models.ts";
import { CAP_CODEX, CAP_CLAUDE_MODELS, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN, CAP_PROVIDER_MODELS } from "../src/shared/node_link.ts";
import { fakeNodePort } from "../src/hub/link/node_port.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { cachedServed, invalidateServed, refreshServed, SERVED_FRESH_MS, SERVED_GONE_MS, SERVED_RETRY_MS } from "../src/hub/projects/served.ts";
import { switches } from "../src/hub/projects/models.ts";
import { tasks } from "../src/hub/tasks/index.ts";
import { Workstreams } from "../src/hub/leads/workstreams.ts";
import { ToolError } from "../src/shared/errors.ts";
import type { AiModelsGetOutput, AiPicksGetOutput, AiPicksSetOutput } from "../src/shared/contracts.ts";
import { effortsOf } from "../src/shared/efforts.ts";
import { agyModel } from "../src/node/runner/antigravity_spec.ts";
import { codexModel } from "../src/node/runner/codex_spec.ts";
import { familyOf } from "../src/hub/reviews/second.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

const OWNER = caller("admin", true, { personId: "p-own", name: "Own" });
const MEMBER = caller("operate", true, { personId: "p-mem", name: "Mem" });

/** A hub with an owner and a member; `on`: models switched on in Settings › AI besides the ones that start on. */
function hub(on: readonly string[] = ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
  const t = testHub();
  cleanups.push(t.done);
  t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0), ('p-mem', 'Mem', 'member', 0)");
  for (const m of on) switches(t.hub).set(m, true);
  const tools = new Registry();
  registerAll(tools);
  const call = async <T>(tool: string, input: unknown, who = OWNER): Promise<T> => {
    const out = await tools.call(t.hub, who, tool, input);
    if ("output" in out) return out.output as T;
    throw out.error.kind === "tool" ? out.error.error : new Error(`${out.error.kind}: ${"message" in out.error ? out.error.message : tool}`);
  };
  return { ...t, call };
}

test("the chip catalogue follows enabled models and speeds; presets belong to one person", async () => {
  const t = hub([]);
  const pick = { model: "claude-opus-5-5", effort: "high", speed: "fast" };
  const hard = { name: "hard", ...pick };
  const models = await t.call<{ models: { model: string; speeds: string[] }[] }>("ai_chip_catalog", {});
  expect(models.models.find(row => row.model === pick.model)).toMatchObject({ speeds: ["fast"], efforts: expect.arrayContaining(["high"]) });
  expect(models.models.some(row => row.model === "claude-sonnet-5-5" || row.model === "gpt-6.3-astra")).toBe(false);
  expect(await t.call("ai_preset_add", { ...hard, name: " hard " })).toEqual({ presets: [hard] });
  await expect(t.call("ai_preset_add", hard)).rejects.toThrow("already");
  await expect(t.call("ai_preset_add", { ...hard, speed: "ultrafast" })).rejects.toThrow("ultrafast");
  await expect(t.call("ai_preset_add", { ...hard, name: "  " })).rejects.toThrow("name");
  expect(await t.call("ai_presets_get", {}, MEMBER)).toEqual({ presets: [] });
  await expect(t.call("ai_preset_delete", { name: "hard" }, MEMBER)).rejects.toThrow("don't have");
  const own = { name: "hard", model: pick.model };
  expect(await t.call("ai_preset_add", own, MEMBER)).toEqual({ presets: [own] });
  expect(await t.call("ai_preset_rename", { name: "hard", newName: "deep" })).toEqual({ presets: [{ ...pick, name: "deep" }] });
  expect(await t.call("ai_preset_delete", { name: "deep" })).toEqual({ presets: [] });
  expect(await t.call("ai_presets_get", {}, MEMBER)).toEqual({ presets: [own] });
});

test("a bot's own pick wins over the workspace's, which wins over Auto", () => {
  const sonnet = { model: "claude-sonnet-5-5", reasoning: "medium" as const };
  const opus = { model: "claude-opus-5-5", reasoning: "max" as const };
  expect(resolvePick(sonnet, opus)).toEqual(sonnet);
  expect(resolvePick(undefined, opus)).toEqual(opus);
  expect(resolvePick(undefined, undefined)).toEqual({ auto: true });
  // A level the model doesn't take runs at the nearest below it.
  expect(runsOnPick({ model: "claude-haiku-5-5", reasoning: "max" }, ["claude"])).toEqual({
    model: "claude-haiku-5-5",
    fast: false,
    effort: effortsOf("claude-haiku-5-5").at(-1)!,
  });
});

test("Auto runs the newest top model of the first connected company that Claude hasn't refused, never a fast mode", () => {
  expect(autoModel(["claude", "google"])).toMatchObject({ model: "claude-opus-5-5", fast: false });
  expect(autoModel(["openai", "google"])).toMatchObject({ model: "gemini-4-neon" });
  // OpenAI's newest top model is GPT-6.3 Astra: Auto never runs the older GPT-6.2 Sol, which the catalog ranks above it.
  expect(autoModel(["openai"])).toMatchObject({ model: "gpt-6.3-astra", fast: false });
  expect(autoModel(["openai"], new Map(), undefined, new Set(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra"]))).toMatchObject({ model: "gpt-6.3-astra" });
  // Only Sol switched on: Sol, as the person chose.
  expect(autoModel(["openai"], new Map(), undefined, new Set(["gpt-6.2-sol"]))).toMatchObject({ model: "gpt-6.2-sol" });
  expect(autoModel(["claude"], new Map([["claude-opus-5-5", "not on this plan"]]))).toMatchObject({ model: "claude-fable-5-2" });
  // Only models switched on, when they are given; none of a company on: its strongest still.
  const on = new Set(["claude-opus-5-5", "claude-fable-5-2", "gemini-4-neon"]);
  expect(autoModel(["claude"], new Map([["claude-opus-5-5", "not on this plan"]]), undefined, on)).toMatchObject({ model: "claude-fable-5-2" });
  expect(autoModel(["openai", "google"], new Map(), undefined, on)).toMatchObject({ model: "gemini-4-neon" });
  expect(autoModel(["openai"], new Map(), undefined, on)).toMatchObject({ model: "gpt-6.3-astra" });
  expect(autoModel([])).toEqual({ model: "claude-opus-5-5", fast: false, effort: "high" });
});

test("a Gemini model without a family word of its own is strong with no hint: the 'mini' in 'gemini' isn't a mini", () => {
  expect([tierOf("gemini-4-carbon"), hintOf("gemini-4-carbon")]).toEqual(["strong", undefined]);
  expect([tierOf("gemini-5-ultra"), hintOf("gemini-5-ultra")]).toEqual(["strong", undefined]);
  expect([tierOf("gpt-6-mini"), hintOf("gpt-6-mini")]).toEqual(["fastest", "fastest, cheapest"]);
  expect(tierOf("gpt-6-luna")).toBe("fastest");
});

test("the model list is every model of the connected companies, each with its own levels, short name, hint and refusal", () => {
  const models = listModels(["claude"], new Map([["claude-haiku-5-5", "not on this plan"]]));
  expect(models.map((m) => m.name)).toEqual(["Opus 5.5", "Fable 5.2", "Sonnet 5.5", "Haiku 5.5"]);
  expect(models.find((m) => m.id === "claude-opus-5-5")?.hint).toBe("best for UI and taste");
  // Only the ones switched on, when given.
  expect(listModels(["claude"], new Map(), undefined, new Set(["claude-sonnet-5-5", "claude-opus-5-5+fast"])).map((m) => m.name)).toEqual(["Sonnet 5.5"]);
  for (const m of models) expect(m.efforts).toEqual(effortsOf(m.id));
  expect(models.find((m) => m.id === "claude-haiku-5-5")?.refused).toBe("not on this plan");
  expect([shortName("claude-opus-5-5", true), shortName("openai/gpt-7"), shortName("claude-opus-5")]).toEqual(["Opus 5.5 Fast", "GPT-7", "Opus 5"]);
});

test("capacity alternatives prefer the other pick, then another provider's strongest enabled model at the same effort", () => {
  const current = { model: "gpt-6.3-astra", effort: "high" as const };
  const other = { model: "claude-sonnet-5-5", effort: "medium" as const, fast: false };
  const models = listModels(["claude", "openai"]);
  expect(capacityAlternatives(current, other, models)[0]).toEqual({ ...other, effort: "high" });
  const left = models.map(model => model.id === other.model ? { ...model, refused: "unavailable" } : model);
  expect(capacityAlternatives(current, other, left)[0]?.model).toBe("claude-opus-5-5");
  expect(capacityAlternatives(current, other, left.map(model => model.company === "claude" ? { ...model, efforts: ["medium" as const] } : model))).toEqual([]);
});

test("spawn_agent's model and reasoning: the pick when absent or for a review, else what the lead named, if offered", () => {
  const agents = { model: "claude-opus-5-5", fast: false, effort: "high" as const };
  const offered = listModels(["claude", "openai"], new Map([["claude-haiku-5-5", "not on this plan"]]));
  const write = { kind: "write" as const };
  expect(resolveRunsOn(write, agents, offered)).toBe(agents);
  expect(resolveRunsOn({ kind: "review", model: "claude-sonnet-5-5", reasoning: "low" }, agents, offered)).toBe(agents);
  expect(resolveRunsOn({ ...write, reasoning: "max" }, agents, offered)).toEqual({ ...agents, effort: "max" });
  expect(resolveRunsOn({ ...write, model: "claude-sonnet-5-5" }, agents, offered)).toEqual({ model: "claude-sonnet-5-5", fast: false, effort: "high" });
  expect(resolveRunsOn({ ...write, model: "claude-sonnet-5-5", reasoning: "low" }, agents, offered).effort).toBe("low");
  expect(resolveRunsOn({ ...write, model: "openai/gpt-7" }, agents, offered).model).toBe("openai/gpt-7");
  expect(() => resolveRunsOn({ ...write, model: "claude-opus-9" }, agents, offered)).toThrow(/^claude-opus-9 is not a model fleetd knows; it offers `claude-opus-5-5`, /);
  expect(() => resolveRunsOn({ ...write, model: "gemini-4-neon" }, agents, offered)).toThrow(/^Gemini 4 Neon is not among the models this workspace offers/);
  expect(() => resolveRunsOn({ ...write, model: "antigravity/gemini-5" }, agents, offered)).toThrow(/not a model fleetd knows|not among/);
  expect(() => resolveRunsOn({ ...write, model: "claude-haiku-5-5" }, agents, offered)).toThrow("Claude refused Haiku 5.5: not on this plan");
});

test("a spawn runs on a profile of its model and level: an existing one, else one made for it; an old lead's profile still runs", () => {
  const t = hub();
  // With nothing connected but the machines' own Claude login, Auto is Opus 5.5 at high: the shipped default profile.
  expect(spawnProfile(t.hub, PROJECT, { kind: "write" })).toBe("high");
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", reasoning: "medium" })).toBe("medium");
  const made = spawnProfile(t.hub, PROJECT, { kind: "write", model: "claude-sonnet-5-5", reasoning: "low" });
  expect(made).toBe("claude-sonnet-5-5-low");
  expect(profiles(t.hub).chosen(made)).toMatchObject({ model: "claude-sonnet-5-5", effort: "low", fast: false });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", model: "claude-sonnet-5-5", reasoning: "low" })).toBe(made);
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", profile: "medium" })).toBe("medium");
  // A bot pinned to Sonnet runs its reviews there too, whatever the lead named.
  picks(t.hub).set(PROJECT, "agents", { model: "claude-sonnet-5-5", reasoning: "low" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "review", model: "claude-opus-5-5" })).toBe(made);
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "write", model: "gpt-6.2-sol" })).toThrow(/not among the models this workspace offers/);
});

test("ai_picks_set: the workspace's by an owner or admin, a bot's own over it, null back to following it", async () => {
  const t = hub();
  const bot = { machineId: PROJECT.machineId, projectId: PROJECT.projectId };
  const fresh = await t.call<AiPicksGetOutput>("ai_picks_get", bot);
  expect(fresh).toMatchObject({ leads: { auto: true }, agents: { auto: true }, bot: {}, autoLead: { model: "claude-opus-5-5" } });
  expect(fresh.models.map((m) => m.company)).toContain("claude");

  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "medium" } }, MEMBER)).rejects.toThrow(
    /Only the workspace's owners and admins/,
  );
  const ws = await t.call<AiPicksSetOutput>("ai_picks_set", { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "max" } });
  // Sonnet's highest level, as the model takes no higher.
  expect(ws.agents).toEqual({ model: "claude-sonnet-5-5", reasoning: effortsOf("claude-sonnet-5-5").at(-1)! });
  expect(ws.next).toMatch(/^New agents run on Sonnet 5\.5, \w+ reasoning in every bot without its own pick/);
  expect(picks(t.hub).resolved(PROJECT, "agents")).toEqual(ws.agents);

  const own = await t.call<AiPicksSetOutput>("ai_picks_set", { ...bot, part: "agents", pick: { model: "claude-haiku-5-5", reasoning: "low" } });
  expect(own.bot).toEqual({ agents: { model: "claude-haiku-5-5", reasoning: "low" } });
  expect(picks(t.hub).resolved(PROJECT, "agents")).toEqual({ model: "claude-haiku-5-5", reasoning: "low" });
  // Another bot follows the workspace's.
  expect(picks(t.hub).resolved({ machineId: "lab-a", projectId: "other" }, "agents")).toEqual(ws.agents);

  const back = await t.call<AiPicksSetOutput>("ai_picks_set", { ...bot, part: "agents", pick: null });
  expect(back.bot).toEqual({});
  expect(picks(t.hub).resolved(PROJECT, "agents")).toEqual(ws.agents);
  await t.call("ai_picks_set", { part: "agents", pick: { auto: true } });
  expect(picks(t.hub).resolved(PROJECT, "agents")).toEqual({ auto: true });

  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-opus-9", reasoning: "high" } })).rejects.toThrow(/not a model fleetd offers/);
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-haiku-5-5", fast: true, reasoning: "high" } })).rejects.toThrow(
    /Haiku 5\.5 has no Fast speed/,
  );
  await expect(t.call("ai_picks_get", { machineId: "lab-a", projectId: "nope" })).rejects.toThrow();
});

test("every pick set or dropped tells every device, a bot's with its bot", async () => {
  const t = hub();
  const changed = () =>
    events(t.hub)
      .page(0)
      .events.filter((e) => e.type === "ai_picks.changed")
      .map((e) => [e.projectId ?? "", (e.data as { part: string }).part]);
  await t.call("ai_picks_set", { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "high" } });
  await t.call("ai_picks_set", { ...PROJECT, part: "leads", pick: { model: "claude-haiku-5-5", reasoning: "low" } });
  await t.call("ai_picks_set", { ...PROJECT, part: "leads", pick: null });
  // An older app's Lead runs on pins Leads, and says so too.
  await t.call("profile_create", { name: "lead-x", model: "claude-sonnet-5-5", effort: "medium", lead: true });
  expect(changed()).toEqual([
    ["", "agents"],
    [PROJECT.projectId, "leads"],
    [PROJECT.projectId, "leads"],
    ["", "leads"],
  ]);
});

test("an agent row shows its model's short name: the one it reports, else its profile's, with its speed", () => {
  const runs: Record<string, { model: string; fast: boolean; ultrafast?: boolean }> = {
    quick: { model: "claude-opus-5-5", fast: true },
    sol: { model: "openai/gpt-6.2-sol", fast: false },
    zip: { model: "gpt-6.2-sol", fast: false, ultrafast: true },
  };
  const look = { thread: () => undefined, live: () => undefined, leadProfile: () => undefined, profileRuns: (n: string) => runs[n] };
  expect(modelShown("claude-sonnet-5-5", undefined, look)).toEqual({ modelName: "Sonnet 5.5" });
  // Not started yet: its profile's model.
  expect(modelShown(undefined, "quick", look)).toEqual({ modelName: "Opus 5.5 Fast", fast: true });
  expect(modelShown("claude-opus-5-5", "quick", look)).toEqual({ modelName: "Opus 5.5 Fast", fast: true });
  // Reporting another model than its profile's: that one, not fast.
  expect(modelShown("claude-fable-5-1", "quick", look)).toEqual({ modelName: "Fable 5.1" });
  expect(modelShown("gpt-6.2-sol", "sol", look)).toEqual({ modelName: "GPT-6.2 Sol" });
  expect(modelShown("openai/gpt-6.2-sol", "zip", look)).toEqual({ modelName: "GPT-6.2 Sol Ultrafast", ultrafast: true });
  expect(modelShown(undefined, undefined, look)).toEqual({});
  // An older hub's lookups know no profile's model.
  expect(modelShown(undefined, "quick", { ...look, profileRuns: undefined })).toEqual({});
});

test("an app from before Settings › AI shows the profiles leads and agents run on, and its edits move what runs", async () => {
  const t = hub();
  type Row = { id: number; name: string; model: string; default: boolean; lead?: boolean };
  const list = async () => (await t.call<{ profiles: Row[] }>("profiles_list", {})).profiles;
  const marked = async () => {
    const rows = await list();
    return { lead: rows.find((p) => p.lead)?.name, default: rows.find((p) => p.default)?.name };
  };
  const shipped = (await list()).find((p) => p.default)!;
  // Under Auto: the shipped default, for both.
  expect(await marked()).toEqual({ lead: shipped.name, default: shipped.name });

  // Lead runs on, picked in the old app: Leads is pinned, and the picker stays on it.
  await t.call("profile_create", { name: "lead-x", model: "claude-sonnet-5-5", effort: "medium", lead: true });
  expect(picks(t.hub).get(undefined, "leads")).toEqual({ model: "claude-sonnet-5-5", reasoning: "medium" });
  expect(await marked()).toEqual({ lead: "lead-x", default: shipped.name });
  // A Leads pin from the new app (or the migration) shows there too.
  picks(t.hub).set(undefined, "leads", { model: "claude-haiku-5-5", reasoning: "low" });
  const lead = (await marked()).lead!;
  expect((await list()).find((p) => p.name === lead)?.model).toBe("claude-haiku-5-5");

  // The default's model edited: agents run on the new model, and the default still reads as what runs.
  await t.call("profile_update", { id: shipped.id, model: "claude-sonnet-5-5" });
  expect(picks(t.hub).get(undefined, "agents")).toEqual({ model: "claude-sonnet-5-5", reasoning: "high" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write" })).toBe(shipped.name);
  expect(await marked()).toEqual({ lead, default: shipped.name });
  // A bot's own pin on the edited profile moves with it; one on another model stays.
  picks(t.hub).set(PROJECT, "agents", { model: "claude-sonnet-5-5", reasoning: "high" });
  picks(t.hub).set({ machineId: "lab-a", projectId: "other" }, "agents", { model: "claude-haiku-5-5", reasoning: "low" });
  await t.call("profile_update", { id: shipped.id, effort: "max" });
  expect(picks(t.hub).get(PROJECT, "agents")).toMatchObject({ model: "claude-sonnet-5-5" });
  expect(picks(t.hub).get(PROJECT, "agents")).not.toEqual({ model: "claude-sonnet-5-5", reasoning: "high" });
  expect(picks(t.hub).get({ machineId: "lab-a", projectId: "other" }, "agents")).toEqual({ model: "claude-haiku-5-5", reasoning: "low" });
  // A rename moves nothing.
  const before = picks(t.hub).get(undefined, "agents");
  await t.call("profile_update", { id: shipped.id, name: "main" });
  expect(picks(t.hub).get(undefined, "agents")).toEqual(before);
  expect((await marked()).default).toBe("main");
});

test("the lead's Models text: under Auto each connected model and what it is for, under a pin separate reviewer choices", () => {
  const offered = listModels(["claude"]);
  const auto = modelsText({ auto: true }, autoModel(["claude"]), offered);
  expect(auto).toContain("This bot's agents are on Auto");
  expect(auto).toContain("- `claude-opus-5-5` (Opus 5.5): the strongest: design, architecture");
  expect(auto).toContain("- `claude-sonnet-5-5` (Sonnet 5.5): fast: small, clear changes");
  expect(auto).not.toContain("Opus 5.5 Fast");
  expect(auto).not.toContain("gemini");
  const pin = modelsText({ model: "claude-sonnet-5-5", reasoning: "medium" }, { model: "claude-sonnet-5-5", fast: false, effort: "medium" }, offered);
  expect(pin).toStartWith("A person pinned this bot's agents to Sonnet 5.5, medium reasoning");
  expect(pin).toContain("Available review choices:");
  expect(pin).toContain("claude-opus-5-5");
});

test("Which profile for what moves to Instructions under Models, once, after what was there; the shipped one doesn't", () => {
  expect(withModels(undefined, "a\n")).toBe("## Models\na\n");
  expect(withModels("Be terse.\n\n", "a")).toBe("Be terse.\n\n## Models\na\n");

  const t = hub();
  const conn = t.hub.db.conn;
  const e = entryOr(INSTRUCTIONS);
  prompts(t.hub.db).save(e, "global", undefined, "Be terse.\n");
  conn.run("DELETE FROM profile_guide");
  conn.run("INSERT INTO profile_guide (id, guide) VALUES (1, 'sonnet: renames and doc fixes.')");
  conn.run("INSERT INTO project_settings (machine_id, project_id, profile_guide) VALUES (?, ?, 'opus for anything in billing/.')", [
    PROJECT.machineId,
    PROJECT.projectId,
  ]);
  expect(moveGuides(t.hub)).toBe(2);
  expect(moveGuides(t.hub)).toBe(0);
  const p = prompts(t.hub.db);
  expect(p.overrideOf(e)?.text).toBe("Be terse.\n\n## Models\nsonnet: renames and doc fixes.\n");
  expect(p.overrideOf(e, PROJECT)?.text).toBe("## Models\nopus for anything in billing/.\n");
  expect(p.current(PROJECT).instructions.map((i) => i.scope)).toEqual(["global", "project"]);
  expect(conn.query("SELECT 1 FROM profile_guide").get()).toBeNull();

  const shipped = hub();
  shipped.hub.db.conn.run("UPDATE profile_guide SET guide = ? WHERE id = 1", [SHIPPED_GUIDE]);
  expect(moveGuides(shipped.hub)).toBe(0);
  expect(prompts(shipped.hub.db).overrideOf(e)).toBeUndefined();
  expect(shipped.hub.db.conn.query("SELECT 1 FROM profile_guide").get()).toBeNull();
});

const AT = MIGRATIONS.findIndex((m) => m.name.endsWith("_ai_picks"));

/** A hub's database just before the picks, its two shipped profiles seeded. */
function beforePicks(): Database {
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, AT));
  return conn;
}

const rows = (conn: Database) =>
  conn
    .query<{ machine_id: string; project_id: string; part: string; model: string; fast: number; effort: string }, []>(
      "SELECT machine_id, project_id, part, model, fast, effort FROM ai_picks ORDER BY machine_id, project_id, part",
    )
    .all()
    .map((r) => `${r.machine_id || "workspace"}/${r.project_id || "-"} ${r.part}: ${r.model}${r.fast ? " fast" : ""} ${r.effort}`);

test("the migration: a fresh hub is Auto everywhere, and its shipped guide is the one not moved", () => {
  expect(AT).toBeGreaterThan(0);
  const conn = beforePicks();
  expect(conn.query<{ guide: string }, []>("SELECT guide FROM profile_guide WHERE id = 1").get()?.guide).toBe(SHIPPED_GUIDE);
  migrate(conn, MIGRATIONS);
  expect(rows(conn)).toEqual([]);
});

test("the migration keeps what a person set: lead profiles as Leads pins, a changed default as Agents, a bot's one allowed profile", () => {
  const conn = beforePicks();
  const at = "2026-12-01T00:00:00Z";
  conn.run(
    `INSERT INTO profiles (name, model, effort, fast, set_at) VALUES
       ('deep', 'claude-opus-5-5', 'max', 0, ?1), ('quick', 'claude-haiku-5-5', 'low', 0, ?1),
       ('sonnet', 'claude-sonnet-5-5', 'high', 0, ?1), ('rush', 'claude-opus-5-5', 'high', 1, ?1)`,
    [at],
  );
  const id = (name: string) => conn.query<{ id: number }, [string]>("SELECT id FROM profiles WHERE name = ?").get(name)!.id;
  conn.run("UPDATE profiles SET is_default = (name = 'deep')");
  conn.run("UPDATE profiles SET is_lead = (name = 'rush')");
  conn.run(
    `INSERT INTO project_settings (machine_id, project_id, lead_profile) VALUES
       ('devbox', 'shop', ?1), ('devbox', 'blog', ?2), ('devbox', 'docs', NULL), ('devbox', 'wiki', NULL)`,
    [id("sonnet"), id("rush")],
  );
  conn.run("DELETE FROM project_profiles");
  conn.run(
    `INSERT INTO project_profiles (machine_id, project_id, profile_id) VALUES
       ('devbox', 'docs', ?1), ('devbox', 'docs', ?2),
       ('devbox', 'wiki', ?1), ('devbox', 'wiki', ?2), ('devbox', 'wiki', ?3),
       ('devbox', 'shop', ?1)`,
    [id("deep"), id("quick"), id("sonnet")],
  );
  conn.run("INSERT INTO claude_choices (person_id, choice) VALUES ('p-1', 'hub')");
  conn.run("INSERT INTO model_choices (provider, person_id, choice) VALUES ('google', 'p-1', 'hub')");
  migrate(conn, MIGRATIONS);

  expect(rows(conn)).toEqual([
    "workspace/- agents: claude-opus-5-5 max",
    "workspace/- leads: claude-opus-5-5 fast high",
    // docs allowed one profile besides the default; wiki two, so it follows the workspace's.
    "devbox/docs agents: claude-haiku-5-5 low",
    // shop's own lead profile; blog's was the workspace's, so it follows it.
    "devbox/shop leads: claude-sonnet-5-5 high",
  ]);
  const tables = conn.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  expect(tables).not.toContain("project_profiles");
  expect(conn.query("SELECT 1 FROM claude_choices UNION ALL SELECT 1 FROM model_choices").all()).toEqual([]);
  expect(conn.query("SELECT 1 FROM project_settings WHERE lead_profile IS NOT NULL").all()).toEqual([]);
  expect(conn.query("SELECT 1 FROM profiles WHERE is_lead = 1").all()).toEqual([]);
});

test("the migration: a changed default with no lead mark pins Leads too, as leads ran on it", () => {
  const conn = beforePicks();
  conn.run("UPDATE profiles SET is_default = (name = 'medium')");
  migrate(conn, MIGRATIONS);
  expect(rows(conn)).toEqual(["workspace/- agents: claude-opus-5-5 medium", "workspace/- leads: claude-opus-5-5 medium"]);
});

test("modelsGuide extracts the Models section from global and bot instructions and ignores code fences", () => {
  expect(modelsGuide([])).toBeUndefined();
  expect(modelsGuide(["Be terse.\n\n## Style\nPlain words."])).toBeUndefined();
  expect(modelsGuide(["```\n## Models\nnot a heading\n```"])).toBeUndefined();
  expect(
    modelsGuide([
      "Be terse.\n\n## Models\nOpus for UI, Neon for backend.\n\n## Tone\nShort.",
      "## Models\nSonnet for doc fixes.",
    ]),
  ).toBe("Opus for UI, Neon for backend.\n\nSonnet for doc fixes.");
});

test("when a bot has a Models guide and >1 selectable model, omitting model on write/read is refused with the guide quoted; reviews and pinned bots keep using the default", () => {
  const agents = { model: "claude-opus-5-5", fast: false, effort: "high" as const };
  const offered = listModels(["claude", "google"]);
  const guide = "Use claude-opus-5-5 for UI and gemini-4-neon for backend.";

  // Pure resolveRunsOn: write/read without model refused, quoting the guide and offered models.
  let err: unknown;
  try {
    resolveRunsOn({ kind: "write" }, agents, offered, guide);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ToolError);
  expect((err as ToolError).code).toBe("invalid");
  expect((err as ToolError).message).toContain(guide);
  expect((err as ToolError).message).toContain("`claude-opus-5-5`");
  expect((err as ToolError).message).toContain("`gemini-4-neon`");
  expect((err as ToolError).fix).toContain("spawn_agent");
  expect(() => resolveRunsOn({ kind: "read" }, agents, offered, guide)).toThrow(ToolError);
  expect(() => resolveRunsOn({ kind: "write", reasoning: "medium" }, agents, offered, guide)).toThrow(ToolError);
  // Naming a model succeeds, reviews keep using the default, and a single selectable model keeps defaulting.
  expect(resolveRunsOn({ kind: "write", model: "gemini-4-neon" }, agents, offered, guide)).toMatchObject({ model: "gemini-4-neon" });
  expect(resolveRunsOn({ kind: "review" }, agents, offered, guide)).toBe(agents);
  expect(resolveRunsOn({ kind: "write" }, agents, [offered[0]!], guide)).toBe(agents);
  expect(resolveRunsOn({ kind: "write" }, agents, offered, undefined)).toBe(agents);

  // Hub integration: Instructions ## Models enforces explicit model under Auto, not when Agents is pinned.
  const t = hub();
  const e = entryOr(INSTRUCTIONS);
  prompts(t.hub.db).save(e, "project", PROJECT, withModels(undefined, guide));
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "write" })).toThrow(guide);
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "write", reasoning: "medium" })).toThrow(guide);
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", model: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5-high");
  expect(spawnProfile(t.hub, PROJECT, { kind: "review" })).toBe("high");
  expect(leadModels(t.hub, PROJECT)).toContain("pass `model`");
  expect(leadModels(t.hub, PROJECT)).not.toContain("Leave both out");
  // Pinning the bot's Agents pick lets leads omit model again.
  picks(t.hub).set(PROJECT, "agents", { model: "claude-sonnet-5-5", reasoning: "medium" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write" })).toBe("claude-sonnet-5-5-medium");
});

test("an older app's Runs on choice changes nothing and says what replaced it", async () => {
  const t = hub();
  for (const [tool, input] of [
    ["claude_choice_set", { choice: "hub_api" }],
    ["model_choice_set", { provider: "google", choice: "subscription" }],
    ["model_choice_set", { provider: "openai" }],
  ] as const) {
    expect((await t.call<{ next?: string }>(tool, input, MEMBER)).next).toBe(RUNS_ON_GONE);
  }
  expect(t.hub.db.conn.query("SELECT 1 FROM claude_choices UNION ALL SELECT 1 FROM model_choices").all()).toEqual([]);
});

test("served model filtering matches proxy level suffixes and dated snapshots, drops unserved models, and refuses them at spawn", () => {
  const proxyGoogle = new Set([
    "gemini-4-neon-high",
    "gemini-4-neon-low",
    "gemini-4-hydrogen-high",
    "gemini-4-carbon-high",
    "gemini-pro-orchestrator-argon",
    "gemini-3.8-flash-tiered",
  ]);
  expect(isModelServed("google", "gemini-4-neon", proxyGoogle)).toBe(true);
  expect(isModelServed("google", "gemini-4-hydrogen", proxyGoogle)).toBe(true);
  expect(isModelServed("google", "antigravity/gemini-4-carbon", proxyGoogle)).toBe(true);
  expect(isModelServed("google", "gemini-4-argon", proxyGoogle)).toBe(false);
  expect(isModelServed("google", "gemini-3.8-flash", proxyGoogle)).toBe(false);
  expect(isModelServed("claude", "claude-haiku-5-5", new Set(["claude-haiku-5-5-20261101"]))).toBe(true);
  expect(isModelServed("claude", "claude-fable-5-1", new Set(["claude-fable-5-2"]))).toBe(false);
  expect(isModelServed("openai", "gpt-6.2-sol", new Set(["gpt-6.2-sol-2026-11-01"]))).toBe(true);
  expect(isModelServed("openai", "gpt-6.2-astra", new Set(["gpt-6.2-sol"]))).toBe(false);

  const served = { google: proxyGoogle };
  const offered = listModels(["claude", "google"], new Map(), served);
  // fleetd's own models the live list serves; none it doesn't, and none of the live list's own.
  expect(offered.filter((m) => m.company === "google").map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(autoModel(["google"], new Map(), { google: new Set(["gemini-4-hydrogen-high"]) })).toMatchObject({ model: "gemini-4-hydrogen" });
  expect(unservedReason("gemini-4-argon", served)).toBe("Gemini 4 Argon is not served by this workspace's Gemini endpoint");

  const agents = { model: "claude-opus-5-5", fast: false, effort: "high" as const };
  expect(() => resolveRunsOn({ kind: "write", model: "gemini-4-argon" }, agents, offered, undefined, served)).toThrow(
    /Gemini 4 Argon is not served by this workspace's Gemini endpoint; it offers .*`gemini-4-neon`/,
  );
  expect(() => resolveRunsOn({ kind: "write", model: "antigravity/gemini-4-argon" }, agents, offered, undefined, served)).toThrow(
    /Gemini 4 Argon is not served by this workspace's Gemini endpoint/,
  );
  expect(resolveRunsOn({ kind: "write", model: "antigravity/gemini-4-carbon" }, agents, offered, undefined, served)).toMatchObject({
    model: "antigravity/gemini-4-carbon",
  });
  // A bot pinned to an unserved model is refused even when spawn_agent omits `model` or spawns a review.
  const pinnedArgon = { model: "gemini-4-argon", fast: false, effort: "high" as const };
  expect(() => resolveRunsOn({ kind: "write" }, pinnedArgon, offered, undefined, served)).toThrow(
    /Gemini 4 Argon is not served by this workspace's Gemini endpoint/,
  );
  expect(() => resolveRunsOn({ kind: "review" }, pinnedArgon, offered, undefined, served)).toThrow(
    /Gemini 4 Argon is not served by this workspace's Gemini endpoint/,
  );
});

test("Settings › AI lists only fleetd's own current models: a live list hides the ones it doesn't serve and never adds a row", () => {
  // A workspace proxy's live lists: aliases (reversed, routed), effort copies, internal variants, old generations.
  const live = {
    claude: [
      "claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5", "claude-opus-4-8",
      "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-1-20250805", "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5",
      "claude-fable-5-dd-dereit-hsalf-8.3-inimeg", "claude-fable-5-dd-hgih-noen-4-inimeg", "claude-fable-5-dd-5-5-supo-edualc/rebyc",
      "claude-sonnet-5-5", "claude-sonnet-5-5-high", "claude-sonnet-4-6", "claude-3-7-sonnet-20250219", "claude-haiku-4-5-20251001",
    ],
    google: [
      "gemini-4-neon", "gemini-4-neon-high", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-argon", "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-tiered", "gemini-4-hydrogen-sonar", "gemini-4-carbon-medium", "gemini-3.8-flash", "gemini-3-flash", "gemini-embedding-2",
    ],
    openai: ["gpt-6.2-sol-2026-11-01", "gpt-6.1-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-5.6-luna", "gpt-6.2-realtime", "gpt-image-2"],
  };
  const names = (company: "claude" | "google" | "openai") => catalogOf(company, live[company]).map((m) => m.name);
  expect(names("claude")).toEqual(["Opus 5.5", "Fable 5.2", "Sonnet 5.5"]);
  expect(names("google")).toEqual(["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen"]);
  expect(names("openai")).toEqual(["GPT-6.2 Sol", "GPT-6.3 Astra", "GPT-6.1 Terra"]);
  // With no live list, fleetd's own current models, no fast mode and no older generation.
  expect(catalogOf("claude").map((m) => m.name)).toEqual(["Opus 5.5", "Fable 5.2", "Sonnet 5.5", "Haiku 5.5"]);
  expect(catalogOf("google").map((m) => m.name)).toEqual(["Gemini 4 Neon", "Gemini 4 Argon", "Gemini 4 Carbon", "Gemini 4 Hydrogen"]);
  expect(catalogOf("openai").map((m) => m.name)).toEqual(["GPT-6.2 Sol", "GPT-6.3 Astra", "GPT-6.1 Terra", "GPT-6 Luna"]);
  const served = new Set(live.claude);
  for (const id of ["claude-opus-5-5-high", "claude-opus-4-8", "claude-fable-5-dd-dereit-hsalf-8.3-inimeg", "claude-haiku-5-5"]) {
    expect(listed("claude", id, false, served)).toBe(false);
  }
  // Fast is a speed on Opus 5.5's own row, not a row of its own.
  expect(listed("claude", "claude-opus-5-5", true)).toBe(true);
  // Anything else stays reachable as a model ID a person adds.
  expect(catalogOf("claude", live.claude, ["claude-opus-4-8"]).map((m) => [m.name, m.custom ?? false])).toEqual([
    ["Opus 5.5", false],
    ["Opus 4.8", true],
    ["Fable 5.2", false],
    ["Sonnet 5.5", false],
  ]);
});

test("a pin on a model no longer listed keeps running on it, shown off, and takes a new level", async () => {
  const t = hub([]);
  picks(t.hub).set(PROJECT, "agents", { model: "claude-opus-4-7", reasoning: "high" });
  picks(t.hub).set(PROJECT, "leads", { model: "claude-opus-5-5", fast: true, reasoning: "high" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write" })).toBe("claude-opus-4-7-high");
  const got = await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(got.models.filter((m) => m.off === true).map((m) => [m.name, m.fast ?? false])).toEqual([["Opus 4.7", false]]);
  // Opus 5.5 is listed: its Fast pin is a speed on its row, still pinned.
  expect(got.bot?.leads).toEqual({ model: "claude-opus-5-5", fast: true, reasoning: "high" });
  const lower = await t.call<AiPicksSetOutput>("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "claude-opus-4-7", reasoning: "low" } });
  expect(lower.bot?.agents).toEqual({ model: "claude-opus-4-7", reasoning: "low" });
  // Another scope can't newly pick it.
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-opus-4-7", reasoning: "high" } })).rejects.toThrow(/not a model fleetd offers/);
});

test("Opus 5.5 at Fast is a pick on Opus 5.5's own row, and leads run on it in fast mode", async () => {
  const t = hub([]);
  const got = await t.call<AiPicksGetOutput>("ai_picks_get", {});
  const opus = got.models.find((m) => m.id === "claude-opus-5-5")!;
  expect([opus.name, opus.speeds, opus.fast]).toEqual(["Opus 5.5", ["fast"], undefined]);
  expect(got.models.filter((m) => m.id === "claude-opus-5-5")).toHaveLength(1);
  expect(got.models.find((m) => m.id === "claude-haiku-5-5")?.speeds).toBeUndefined();
  const fast = { model: "claude-opus-5-5", fast: true, reasoning: "high" } as const;
  const set = await t.call<AiPicksSetOutput>("ai_picks_set", { part: "leads", pick: fast });
  expect(set.leads).toEqual(fast);
  expect(runsOn(t.hub, PROJECT, "leads")).toEqual({ model: "claude-opus-5-5", fast: true, effort: "high" });
  expect(profiles(t.hub).chosen(leadProfileOf(t.hub, PROJECT).name)).toMatchObject({ model: "claude-opus-5-5", fast: true });
  // An app from before speeds switching Opus 5.5 Fast switches Opus 5.5.
  await t.call("ai_model_set", { model: "claude-opus-5-5", fast: true, enabled: false });
  expect((await t.call<AiPicksGetOutput>("ai_picks_get", {})).models.find((m) => m.id === "claude-opus-5-5")?.off).toBe(true);
});

test("OpenAI's speeds: Fast on a sign-in or a key, Ultrafast only on the workspace's key, an Ultrafast pin without one runs in Fast", async () => {
  const t = hub(["gpt-6.2-sol", "gpt-6.3-astra"]);
  // Someone's own ChatGPT sign-in connects OpenAI.
  new ModelAccountStore(t.hub.db, providerFor("openai")!).putSubscription("p-mem", {
    sealedOn: [],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-mem", name: "Mem" },
  } as never);
  const speeds = async () => {
    const got = await t.call<AiPicksGetOutput>("ai_picks_get", {});
    return Object.fromEntries(got.models.filter((m) => m.company === "openai").map((m) => [m.id, m.speeds]));
  };
  // No key: Fast only.
  expect(await speeds()).toMatchObject({ "gpt-6.2-sol": ["fast"], "gpt-6.3-astra": ["fast"] });
  const ultra = { model: "gpt-6.2-sol", ultrafast: true, reasoning: "high" } as const;
  await expect(t.call("ai_picks_set", { part: "agents", pick: ultra })).rejects.toThrow(
    "GPT-6.2 Sol Ultrafast runs only on the workspace's OpenAI API key, which this workspace hasn't added.",
  );
  await expect(t.call("ai_picks_set", { part: "agents", pick: { ...ultra, fast: true } })).rejects.toThrow(/Fast or Ultrafast, not both/);
  await t.call("ai_picks_set", { part: "agents", pick: { model: "gpt-6.2-sol", fast: true, reasoning: "high" } });
  expect(runsOn(t.hub, PROJECT, "agents")).toEqual({ model: "gpt-6.2-sol", fast: true, effort: "high" });

  const key = {
    endpoint: "https://api.openai.com/v1",
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  };
  new ClaudeAccountStore(t.hub.db).putOpenaiKey(key);
  expect(await speeds()).toMatchObject({ "gpt-6.2-sol": ["fast", "ultrafast"], "gpt-6.3-astra": ["fast"] });
  // GPT-6.3 Astra offers no Ultrafast.
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "gpt-6.3-astra", ultrafast: true, reasoning: "high" } })).rejects.toThrow(
    /GPT-6.3 Astra has no Ultrafast speed/,
  );
  const set = await t.call<AiPicksSetOutput>("ai_picks_set", { part: "agents", pick: ultra });
  expect(set.agents).toEqual(ultra);
  expect(runsOn(t.hub, PROJECT, "agents")).toEqual({ model: "gpt-6.2-sol", fast: false, ultrafast: true, effort: "high" });
  const profile = spawnProfile(t.hub, PROJECT, { kind: "write" });
  expect(profile).toBe("gpt-6.2-sol-ultrafast-high");
  expect(profiles(t.hub).chosen(profile)).toMatchObject({ model: "gpt-6.2-sol", fast: false, ultrafast: true });
  expect((await t.call<AiModelsGetOutput>("ai_models_get", {})).companies.flatMap((c) => c.models).find((m) => m.id === "gpt-6.2-sol")?.ultrafastAsFast).toBeUndefined();

  // The key removed: the pin stays, runs in Fast, and Settings › AI says so on its row.
  new ClaudeAccountStore(t.hub.db).removeOpenaiKey();
  expect(new ClaudeAccountStore(t.hub.db).openaiKey()).toBeUndefined();
  expect(picks(t.hub).resolved({ machineId: "lab-a", projectId: "x" }, "agents")).toEqual(ultra);
  expect(runsOn(t.hub, PROJECT, "agents")).toEqual({ model: "gpt-6.2-sol", fast: true, effort: "high" });
  const sol = (await t.call<AiModelsGetOutput>("ai_models_get", {})).companies.flatMap((c) => c.models).find((m) => m.id === "gpt-6.2-sol")!;
  expect([sol.speeds, sol.ultrafastAsFast]).toEqual([["fast"], true]);
  // Its own pick may be set again at Ultrafast (a reasoning change keeps it), another can't newly take it.
  await t.call("ai_picks_set", { part: "agents", pick: { ...ultra, reasoning: "low" } });
  await expect(t.call("ai_picks_set", { part: "leads", pick: ultra })).rejects.toThrow(/runs only on the workspace's OpenAI API key/);
});

test("an older model fleetd no longer lists gets one plain answer from both the pick and its switch", async () => {
  const t = hub([]);
  const old = /^Opus 5 isn't listed in Settings › AI any more; add it there with Add a model ID\.$/;
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-opus-5", reasoning: "high" } })).rejects.toThrow(old);
  await expect(t.call("ai_model_set", { model: "claude-opus-5", enabled: true })).rejects.toThrow(old);
  // A listed model switched off still says to switch it on.
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-haiku-5-5", reasoning: "high" } })).rejects.toThrow(/Haiku 5.5 is switched off in Settings › AI/);
});

test("a model the Gemini proxy stops serving disappears from pickers and leadModels and is refused up front by spawn_agent", async () => {
  const t = hub(["gemini-4-hydrogen", "gemini-4-argon"]);
  let googleServed = [{ id: "gemini-4-neon-high" }, { id: "gemini-4-hydrogen-high" }, { id: "gemini-pro-orchestrator-argon" }];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_CLAUDE_MODELS || cap === CAP_PROVIDER_MODELS,
      async request(_m, frame) {
        const call = frame.call as { op: string; provider?: string };
        if (call.op === "claude_models" && call.provider === "google") {
          return { id: "1", result: { ok: { kind: "claude_models", models: googleServed } } };
        }
        throw new Error(`unexpected ${call.op}`);
      },
    }),
  );
  new ClaudeAccountStore(t.hub.db).putGeminiKey({
    endpoint: "http://proxy.devbox.test:8317",
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  });

  // Pickers (ai_picks_get) and lead prompt (leadModels) omit gemini-4-argon and gemini-3.8-flash.
  const got = await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(got.models.filter((m) => m.company === "google").map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-4-hydrogen"]);
  const text = leadModels(t.hub, PROJECT);
  expect(text).toContain("`gemini-4-neon`");
  expect(text).toContain("`gemini-4-hydrogen`");
  expect(text).not.toContain("gemini-4-argon");

  // Pinning an unserved model via ai_picks_set is refused.
  await expect(
    t.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "gemini-4-argon", reasoning: "high" } }),
  ).rejects.toThrow(/Gemini 4 Argon is not served by this workspace's Gemini endpoint/);

  // spawn_agent refuses an unserved model up front without creating a task.
  const ws = new Workstreams(t.hub).open({
    projectRef: PROJECT,
    text: "Fix routing",
    clientRequestId: "c1",
    channel: "chat",
    by: "human",
  });
  await expect(
    tasks(t.hub).spawnNoted(
      { projectRef: PROJECT, by: "lead" },
      { workstreamId: ws.workstreamId, kind: "read", title: "Try argon", prompt: "hi", model: "gemini-4-argon" },
    ),
  ).rejects.toThrow(/Not spawned: Gemini 4 Argon is not served by this workspace's Gemini endpoint/);
  expect(tasks(t.hub).list({ projectRef: PROJECT, limit: 50 })).toEqual([]);

  // Review spawns also refuse an unserved reviewProfile or an unserved pinned Agents pick.
  const argonProfile = profiles(t.hub).create({ name: "gemini-4-argon-high", model: "gemini-4-argon", effort: "high", default: false }, "2026-11-08T10:00:00.000Z").name;
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "review", reviewProfile: argonProfile })).toThrow(
    /Gemini 4 Argon is not served by this workspace's Gemini endpoint/,
  );
  picks(t.hub).set(PROJECT, "agents", { model: "gemini-4-argon", reasoning: "high" });
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "review" })).toThrow(
    /Gemini 4 Argon is not served by this workspace's Gemini endpoint/,
  );
  picks(t.hub).set(PROJECT, "agents", undefined);

  // A served model passes spawnProfile.
  expect(spawnProfile(t.hub, PROJECT, { kind: "read", model: "gemini-4-neon" })).toBe("gemini-4-neon-high");

  // Once the proxy serves argon again and the cache invalidates, argon is offered again.
  googleServed = [...googleServed, { id: "gemini-4-argon-high" }];
  invalidateServed(t.hub, "google");
  const refreshed = await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(refreshed.models.filter((m) => m.company === "google").map((m) => m.id)).toContain("gemini-4-argon");
});

test("one answer from a proxy cooling its only Codex account, or a failed ask, never refuses Astra; a model really gone drops after its grace", async () => {
  const t = hub(["gpt-6.3-astra"]);
  const full = [{ id: "gpt-6.3-astra" }, { id: "gpt-6.2-sol" }];
  // CLIProxyAPI leaves every model of an account it is cooling down out of /v1/models: one answer lacks all of Codex.
  let answer: { id: string }[] | Error = full;
  let asks = 0;
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_CLAUDE_MODELS || cap === CAP_PROVIDER_MODELS,
      async request(_m, frame) {
        const call = frame.call as { op: string; provider?: string };
        if (call.op !== "claude_models" || call.provider !== "openai") throw new Error(`unexpected ${call.op}`);
        asks++;
        if (answer instanceof Error) throw answer;
        return { id: "1", result: { ok: { kind: "claude_models", models: answer } } };
      },
    }),
  );
  new ClaudeAccountStore(t.hub.db).putOpenaiKey({
    endpoint: "http://proxy.devbox.test:8317/v1",
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  });
  const servedNow = async () => [...((await refreshServed(t.hub, { providers: ["openai"] })).openai ?? [])].sort();
  expect(await servedNow()).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"]);

  // The list goes stale while Codex cools down: the answer lacks both, yet spawns still take Astra.
  answer = [{ id: "claude-opus-5-5" }];
  t.clock.ms += SERVED_FRESH_MS;
  expect(await servedNow()).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"]);
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", model: "gpt-6.3-astra", reasoning: "high" })).toBe("gpt-6.3-astra-high");

  // A failed ask keeps the last list, and is asked again a minute later rather than ten.
  answer = new Error("no healthy upstream");
  t.clock.ms += SERVED_RETRY_MS;
  expect(await servedNow()).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"]);
  const before = asks;
  t.clock.ms += SERVED_RETRY_MS;
  await servedNow();
  expect(asks).toBe(before + 1);

  // Astra comes back; Sol stays missing past its grace and is no longer served.
  answer = [{ id: "claude-opus-5-5" }, { id: "gpt-6.3-astra" }];
  t.clock.ms += SERVED_RETRY_MS;
  expect(await servedNow()).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"]);
  t.clock.ms += SERVED_GONE_MS;
  expect(await servedNow()).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
  expect(unservedReason("gpt-6.2-sol", cachedServed(t.hub))).toBe("GPT-6.2 Sol is not served by this workspace's OpenAI endpoint");
});

test("Settings › AI's switches: only models switched on feed the pickers, the lead's Models list and Auto; owners and admins switch them", async () => {
  const t = hub([]);
  // The newest Opus and Fable start on; the rest of Claude's list is there, off.
  const listed = await t.call<AiModelsGetOutput>("ai_models_get", {}, MEMBER);
  expect(listed.canEdit).toBe(false);
  const claude = listed.companies.find((c) => c.company === "claude")!;
  expect(claude).toMatchObject({ connected: true, source: "fallback" });
  expect(claude.models.filter((m) => m.enabled).map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
  expect(claude.models.map((m) => m.id)).toContain("claude-sonnet-5-5");
  expect(listed.companies.find((c) => c.company === "google")!.models.filter((m) => m.enabled).map((m) => m.id)).toEqual(["gemini-4-neon"]);
  // Each company's newest flagship starts on too, so a connected OpenAI keeps its review council reviewer; and a newer
  // version that took an older model's row (GPT-6.3 Astra, GPT-6.2 Astra's), so it is pickable at once.
  expect(listed.companies.find((c) => c.company === "openai")!.models.filter((m) => m.enabled).map((m) => m.id)).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"]);
  expect([...defaultEnabled([{ id: "gpt-7-sol" }, { id: "gpt-6.2-sol" }, { id: "gpt-7-luna" }])]).toEqual(["gpt-7-sol"]);
  expect([...defaultEnabled([{ id: "gpt-7" }, { id: "gpt-6.2-astra" }, { id: "gpt-7-luna" }])]).toEqual(["gpt-7"]);

  const got = await t.call<AiPicksGetOutput>("ai_picks_get", {});
  expect(got.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
  expect(leadModels(t.hub, PROJECT)).not.toContain("claude-sonnet-5-5");
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "high" } })).rejects.toThrow(
    /Sonnet 5\.5 is switched off in Settings › AI/,
  );
  await expect(t.call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true }, MEMBER)).rejects.toThrow(/Only the workspace's owners and admins/);
  await expect(t.call("ai_model_set", { model: "claude-opus-9", enabled: true })).rejects.toThrow(/not in this workspace's model lists/);

  await t.call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true });
  const off = await t.call<AiModelsGetOutput>("ai_model_set", { model: "claude-opus-5-5", enabled: false });
  expect(off.canEdit).toBe(true);
  expect(off.next).toMatch(/^Opus 5\.5 is off/);
  const now = await t.call<AiPicksGetOutput>("ai_picks_get", {});
  expect(now.models.map((m) => m.id)).toEqual(["claude-fable-5-2", "claude-sonnet-5-5"]);
  // Auto skips it too.
  expect(now.autoLead).toEqual({ model: "claude-fable-5-2" });
  expect(leadModels(t.hub, PROJECT)).toContain("`claude-sonnet-5-5`");
  expect(leadModels(t.hub, PROJECT)).not.toContain("`claude-opus-5-5`");
  expect(events(t.hub).page(0).events.filter((e) => e.type === "ai_models.changed").length).toBe(2);
});

test("a pick on a model switched off keeps running on it, shown off, and takes a new level; the migration keeps every picked model on", async () => {
  const t = hub([]);
  await t.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "claude-fable-5-2", reasoning: "high" } });
  await t.call("ai_model_set", { model: "claude-fable-5-2", enabled: false });
  expect(picks(t.hub).resolved(PROJECT, "agents")).toEqual({ model: "claude-fable-5-2", reasoning: "high" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write" })).toBe("claude-fable-5-2-high");
  const got = await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(got.models.find((m) => m.id === "claude-fable-5-2")).toMatchObject({ off: true });
  expect(got.models.filter((m) => m.off !== true).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
  // The workspace's view, with no pick on it, doesn't list it.
  expect((await t.call<AiPicksGetOutput>("ai_picks_get", {})).models.map((m) => m.id)).toEqual(["claude-opus-5-5"]);
  const lower = await t.call<AiPicksSetOutput>("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "claude-fable-5-2", reasoning: "low" } });
  expect(lower.bot?.agents).toEqual({ model: "claude-fable-5-2", reasoning: "low" });
  // Another scope can't newly pick it.
  await expect(t.call("ai_picks_set", { part: "leads", pick: { model: "claude-fable-5-2", reasoning: "high" } })).rejects.toThrow(/switched off/);

  // A hub from before the switches: its picks' models stay on, whatever starts on.
  const conn = new Database(":memory:", { strict: true });
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_ai_models"));
  expect(at).toBeGreaterThan(AT);
  migrate(conn, MIGRATIONS.slice(0, at));
  conn.run(
    `INSERT INTO ai_picks (machine_id, project_id, part, model, fast, effort) VALUES
       ('', '', 'agents', 'claude-sonnet-5', 0, 'high'), ('devbox', 'shop', 'leads', 'claude-opus-5-5', 1, 'high'),
       ('devbox', 'blog', 'agents', 'antigravity/gemini-4-argon', 0, 'high'), ('devbox', 'wiki', 'agents', NULL, 0, 'high')`,
  );
  migrate(conn, MIGRATIONS);
  expect(conn.query("SELECT model, fast, company, enabled, custom FROM ai_models ORDER BY model").all()).toEqual([
    { model: "antigravity/gemini-4-argon", fast: 0, company: "google", enabled: 1, custom: 0 },
    { model: "claude-opus-5-5", fast: 1, company: "claude", enabled: 1, custom: 0 },
    { model: "claude-sonnet-5", fast: 0, company: "claude", enabled: 1, custom: 0 },
  ]);
});

test("a model ID: checked as typed, saved only after one tiny call on it worked, with the provider's words when refused", async () => {
  expect(validModelId("claude", "")).toBe("Type a model ID.");
  expect(validModelId("claude", "opus 6")).toMatch(/^A model ID is letters, digits/);
  expect(validModelId("claude", `c${"x".repeat(80)}`)).toMatch(/up to 80/);
  expect(validModelId("google", "claude-opus-6")).toMatch(/start with gemini- or antigravity\//);
  expect(validModelId("openai", "gemini-5")).toMatch(/start with gpt- or openai\//);
  expect(validModelId("claude", "claude-opus-6-20270101")).toBeUndefined();
  expect(validModelId("google", "antigravity/gemini-5-neon")).toBeUndefined();

  const t = hub([]);
  t.hub.db.conn.run("INSERT OR IGNORE INTO machines (machine_id, data) VALUES (?, '{}')", [PROJECT.machineId]);
  const tried: string[] = [];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_MODEL_TEST,
      async request(_m, frame) {
        const call = frame.call as { op: string; provider: string; model: string };
        if (call.op !== "model_test") throw new Error(`unexpected ${call.op}`);
        tried.push(`${call.provider}:${call.model}`);
        const ok = call.model === "claude-opus-6";
        return { id: "1", result: { ok: { kind: "model_test", ok, ...(ok ? {} : { error: "Claude refused it (HTTP 404): model: claude-opus-7" }) } } };
      },
    }),
  );
  await expect(t.call("ai_model_add", { company: "claude", model: "claude-opus-6" }, MEMBER)).rejects.toThrow(/Only the workspace's owners and admins/);
  await expect(t.call("ai_model_add", { company: "google", model: "claude-opus-6" })).rejects.toThrow(/start with gemini-/);
  // A 404 is no model by that ID, said plainly.
  expect(await refusal(t.call("ai_model_add", { company: "claude", model: "claude-opus-7" }))).toBe(
    "Not added: Claude has no model called claude-opus-7. Check the ID against Claude's model list.",
  );
  // Google has no workspace key here: nothing to test it with, nothing saved.
  await expect(t.call("ai_model_add", { company: "google", model: "gemini-5" })).rejects.toThrow("Not added: this workspace has no Google key to test it with.");
  const added = await t.call<AiModelsGetOutput>("ai_model_add", { company: "claude", model: "claude-opus-6" });
  expect(tried).toEqual(["claude:claude-opus-7", "claude:claude-opus-6"]);
  expect(added.companies[0]!.models.find((m) => m.id === "claude-opus-6")).toMatchObject({ name: "Opus 6", custom: true, enabled: true });
  expect((await t.call<AiPicksGetOutput>("ai_picks_get", {})).models.map((m) => m.id)).toContain("claude-opus-6");
  const pin = await t.call<AiPicksSetOutput>("ai_picks_set", { part: "leads", pick: { model: "claude-opus-6", reasoning: "high" } });
  expect(pin.leads).toEqual({ model: "claude-opus-6", reasoning: "high" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", model: "claude-opus-6" })).toBe("claude-opus-6-high");
  // A model already listed is switched on without a call; fleetd's own can't be removed.
  await t.call("ai_model_add", { company: "claude", model: "claude-sonnet-5-5" });
  expect(tried.length).toBe(2);
  await expect(t.call("ai_model_remove", { model: "claude-sonnet-5-5" })).rejects.toThrow(/not a model ID a person added/);
  const removed = await t.call<AiModelsGetOutput>("ai_model_remove", { model: "claude-opus-6" });
  expect(removed.next).toMatch(/keep running on it/);
  expect(removed.companies[0]!.models.map((m) => m.id)).not.toContain("claude-opus-6");
  // The pick keeps running on it.
  expect(picks(t.hub).resolved(undefined, "leads")).toEqual({ model: "claude-opus-6", reasoning: "high" });
});

test("a model ID behind a proxy's routing prefix: Claude's by the ID after the last /, called and listed whole, the prefix in its name", async () => {
  expect(companyOf("cyber/claude-mythos-5-2")).toBe("claude");
  expect(companyOf("cyber/gemini-5-neon")).toBe("google");
  expect(companyOf("antigravity/gemini-4-neon")).toBe("google");
  expect(validModelId("claude", "cyber/claude-mythos-5-2")).toBeUndefined();
  expect(validModelId("google", "cyber/claude-mythos-5-2")).toMatch(/start with gemini-/);
  expect(shortName("cyber/claude-mythos-5-2")).toBe("cyber/Mythos 5.2");
  expect(shortName("cyber/claude-opus-5-5")).toBe("cyber/Opus 5.5");
  expect(effortsOf("cyber/claude-opus-4-6")).toEqual(effortsOf("claude-opus-4-6"));
  // Only its prefix reaches it: the bare ID being served doesn't serve it.
  expect(isModelServed("claude", "cyber/claude-opus-5-5", new Set(["claude-opus-5-5"]))).toBe(false);
  expect(isModelServed("claude", "cyber/claude-opus-5-5", new Set(["cyber/claude-opus-5-5"]))).toBe(true);

  const t = hub([]);
  t.hub.db.conn.run("INSERT OR IGNORE INTO machines (machine_id, data) VALUES (?, '{}')", [PROJECT.machineId]);
  const tried: string[] = [];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_MODEL_TEST,
      async request(_m, frame) {
        const call = frame.call as { op: string; provider: string; model: string };
        tried.push(`${call.provider}:${call.model}`);
        return { id: "1", result: { ok: { kind: "model_test", ok: true } } };
      },
    }),
  );
  const added = await t.call<AiModelsGetOutput>("ai_model_add", { company: "claude", model: "cyber/claude-mythos-5-2" });
  expect(tried).toEqual(["claude:cyber/claude-mythos-5-2"]);
  expect(added.companies.find((c) => c.company === "claude")!.models.find((m) => m.id === "cyber/claude-mythos-5-2")).toMatchObject({
    name: "cyber/Mythos 5.2",
    custom: true,
    enabled: true,
  });
  const listed = (await t.call<AiPicksGetOutput>("ai_picks_get", {})).models.find((m) => m.id === "cyber/claude-mythos-5-2");
  expect(listed).toMatchObject({ company: "claude", name: "cyber/Mythos 5.2" });
  const pin = await t.call<AiPicksSetOutput>("ai_picks_set", { part: "agents", pick: { model: "cyber/claude-mythos-5-2", reasoning: "high" } });
  expect(pin.agents).toEqual({ model: "cyber/claude-mythos-5-2", reasoning: "high" });
  const profile = spawnProfile(t.hub, PROJECT, { kind: "write", model: "cyber/claude-mythos-5-2" });
  expect(profiles(t.hub).byName(profile)?.model).toBe("cyber/claude-mythos-5-2");
  // A routed model never starts on by itself.
  expect([...defaultEnabled(catalogOf("claude", ["claude-opus-5-5", "cyber/claude-opus-5-5"]))]).toEqual(["claude-opus-5-5"]);
});

test("Add a model ID: a chat model on the key's own models list is added without a paid call; any other ID is tested, and a test turned down for credit says so", async () => {
  const t = hub([]);
  t.hub.db.conn.run("INSERT OR IGNORE INTO machines (machine_id, data) VALUES (?, '{}')", [PROJECT.machineId]);
  const tried: string[] = [];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_PROVIDER_MODELS || cap === CAP_MODEL_TEST || cap === CAP_CODEX,
      async request(_m, frame) {
        const call = frame.call as { op: string; model?: string; provider?: string };
        if (call.op === "model_test") {
          tried.push(call.model ?? "");
          const error =
            call.provider === "openai"
              ? "OpenAI refused it (HTTP 429): You exceeded your current quota, please check your plan and billing details."
              : "Google refused it (HTTP 400): models/gemini-embedding-001 is not supported for generateContent.";
          return { id: "1", result: { ok: { kind: "model_test", ok: false, error } } };
        }
        // As the node lists them: Google's list says which models answer a chat turn; OpenAI's says nothing.
        const models =
          call.provider === "google"
            ? [{ id: "gemini-4-neon", chat: true }, { id: "gemini-4-sapphire", chat: true }, { id: "gemini-4-ruby-high", chat: true }, { id: "gemini-embedding-001" }]
            : [{ id: "gpt-6.2-sol" }, { id: "gpt-6.3-nova-2026-12-01" }, { id: "gpt-image-1" }];
        return { id: "1", result: { ok: { kind: "claude_models", models } } };
      },
    }),
  );
  const key = {
    endpoint: "http://proxy.devbox.test:8317",
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  };
  new ClaudeAccountStore(t.hub.db).putGeminiKey(key);
  new ClaudeAccountStore(t.hub.db).putOpenaiKey(key);
  const added = await t.call<AiModelsGetOutput>("ai_model_add", { company: "google", model: "gemini-4-sapphire" });
  expect(added.next).toBe("Added Gemini 4 Sapphire from Google's models list: the pickers, the lead's Models list and Auto may use it.");
  expect(tried).toEqual([]);
  // Only the exact ID counts: a reasoning-level variant on the list is no sign the ID as typed is served.
  await expect(t.call("ai_model_add", { company: "google", model: "gemini-4-ruby" })).rejects.toThrow(/^Not added: Google refused it/);
  // Listed, but not as a chat model: the test call decides, and the provider's words say why not.
  await expect(t.call("ai_model_add", { company: "google", model: "gemini-embedding-001" })).rejects.toThrow(/^Not added: Google refused it \(HTTP 400\)/);
  // OpenAI's list doesn't say which are chat models, so even a listed ID is tested; turned down for the account's
  // quota, not the ID.
  for (const model of ["gpt-6.3-nova", "gpt-image-1", "gpt-7"]) {
    await expect(t.call("ai_model_add", { company: "openai", model })).rejects.toThrow(
      /^Not added: OpenAI turned down the test call for credit or billing, not for the ID \(OpenAI refused it \(HTTP 429\): You exceeded your current quota/,
    );
  }
  expect(tried).toEqual(["gemini-4-ruby", "gemini-embedding-001", "gpt-6.3-nova", "gpt-image-1", "gpt-7"]);
});

/** What a person reads when Add a model ID refuses: its line, then what to do. */
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const err = e as ToolError;
    return `${err.message} ${err.fix ?? ""}`.trim();
  }
  throw new Error("it was added");
};

test("Add a model ID on a workspace signed in with ChatGPT: tested on the sign-in when there's no key it can use, a wrong ID named with the one meant", async () => {
  const t = hub([]);
  t.hub.db.conn.run("INSERT OR IGNORE INTO machines (machine_id, data) VALUES (?, '{}')", [PROJECT.machineId]);
  // No OpenAI login at all: one line saying what to do.
  expect(await refusal(t.call("ai_model_add", { company: "openai", model: "gpt-6.2-astra" }))).toBe(
    "Not added: this workspace has no OpenAI login to test it with. Sign in with ChatGPT or save an OpenAI API key under OpenAI, then try again.",
  );
  const tried: { model: string; personId?: string }[] = [];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_MODEL_TEST || cap === CAP_MODEL_TEST_SIGNIN || cap === CAP_PROVIDER_MODELS || cap === CAP_CODEX,
      async request(_m, frame) {
        const call = frame.call as { op: string; model: string; personId?: string };
        if (call.op === "claude_models") return { id: "1", result: { ok: { kind: "claude_models", models: [{ id: "gpt-6.3-astra" }] } } };
        tried.push({ model: call.model, ...(call.personId !== undefined ? { personId: call.personId } : {}) });
        // The key is at its spend limit; ChatGPT serves its real models and says so of any other.
        const error =
          call.personId === undefined
            ? "OpenAI refused it (HTTP 429): You have exceeded the spending limit set for this API key."
            : call.model === "gpt-6.2-astra"
              ? undefined
              : `OpenAI refused it (HTTP 400): The '${call.model}' model is not supported when using Codex with a ChatGPT account.`;
        return { id: "1", result: { ok: { kind: "model_test", ok: error === undefined, ...(error ? { error } : {}) } } };
      },
    }),
  );
  // The owner signed in with ChatGPT on the machine; the workspace has no OpenAI key.
  new ModelAccountStore(t.hub.db, providerFor("openai")!).putSubscription("p-own", {
    connectedAt: "2026-12-11T10:00:00.000Z",
    plan: "ChatGPT Pro",
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
  });
  expect(await refusal(t.call("ai_model_add", { company: "openai", model: "gpt-astra-6.3" }))).toBe(
    "Not added: OpenAI has no model called gpt-astra-6.3. Did you mean gpt-6.3-astra?",
  );
  expect(await refusal(t.call("ai_model_add", { company: "openai", model: "gpt-7-nova" }))).toBe(
    "Not added: OpenAI has no model called gpt-7-nova that a ChatGPT sign-in can use. Check the ID against OpenAI's model list.",
  );
  const added = await t.call<AiModelsGetOutput>("ai_model_add", { company: "openai", model: "gpt-6.2-astra" });
  expect(added.next).toBe("GPT-6.2 Astra worked and is on: the pickers, the lead's Models list and Auto may use it.");
  expect(added.companies.find((c) => c.company === "openai")!.models.find((m) => m.id === "gpt-6.2-astra")).toMatchObject({ custom: true, enabled: true });
  expect(tried).toEqual([
    { model: "gpt-astra-6.3", personId: "p-own" },
    { model: "gpt-7-nova", personId: "p-own" },
    { model: "gpt-6.2-astra", personId: "p-own" },
  ]);

  // With a key at its spend limit, the key goes first; turned down for billing, the sign-in decides.
  switches(t.hub).remove("gpt-6.2-astra");
  tried.length = 0;
  new ClaudeAccountStore(t.hub.db).putOpenaiKey({
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  });
  await t.call("ai_model_add", { company: "openai", model: "gpt-6.2-astra" });
  expect(tried).toEqual([{ model: "gpt-6.2-astra" }, { model: "gpt-6.2-astra", personId: "p-own" }]);
});

test("the model fleetd knows that a wrong ID meant: the same words in another order, or a typo with the same numbers", () => {
  expect(closestModel("openai", "gpt-astra-6.3")).toBe("gpt-6.3-astra");
  expect(closestModel("openai", "openai/gpt-astra-6.3")).toBe("gpt-6.3-astra");
  expect(closestModel("openai", "gpt-6.3-astr")).toBe("gpt-6.3-astra");
  expect(closestModel("openai", "GPT-6.3-Astra")).toBeUndefined();
  expect(closestModel("openai", "gpt-6.4-astra")).toBeUndefined();
  expect(closestModel("openai", "gpt-7-nova")).toBeUndefined();
  expect(closestModel("claude", "claude-opus-7")).toBeUndefined();
  expect(closestModel("claude", "claude-opsu-5-5")).toBe("claude-opus-5-5");
  expect(closestModel("openai", "gpt-nova-7", ["gpt-7-nova"])).toBe("gpt-7-nova");
  expect(testRefusal("openai", "gpt-astra-6.3", "OpenAI refused it (HTTP 404): The model `gpt-astra-6.3` does not exist or you do not have access to it.")).toEqual({
    message: "Not added: OpenAI has no model called gpt-astra-6.3.",
    next: "Did you mean gpt-6.3-astra?",
  });
  // A key at its spending limit (OpenAI's 429 `api_key_spend_limit_exceeded`) is refused for money, not the ID.
  expect(testRefusalOf("OpenAI refused it (HTTP 429): You have exceeded the spending limit set for this API key.")).toBe("billing");
  expect(testRefusal("openai", "gpt-6.2-astra", "OpenAI refused it (HTTP 429): You have exceeded the spending limit set for this API key.")).toEqual({
    message: "Not added: OpenAI turned down the test call for credit or billing, not for the ID (OpenAI refused it (HTTP 429): You have exceeded the spending limit set for this API key).",
    next: "Add credit, raise the spending limit or fix billing on the OpenAI account the test ran on, then try again.",
  });
});

test("a model ID added in Settings › AI runs though the endpoint's live list leaves it out: pinned, named, or a review's", async () => {
  const t = hub([]);
  t.hub.db.conn.run("INSERT OR IGNORE INTO machines (machine_id, data) VALUES (?, '{}')", [PROJECT.machineId]);
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (m === PROJECT.machineId ? "L-1" : undefined),
      can: (_m, cap) => cap === CAP_PROVIDER_MODELS || cap === CAP_MODEL_TEST || cap === CAP_CODEX,
      async request(_m, frame) {
        const call = frame.call as { op: string; provider?: string };
        if (call.op === "model_test") return { id: "1", result: { ok: { kind: "model_test", ok: true } } };
        const models = call.provider === "google" ? [{ id: "gemini-4-neon" }] : [{ id: "gpt-6.2-sol" }];
        return { id: "1", result: { ok: { kind: "claude_models", models } } };
      },
    }),
  );
  const key = {
    endpoint: "http://proxy.devbox.test:8317",
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  };
  new ClaudeAccountStore(t.hub.db).putGeminiKey(key);
  new ClaudeAccountStore(t.hub.db).putOpenaiKey(key);
  for (const [company, model] of [
    ["google", "antigravity/gemini-5-neon"],
    ["google", "gemini-4-argon"],
    ["openai", "openai/gpt-7-preview"],
  ] as const) {
    await t.call("ai_model_add", { company, model });
  }
  await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);

  // Not added: still refused while the live list leaves it out.
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "write", model: "gemini-4-hydrogen" })).toThrow(/not served by this workspace's Gemini endpoint/);
  // Added: named by spawn_agent, as the Agents pick, and a review's own.
  expect(profiles(t.hub).byName(spawnProfile(t.hub, PROJECT, { kind: "write", model: "openai/gpt-7-preview" }))?.model).toBe("openai/gpt-7-preview");
  expect(profiles(t.hub).byName(spawnProfile(t.hub, PROJECT, { kind: "write", model: "gemini-4-argon" }))?.model).toBe("gemini-4-argon");
  await t.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "antigravity/gemini-5-neon", reasoning: "high" } });
  expect(profiles(t.hub).byName(spawnProfile(t.hub, PROJECT, { kind: "write" }))?.model).toBe("antigravity/gemini-5-neon");
  expect(profiles(t.hub).byName(spawnProfile(t.hub, PROJECT, { kind: "review" }))?.model).toBe("antigravity/gemini-5-neon");
  const lane = profiles(t.hub).create({ name: "gpt-7-preview-high", model: "openai/gpt-7-preview", effort: "high", default: false }, "2026-11-08T10:00:00.000Z").name;
  expect(spawnProfile(t.hub, PROJECT, { kind: "review", reviewProfile: lane })).toBe(lane);
});

test("a Google or OpenAI model ID behind a routing prefix takes its runner's prefix, so it runs on Antigravity or codex", () => {
  expect(validModelId("openai", "cyber/gpt-7")).toBe("Behind a routing prefix, type it as openai/cyber/gpt-7.");
  expect(validModelId("google", "cyber/gemini-5-neon")).toBe("Behind a routing prefix, type it as antigravity/cyber/gemini-5-neon.");
  expect(validModelId("openai", "openai/cyber/gpt-7")).toBeUndefined();
  expect(validModelId("google", "antigravity/cyber/gemini-5-neon")).toBeUndefined();
  expect(codexModel("openai/cyber/gpt-7")).toBe("cyber/gpt-7");
  expect(agyModel("antigravity/cyber/gemini-5-neon")).toBe("cyber/gemini-5-neon");
  expect(familyOf("openai/cyber/gpt-7")).toBe("openai");
  expect(familyOf("antigravity/cyber/gemini-5-neon")).toBe("google");
  expect(shortName("openai/cyber/gpt-7")).toBe("cyber/GPT-7");
  expect(shortName("antigravity/cyber/gemini-5-neon")).toBe("cyber/Gemini 5 Neon");
  // Claude's stays as typed: Claude Code calls the endpoint with it whole.
  expect(validModelId("claude", "cyber/claude-mythos-5-2")).toBeUndefined();
});

test("A newer version in an older model's row is on at once: GPT-6.3 Astra starts on whatever GPT-6.2 Astra's switch says", () => {
  const openai = catalogOf("openai");
  const astra = (overrides: [string, boolean][]) => enabledOf(openai, new Map(overrides)).has("gpt-6.3-astra");
  // A workspace that kept the defaults, or had GPT-6.2 Astra on, has GPT-6.3 Astra on without touching anything.
  expect(astra([])).toBe(true);
  expect(astra([["gpt-6.2-astra", true]])).toBe(true);
  // One that switched GPT-6.2 Astra off has it on too: that was no choice about the new release. Only its own switch wins.
  expect(astra([["gpt-6.2-astra", false]])).toBe(true);
  expect(astra([["gpt-6.2-astra", false], ["gpt-6.3-astra", true]])).toBe(true);
  expect(astra([["gpt-6.2-astra", true], ["gpt-6.3-astra", false]])).toBe(false);
  // Nothing else of OpenAI's list starts on but its flagship.
  expect([...enabledOf(openai, new Map())]).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"]);
});

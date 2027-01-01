// Settings › AI's Leads and Agents picks: how a pick resolves (a bot's own > the workspace's > Auto, Auto the
// strongest connected model Claude hasn't refused), what spawn_agent's model and reasoning run on, the tools the apps
// call, the lead's Models text, and the migration from profiles that loses nothing a person set.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { launch } from "../src/hub/executor/sessions.ts";
import { link } from "../src/hub/link/index.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { leadModels, offering, picks, runsOn } from "../src/hub/projects/picks.ts";
import { ModelAccountStore } from "../src/hub/model_accounts/index.ts";
import { providerFor } from "../src/hub/model_accounts/providers.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { spawnProfile } from "../src/hub/tasks/ports.ts";
import { resolveRunsOn } from "../src/hub/tasks/resolve.ts";
import { autoModel, defaultEnabled, unservedReason } from "../src/shared/ai_models.ts";
import { CAP_GROK_MODELS, CAP_XAI_KEY, CAP_CODEX, CAP_CLAUDE_MODELS, CAP_MODEL_TEST, CAP_PROVIDER_MODELS } from "../src/shared/node_link.ts";
import { fakeNodePort } from "../src/hub/link/node_port.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { setRoomReader } from "../src/hub/claude_accounts/room.ts";
import { cachedServed, grokBetaAllowed, grokSigninChanged, refreshServed, SERVED_FRESH_MS, SERVED_GONE_MS, SERVED_RETRY_MS } from "../src/hub/projects/served.ts";
import { switches } from "../src/hub/projects/models.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { AiChipCatalogOutput, Effort, AiModelsGetOutput, AiPicksGetOutput, AiPicksSetOutput, ProjectSummary } from "../src/shared/contracts.ts";
import { effortsOf } from "../src/shared/efforts.ts";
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

test("a connected Grok Build key adds Grok to bot picks and the phone's chip catalogue", async () => {
  const t = hub([]);
  new ClaudeAccountStore(t.hub.db).putXaiKey({
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    lastTest: { at: "2026-11-08T10:01:00.000Z", machineId: PROJECT.machineId, ok: false, error: "HTTP 401" },
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  });
  const picks = await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(picks.models).toContainEqual(expect.objectContaining({ company: "xai", id: "grok-4.7", name: "Grok 4.7" }));
  const catalog = await t.call<AiChipCatalogOutput>("ai_chip_catalog", {});
  expect(catalog.models).toContainEqual({ model: "grok-4.7", name: "Grok 4.7", efforts: ["low", "medium", "high", "xhigh"], speeds: [] });
});

test("only an xAI list that includes Grok 5 Beta enables it for leads, agents and phone chips", async () => {
  const t = hub([]);
  const model = "grok-5-beta";
  const efforts: Effort[] = ["low", "medium", "high", "max"];
  const stable = [{ id: "grok-4.7" }, { id: "grok-4.6" }];
  let answer: { id: string }[] = [];
  t.hub.area("node_port", () => fakeNodePort({
    linkId: () => "L-1",
    can: (_m, cap) => cap === CAP_PROVIDER_MODELS,
    async request() {
      return { id: "1", result: { ok: { kind: "claude_models", models: answer } } };
    },
  }));
  new ClaudeAccountStore(t.hub.db).putXaiKey({
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2027-01-01T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  });
  const settings = async () => (await t.call<AiModelsGetOutput>("ai_models_get", {})).companies.find(c => c.company === "xai")!.models;
  const choices = async () => (await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT)).models;
  const chips = async () => (await t.call<AiChipCatalogOutput>("ai_chip_catalog", {})).models;
  const hidden = async () => {
    expect((await settings()).some(m => m.id === model)).toBe(false);
    expect((await choices()).some(m => m.id === model)).toBe(false);
    expect((await chips()).some(m => m.model === model)).toBe(false);
    expect(() => spawnProfile(t.hub, PROJECT, { kind: "write", model })).toThrow("not served");
  };
  await hidden();
  await expect(t.call("profile_create", { name: "beta", model: `xai/${model}`, effort: "max" })).rejects.toThrow("not among");
  await expect(t.call("ai_picks_set", { part: "leads", pick: { model, reasoning: "max" } })).rejects.toThrow("not served");
  expect((await choices()).some(m => m.id === "grok-4.7")).toBe(true);
  answer = [...stable, { id: model }];
  t.clock.ms += SERVED_RETRY_MS;
  const listed = await settings();
  expect(listed).toContainEqual(expect.objectContaining({ id: model, name: "Grok 5 Beta", enabled: true }));
  expect(listed.filter(m => m.enabled).map(m => m.id)).toEqual(["grok-4.7", model]);
  expect(await choices()).toContainEqual(expect.objectContaining({ id: model, efforts, defaultEffort: "medium" }));
  expect(await chips()).toContainEqual({ model, name: "Grok 5 Beta", efforts, speeds: [] });
  expect(autoModel(["xai"], new Map(), cachedServed(t.hub)).model).toBe("grok-4.7");
  for (const part of ["leads", "agents"] as const) {
    await t.call("ai_picks_set", { part, pick: { model, reasoning: "max" } });
    expect(runsOn(t.hub, PROJECT, part)).toMatchObject({ model, effort: "max" });
  }
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", model, reasoning: "max" })).toBe("grok-5-beta-max");
  // Neither a failed refresh nor a list without the beta gets the usual proxy grace.
  for (const missing of [[], stable]) {
    answer = missing;
    t.clock.ms += SERVED_FRESH_MS;
    await hidden();
    answer = [...stable, { id: model }];
    t.clock.ms += SERVED_FRESH_MS;
    expect((await choices()).some(m => m.id === model)).toBe(true);
  }
});

test("any Grok subscription enables shared picks while each launch needs its own grant", async () => {
  const t = hub([]);
  const accounts = new ModelAccountStore(t.hub.db, providerFor("xai")!);
  store(t.hub).machineUpsert({ machineId: PROJECT.machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: new Date(t.clock.ms).toISOString() });
  const connect = (person: string, fingerprint: string) => accounts.putSubscription(person, {
    connectedAt: new Date(t.clock.ms).toISOString(), plan: "Grok Build", sealedOn: [{ machineId: PROJECT.machineId, fingerprint }],
  });
  connect("p-own", "first");
  connect("p-mem", "member");
  const model = "grok-5-beta";
  let access: boolean | undefined;
  let keyAccess = false;
  const asks: string[] = [];
  t.hub.area("node_port", () => fakeNodePort({
    linkId: () => "L-1",
    can: (_m, cap) => cap === CAP_GROK_MODELS || cap === CAP_PROVIDER_MODELS || cap === CAP_XAI_KEY,
    async request(_m, frame) {
      const { grokSignin } = frame.call as { grokSignin?: { fingerprint: string } };
      if (!grokSignin) return { ok: { kind: "claude_models", models: [{ id: keyAccess ? model : "grok-4.7" }] } };
      asks.push(grokSignin.fingerprint);
      if (access === undefined) throw new Error("offline");
      const grokBeta = { access: access && grokSignin.fingerprint === "first", expiresAtMs: t.clock.ms + SERVED_FRESH_MS };
      return { ok: { kind: "claude_models", models: [], grokBeta } };
    },
  }));
  const settings = async () => (await t.call<AiModelsGetOutput>("ai_models_get", {})).companies.find(c => c.company === "xai")!.models;
  const picks = async () => (await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT)).models.map(m => m.id);
  const allowed = (personId: string) => grokBetaAllowed(t.hub, { kind: "person", personId });
  expect((await settings()).map(m => m.id)).toEqual(["grok-4.7", "grok-4.6"]);
  access = false;
  t.clock.ms += SERVED_RETRY_MS;
  expect(await picks()).not.toContain(model);
  access = true;
  t.clock.ms += SERVED_FRESH_MS;
  const [list, offered] = await Promise.all([settings(), picks()]);
  expect(list.find(m => m.id === model)?.enabled).toBe(true);
  expect(offered).toContain(model);
  expect(await allowed("p-own")).toBe(true);
  expect(asks.filter(f => f === "first")).toHaveLength(3);
  expect(await allowed("p-mem")).toBe(false);
  setRoomReader(t.hub.db, key => key === "xai:p-own" ? { limited: true } : undefined);
  expect(accounts.setup().runsOn({ hub: true }).kind).toBe("refused");
  expect(await picks()).toContain(model);
  expect(spawnProfile(t.hub, PROJECT, { kind: "write", model, reasoning: "max" })).toBe("grok-5-beta-max");
  for (const part of ["leads", "agents"]) await t.call("ai_picks_set", { part, pick: { model, reasoning: "low" } });
  setRoomReader(t.hub.db, () => undefined);
  access = undefined;
  t.clock.ms += SERVED_FRESH_MS;
  expect(await picks()).not.toContain(model);
  access = true;
  grokSigninChanged(t.hub, "p-own");
  expect(await picks()).toContain(model);
  connect("p-own", "second");
  expect(cachedServed(t.hub).xai).toBeUndefined();
  expect(await picks()).not.toContain(model);
  // Only a member has beta access. Neither the owner nor the workspace key may borrow it.
  connect("p-mem", "first");
  new ClaudeAccountStore(t.hub.db).putXaiKey({
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "key" }],
    updatedAt: new Date(t.clock.ms).toISOString(), updatedBy: { personId: "p-own", name: "Own" },
  });
  expect(await picks()).toContain(model);
  expect(await allowed("p-own")).toBe(false);
  expect(await allowed("p-mem")).toBe(true);
  expect(await grokBetaAllowed(t.hub, { kind: "hub" })).toBe(false);
  link(t.hub).can = () => true;
  const start = (payer: { hub: true } | { person: string }) => launch(t.hub, PROJECT.machineId, {
    projectId: PROJECT.projectId, prompt: "hello", profile: "medium", runtimeMode: "approval-required", clientRequestId: "beta",
  }, { model: [model, "max"], payer });
  await expect(start({ hub: true })).rejects.toThrow(/xAI key.*no access/i);

  // Now only the key lists the beta. A personal start must still be refused.
  connect("p-mem", "member");
  keyAccess = true;
  t.clock.ms += SERVED_FRESH_MS;
  expect(await picks()).toContain(model);
  expect(await grokBetaAllowed(t.hub, { kind: "hub" })).toBe(true);
  await expect(start({ person: "p-own" })).rejects.toThrow(/sign-in.*no access/i);
});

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

test("ai_picks_set: the workspace's by an owner or admin, a bot's own over it, null back to following it", async () => {
  const t = hub();
  const bot = { machineId: PROJECT.machineId, projectId: PROJECT.projectId };
  const fresh = await t.call<AiPicksGetOutput>("ai_picks_get", bot);
  expect(fresh).toMatchObject({ leads: { auto: true }, agents: { auto: true }, bot: {}, autoLead: { model: "claude-opus-5-6" } });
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

test("an empty memory leaves a new lead the available models and guidance for picking one", () => {
  const { hub: workspace } = hub();
  const { system } = renderLeadStart(PromptSet.defaults(), PROJECT, "Shop", leadModels(workspace, PROJECT), "", "", "", undefined);
  expect(system).toContain("The models this workspace has connected, strongest first:");
  expect(system).toContain("`claude-sonnet-5-5`");
  expect(system).toContain("Use the strongest for design");
  expect(system).toContain("Model and review rules in memory take precedence");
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

test("a Gemini key cannot offer Helium or move Auto off Astra, even if its API lists Helium", async () => {
  const t = hub([]);
  const model = "gemini-helium";
  const key = { sealedOn: [], updatedAt: "2026-12-31T10:00:00.000Z", updatedBy: { personId: "p-own", name: "Own" } };
  const accounts = new ClaudeAccountStore(t.hub.db);
  accounts.putGeminiKey(key);
  accounts.putOpenaiKey(key);
  const served = { claude: new Set<string>(), google: new Set([model]) };
  expect(runsOn(t.hub, undefined, "leads", served).model).toBe("gpt-6.3-astra");
  switches(t.hub).add(model);
  expect(offering(t.hub, served).models.some((m) => m.id === model)).toBe(false);
  // A key without a live list still runs Antigravity in key mode.
  await expect(t.call("ai_model_set", { model, enabled: true })).rejects.toThrow();
  await expect(t.call("ai_model_add", { company: "google", model })).rejects.toThrow("Google sign-in");
  await expect(t.call("ai_picks_set", { part: "leads", pick: { model, reasoning: "high" } })).rejects.toThrow();

  // Another person's sign-in doesn't change the account the workspace's lead runs on.
  const google = new ModelAccountStore(t.hub.db, providerFor("google")!);
  const signin = { connectedAt: key.updatedAt, plan: "Google AI Pro", sealedOn: [] };
  google.putSubscription("p-mem", signin);
  expect(runsOn(t.hub, undefined, "leads", { ...cachedServed(t.hub), ...served }).model).toBe("gpt-6.3-astra");
  await expect(t.call("ai_model_set", { model, enabled: true })).rejects.toThrow();
  await expect(t.call("ai_picks_set", { part: "leads", pick: { model, reasoning: "high" } })).rejects.toThrow();
  google.putSubscription("p-own", signin);
  accounts.removeGeminiKey();
  expect((await t.call<AiPicksGetOutput>("ai_picks_get", {})).models.some((m) => m.id === model)).toBe(true);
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

test("an agent runs on the model a person set, unless the lead names the one they asked for; on Auto the lead's pick runs", () => {
  const t = hub();
  const spawn = (model?: string) => {
    const { model: ran, effort } = profiles(t.hub).byName(spawnProfile(t.hub, PROJECT, { kind: "write", ...(model ? { model, reasoning: "high" } : {}) }))!;
    return [ran, effort];
  };
  expect(spawn("claude-haiku-5-5")).toEqual(["claude-haiku-5-5", "high"]);
  picks(t.hub).set(PROJECT, "agents", { model: "claude-sonnet-5-5", reasoning: "low" });
  expect(spawn()).toEqual(["claude-sonnet-5-5", "low"]);
  expect(spawn("claude-haiku-5-5")).toEqual(["claude-haiku-5-5", "high"]);
});

test("spawn_agent points an admin to a switched-off model even when none of its company's models are on", () => {
  const t = hub([]);
  new ClaudeAccountStore(t.hub.db).putGeminiKey({
    sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }],
    updatedAt: "2026-11-08T10:00:00.000Z",
    updatedBy: { personId: "p-own", name: "Own" },
  });
  switches(t.hub).set("gemini-4-neon", false);
  const ask = { kind: "write", model: "gemini-4-neon" } as const;
  const reason = "Gemini 4 Neon is switched off. Ask an admin to turn it on in Settings › AI & models › Available models › Google Antigravity. This workspace offers";
  expect(() => spawnProfile(t.hub, PROJECT, ask)).toThrow(reason);
  // Cloud checks endpoints separately. Its three-argument call keeps working until it passes the workspace.
  const agents = runsOn(t.hub, PROJECT, "agents");
  const workspace = offering(t.hub, {});
  expect(() => resolveRunsOn(ask, agents, workspace.models)).toThrow("Gemini 4 Neon is not among the models this workspace offers; it offers");
  expect(() => resolveRunsOn(ask, agents, workspace.models, undefined, workspace)).toThrow(reason);
});

test("spawn_agent keeps Claude's saved refusal when a model is switched off and back on", async () => {
  const t = hub([]);
  const model = "claude-opus-5-5";
  const spawn = () => spawnProfile(t.hub, PROJECT, { kind: "write", model });
  spawn();
  expect(profiles(t.hub).refuse(model, "9999", "model not available")).toBe(true);
  for (const enabled of [false, true]) {
    await t.call("ai_model_set", { model, enabled });
    expect(spawn).toThrow("Claude refused Opus 5.5: model not available");
  }
});

test("spawn_agent distinguishes a disconnected company, a model with no switch and an unknown name", () => {
  const t = hub([]);
  const spawn = (model: string) => spawnProfile(t.hub, PROJECT, { kind: "write", model });
  switches(t.hub).set("gemini-4-neon", false);
  expect(() => spawn("gemini-4-neon")).toThrow("Gemini 4 Neon is unavailable because Google Antigravity isn't connected. This workspace offers");
  expect(() => spawn("claude-opus-4-8")).toThrow("Opus 4.8 is not among the models this workspace offers; it offers");
  expect(() => spawn("gemini-unknown")).toThrow("gemini-unknown is not a model fleetd knows; it offers");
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
  expect(() => spawnProfile(t.hub, PROJECT, { kind: "write", model: "gpt-6.2-sol" })).toThrow(
    "GPT-6.2 Sol is not served by this workspace's OpenAI endpoint; it offers",
  );
});

test("Settings › AI's switches: only models switched on feed the pickers, the lead's Models list and Auto; owners and admins switch them", async () => {
  const t = hub([]);
  // The two newest Opus and the newest Fable start on; the rest of Claude's list is there, off.
  const listed = await t.call<AiModelsGetOutput>("ai_models_get", {}, MEMBER);
  expect(listed.canEdit).toBe(false);
  const claude = listed.companies.find((c) => c.company === "claude")!;
  expect(claude).toMatchObject({ connected: true, source: "fallback" });
  expect(claude.models.filter((m) => m.enabled).map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2"]);
  expect(claude.models.map((m) => m.id)).toContain("claude-sonnet-5-5");
  expect(claude.models.find((m) => m.id === "claude-mythos-5-2")).toMatchObject({ name: "Mythos 5.2", enabled: false });
  expect(listed.companies.find((c) => c.company === "google")!.models.filter((m) => m.enabled).map((m) => m.id)).toEqual(["gemini-4-neon"]);
  // Each company's newest flagship starts on too, so a connected OpenAI keeps its review council reviewer; and a newer
  // version that took an older model's row (GPT-6.3 Astra, GPT-6.2 Astra's), so it is pickable at once.
  expect(listed.companies.find((c) => c.company === "openai")!.models.filter((m) => m.enabled).map((m) => m.id)).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"]);
  expect([...defaultEnabled([{ id: "gpt-7-sol" }, { id: "gpt-6.2-sol" }, { id: "gpt-7-luna" }])]).toEqual(["gpt-7-sol"]);
  expect([...defaultEnabled([{ id: "claude-opus-5-5" }, { id: "claude-opus-5-7" }, { id: "claude-opus-5-6" }])]).toEqual(["claude-opus-5-7", "claude-opus-5-6"]);
  expect([...defaultEnabled([{ id: "gpt-7" }, { id: "gpt-6.2-astra" }, { id: "gpt-7-luna" }])]).toEqual(["gpt-7"]);

  const got = await t.call<AiPicksGetOutput>("ai_picks_get", {});
  expect(got.models.map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2"]);
  expect(leadModels(t.hub, PROJECT)).not.toContain("claude-sonnet-5-5");
  await expect(t.call("ai_picks_set", { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "high" } })).rejects.toThrow(
    /Sonnet 5\.5 is switched off in Settings › AI/,
  );
  await expect(t.call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true }, MEMBER)).rejects.toThrow(/Only the workspace's owners and admins/);
  await expect(t.call("ai_model_set", { model: "claude-opus-9", enabled: true })).rejects.toThrow(/not in this workspace's model lists/);

  await t.call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true });
  await t.call("ai_model_set", { model: "claude-opus-5-6", enabled: false });
  const off = await t.call<AiModelsGetOutput>("ai_model_set", { model: "claude-opus-5-5", enabled: false });
  expect(off.canEdit).toBe(true);
  expect(off.next).toMatch(/^Opus 5\.5 is off/);
  const now = await t.call<AiPicksGetOutput>("ai_picks_get", {});
  expect(now.models.map((m) => m.id)).toEqual(["claude-fable-5-2", "claude-sonnet-5-5"]);
  // Auto skips it too.
  expect(now.autoLead).toEqual({ model: "claude-fable-5-2" });
  expect(leadModels(t.hub, PROJECT)).toContain("`claude-sonnet-5-5`");
  expect(leadModels(t.hub, PROJECT)).not.toContain("`claude-opus-5-5`");
  expect(leadModels(t.hub, PROJECT)).not.toContain("`claude-opus-5-6`");
  expect(events(t.hub).page(0).events.filter((e) => e.type === "ai_models.changed").length).toBe(3);
});

test("a pick on a model switched off keeps running on it, shown off, and takes a new level; the migration keeps every picked model on", async () => {
  const t = hub([]);
  await t.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "claude-fable-5-2", reasoning: "high" } });
  await t.call("ai_model_set", { model: "claude-fable-5-2", enabled: false });
  expect(picks(t.hub).resolved(PROJECT, "agents")).toEqual({ model: "claude-fable-5-2", reasoning: "high" });
  expect(spawnProfile(t.hub, PROJECT, { kind: "write" })).toBe("claude-fable-5-2-high");
  const got = await t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(got.models.find((m) => m.id === "claude-fable-5-2")).toMatchObject({ off: true });
  expect(got.models.filter((m) => m.off !== true).map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
  // The workspace's view, with no pick on it, doesn't list it.
  expect((await t.call<AiPicksGetOutput>("ai_picks_get", {})).models.map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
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

test("ai_models_get names whose picks still use each model: the workspace's first, then each bot's lead and agents by name", async () => {
  const t = hub();
  store(t.hub).projectsUpsertMany(PROJECT.machineId, [
    { machineId: PROJECT.machineId, projectId: "p2", title: "Alpha", workspaceRoot: "/srv/alpha", lastActivityAt: "2026-11-08T10:00:00.000Z", threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
  ]);
  const alpha = { machineId: PROJECT.machineId, projectId: "p2" };
  await t.call("ai_picks_set", { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "high" } });
  await t.call("ai_picks_set", { ...PROJECT, part: "leads", pick: { model: "claude-haiku-5-5", reasoning: "high" } });
  await t.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: "claude-haiku-5-5", reasoning: "low" } });
  await t.call("ai_picks_set", { ...alpha, part: "agents", pick: { model: "claude-haiku-5-5", reasoning: "high" } });
  await t.call("ai_model_set", { model: "claude-haiku-5-5", enabled: false });
  const rows = (await t.call<AiModelsGetOutput>("ai_models_get", {})).companies.flatMap((c) => c.models);
  const row = (id: string) => rows.find((m) => m.id === id)!;
  expect(row("claude-haiku-5-5")).toMatchObject({ enabled: false, pinned: true, usedBy: ["Alpha's agents", "Shop's lead and agents"] });
  expect(row("claude-sonnet-5-5")).toMatchObject({ pinned: true, usedBy: ["the workspace's agents"] });
  expect(row("claude-fable-5-2").usedBy).toBeUndefined();
  // A caller who reads only another machine learns no bot's name or picks; the model still shows as pinned.
  const elsewhere = { ...MEMBER, grants: [{ role: "read" as const, machines: ["lab-z"] }] };
  const theirs = (await t.call<AiModelsGetOutput>("ai_models_get", {}, elsewhere)).companies.flatMap((c) => c.models);
  expect(theirs.find((m) => m.id === "claude-haiku-5-5")).toMatchObject({ pinned: true });
  expect(theirs.find((m) => m.id === "claude-haiku-5-5")?.usedBy).toBeUndefined();
  expect(theirs.find((m) => m.id === "claude-sonnet-5-5")?.usedBy).toEqual(["the workspace's agents"]);
});

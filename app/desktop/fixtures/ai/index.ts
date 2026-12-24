// Settings › AI & models on a hub that takes endpoints: nothing connected, only Claude, and all of Claude, OpenAI and
// Google, alone or with two endpoints; and those two at a limit and with a refused key, as a member reads them, and with
// one removed while the leads ran on its model.
import { answerGoogle, answerHub, bob, PEOPLE, sam } from "../admin/index.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { asText, isObject, type JsonObject } from "../kit/json.ts";
import { SAMPLE_MODELS } from "./models.ts";

const AT = "2026-10-19T09:00:00.000Z";
const sealedOn = [{ machineId: "devbox", fingerprint: "4f2a91c0" }];
const me = PEOPLE.sam;
const own = { kind: "person", personId: sam["personId"] as string };
/** Made up: a machine's public key, for a form that seals to it. */
const BOX_PUB_KEY = "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=";
const refused: JsonObject = { kind: "machine_login" };

type Built = "claude" | "google" | "openai";
const ALL: string[] = ["low", "medium", "high", "xhigh", "max"];
const model = (company: string, id: string, name: string, enabled: boolean, efforts: string[] = ALL, more: JsonObject = {}): JsonObject => ({ company, id, name, efforts, defaultEffort: "high", enabled, ...more });
const CATALOG: JsonObject[] = [
  model("claude", "claude-opus-5-6", "Opus 5.6", true, ALL, { speeds: ["fast"] }),
  model("claude", "claude-fable-5-2", "Fable 5.2", true),
  model("claude", "claude-sonnet-5-6", "Sonnet 5.6", true),
  model("claude", "claude-haiku-5-5", "Haiku 5.5", false),
  model("google", "gemini-4-neon", "Gemini 4 Neon", true, ALL.slice(0, 4)),
  model("google", "gemini-3.8-flash", "Gemini 3.8 Flash", false, ALL.slice(0, 3)),
  model("openai", "gpt-6.3-astra", "GPT-6.3 Astra", true, ALL, { speeds: ["fast"] }),
  model("openai", "gpt-6.2-sol", "GPT-6.2 Sol", true, ALL, { speeds: ["fast"] }),
];

/** A pick's model as the composer's picker reads it. */
const chip = (m: JsonObject): JsonObject => ({ model: m["id"] ?? null, name: m["name"] ?? null, efforts: m["efforts"] ?? null, speeds: m["speeds"] ?? [], ...(m["connection"] === undefined ? {} : { connection: m["connection"] }) });

function connect(f: Fixture, on: readonly Built[]): Fixture {
  const has = (c: Built) => on.includes(c);
  const signedIn = (plan?: string): JsonObject => ({ connectedAt: AT, sealedOn, ...(plan === undefined ? {} : { plan }) });
  const mine = (is: boolean, plan?: string): JsonObject => ({
    person: me,
    mayUseHubApi: true,
    ...(is ? { choice: "subscription", subscription: signedIn(plan), accounts: [{ account: own, ...signedIn(plan), room: 72 }], runsOn: { kind: "account", account: own } } : { runsOn: refused }),
  });
  const leads = (is: boolean): JsonObject => (is ? { kind: "account", account: own } : refused);
  f.drop("claude_accounts_get").answer("claude_accounts_get", undefined, {
    settings: { membersUseHubApi: true },
    leadsRunOn: leads(has("claude")),
    me: mine(has("claude")),
    people: [],
  });
  f.drop("model_accounts_get");
  for (const provider of ["google", "openai", "xai"] as const) {
    const is = provider !== "xai" && has(provider);
    f.answer("model_accounts_get", { provider }, { provider, settings: { membersUseHubApi: true }, leadsRunOn: leads(is), me: mine(is, provider === "google" ? "Google AI Pro" : "ChatGPT Pro") });
  }
  f.drop("openai_status").answer("openai_status", undefined, { keyIn: [] });
  answerGoogle(f, { machines: [{ machineId: "devbox", checked: true, ...(has("google") ? { signedIn: "Google AI Pro" } : {}) }], keyIn: [] });
  // The models and picks, on what is connected.
  const models = CATALOG.filter((m) => on.includes(m["company"] as Built));
  f.drop("ai_models_get").answer("ai_models_get", {}, {
    canEdit: true,
    companies: ["claude", "google", "openai", "xai"].map((company) => ({
      company,
      connected: on.includes(company as Built),
      source: "live",
      models: CATALOG.filter((m) => m["company"] === company).map(({ company: _c, ...m }) => m),
    })),
  });
  const first = models[0];
  const view: JsonObject = {
    leads: { auto: true },
    agents: { auto: true },
    ...(first === undefined ? {} : { autoLead: { model: asText(first["id"]) } }),
    models: models.filter((m) => m["enabled"] === true).map(({ enabled: _on, ...m }) => m),
  };
  f.drop("ai_picks_get").answer("ai_picks_get", {}, view);
  f.drop("ai_chip_catalog").answer("ai_chip_catalog", {}, { models: models.filter((m) => m["enabled"] === true).map(chip) });
  f.drop("ai_presets_get").answer("ai_presets_get", {}, { presets: [] });
  const projects = isObject(f.snapshot) && Array.isArray(f.snapshot["projects"]) ? f.snapshot["projects"].filter(isObject) : [];
  for (const p of projects) f.answer("ai_picks_get", { machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) }, { ...view, bot: {} });
  // The recommended setup for what is connected.
  const opus: JsonObject = { company: "claude", model: "claude-opus-5-6", name: "Opus 5.6" };
  const astra: JsonObject = { company: "openai", model: "gpt-6.3-astra", name: "GPT-6.3 Astra" };
  const neon: JsonObject = { company: "google", model: "gemini-4-neon", name: "Gemini 4 Neon" };
  f.drop("ai_setups_get").answer("ai_setups_get", {}, {
    canEdit: true,
    setups:
      on.length === 0
        ? []
        : on.length === 1
          ? [{ id: "claude", companies: ["claude"], lead: opus, agents: [opus], reviews: [opus], reviewed: "One for normal changes\nTwo for risky changes", rules: ["Agents run on Opus 5.6."] }]
          : [{ id: "claude-openai-google", companies: ["claude", "openai", "google"], lead: opus, agents: [opus, astra], reviews: [neon, opus, astra], reviewed: "One, not the writer's model\nNeon and one more for risky changes", rules: ["Agents run on Opus 5.6 or GPT-6.3 Astra."] }],
  });
  return f;
}

const KIMI = "moonshotai/kimi-k3";
/** On in the long list: more than a menu shows at once. */
const ON = new Set([KIMI, "deepseek/deepseek-v4.1-flash-1214", "mistralai/mistral-5-flash", "prime-intellect/intellect-4", "meta/muse-glimmer-1.5", "nex-agi/nex-ic", "qwen/qwen3.8-max", "z-ai/glm-5.3", "minimax/minimax-m3", "x-ai/grok-4.7", "google/gemini-helium"]);

const LONG = "a1b2c3d4";
const SHORT = "e5f6a7b8";
const endpointModel = (id: string, m: JsonObject & { id: string }): JsonObject => {
  const efforts = (m["efforts"] as string[] | undefined) ?? ALL.slice(0, 3);
  return { model: `@${id}/${m.id}`, name: m.id, defaultEffort: efforts.includes("high") ? "high" : (efforts.at(-1) ?? "high"), enabled: false, tools: true, ...m, efforts };
};

const long: JsonObject[] = SAMPLE_MODELS.map(([id, name, maker, context, input, output, levels, reasons]) => {
  const said = Array.from(levels).flatMap((i) => ALL[Number(i)] ?? []);
  return endpointModel(LONG, {
    id,
    name,
    maker,
    context,
    ...(input < 0 ? { priceVaries: true } : { price: { input, output } }),
    ...(said.length > 0 || reasons === 0 ? { efforts: said, effortsSaid: said } : {}),
    enabled: ON.has(id),
    ...(id === KIMI ? { usedBy: ["Leads"] } : {}),
  });
});
const short: JsonObject[] = [
  endpointModel(SHORT, { id: KIMI, name: "Kimi K3", context: 262_144, enabled: true }),
  endpointModel(SHORT, { id: "accounts/acme/models/glm-5p3", name: "GLM 5.3", context: 204_800, enabled: true }),
  endpointModel(SHORT, { id: "accounts/acme/models/support-tuned-2", context: 131_072, contextSet: true, typed: true, enabled: true }),
  endpointModel(SHORT, { id: "accounts/acme/models/deepseek-v4p1", name: "DeepSeek V4.1" }),
  endpointModel(SHORT, { id: "accounts/acme/models/embed-large", name: "Embed Large", context: 32_000, tools: false }),
];

type Trouble = { long?: JsonObject; short?: JsonObject };
/** Two endpoints: one that lists hundreds of models with their prices, one that lists a few and no price. */
function endpoints(f: Fixture, { trouble = {}, canEdit = true }: { trouble?: Trouble; canEdit?: boolean } = {}): Fixture {
  const own = (models: JsonObject[]) => models.filter((m) => m["enabled"] === true || m["typed"] === true);
  const make = (id: string, name: string, address: string, models: JsonObject[], problem: JsonObject | undefined): JsonObject => ({
    id,
    name,
    address,
    hasKey: true,
    kinds: ["chat"],
    listed: models.length,
    models: own(models),
    testedAt: AT,
    ...(problem === undefined ? {} : { problem }),
  });
  const list = [make(SHORT, "Fireworks", "https://api.fireworks.ai/inference/v1", short, trouble.short), make(LONG, "OpenRouter", "https://openrouter.ai/api/v1", long, trouble.long)];
  f.drop("ai_connections_get").answer("ai_connections_get", {}, { canEdit, connections: list });
  f.answer("ai_connection_models_get", { connectionId: LONG }, { models: long });
  f.answer("ai_connection_models_get", { connectionId: SHORT }, { models: short });
  for (const c of list) {
    const { problem: _gone, ...well } = c;
    const all = c["id"] === LONG ? long : short;
    f.answer("ai_connection_test", { connectionId: c["id"] as string }, { connection: well }, 800);
    for (const m of all) f.answer("ai_connection_model_set", { connectionId: c["id"] as string, id: m["id"] as string }, { connection: c });
  }
  // The pickers offer what is on, each under its endpoint.
  const picks = list.flatMap((c) =>
    (c["models"] as JsonObject[]).map((m) => ({
      company: `@${asText(c["id"])}`,
      id: m["model"],
      name: m["name"],
      efforts: m["efforts"],
      defaultEffort: m["defaultEffort"],
      connection: { id: c["id"], name: c["name"], model: m["id"], ...(m["maker"] === undefined ? {} : { maker: m["maker"] }) },
    })),
  ) as JsonObject[];
  for (const a of f.answers("ai_picks_get")) {
    const view = a.output as JsonObject;
    a.output = { ...view, leads: { model: `@${LONG}/${KIMI}`, reasoning: "high" }, models: [...(view["models"] as JsonObject[]), ...picks] };
  }
  for (const a of f.answers("ai_chip_catalog")) a.output = { models: [...((a.output as JsonObject)["models"] as JsonObject[]), ...picks.map(chip)] };
  return f;
}

/** Flags and variables of the coding tools; `trouble`: a flag a newer tool refuses, and a value a computer lacks. */
function options(f: Fixture, { trouble = false, canEdit = true }: { trouble?: boolean; canEdit?: boolean } = {}): Fixture {
  if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "tool_options"] };
  const machine = isObject(f.snapshot) && Array.isArray(f.snapshot["machines"]) && isObject(f.snapshot["machines"][0]) ? asText(f.snapshot["machines"][0]["machineId"]) : "devbox";
  const tool = (id: string, name: string, flags = "", variables: JsonObject[] = [], more: JsonObject = {}): JsonObject => ({ tool: id, name, flags, variables, ...more });
  const tools = [
    tool("claude", "Claude Code", "--max-turns 200 --betas context-1m", [{ name: "HTTPS_PROXY" }, { name: "MAX_MCP_OUTPUT_TOKENS" }]),
    tool("codex", "Codex", "-c tool_output_token_limit=20000 --no-alt-screen", [{ name: "HTTPS_PROXY", ...(trouble ? { missingOn: [machine] } : {}) }], trouble ? { dropped: [{ machineId: machine, names: ["--no-alt-screen"], at: AT }] } : {}),
    tool("antigravity", "Antigravity"),
    tool("grok", "Grok Build"),
    tool("opencode", "OpenCode"),
  ];
  f.drop("tool_options_get").answer("tool_options_get", {}, { canEdit, tools });
  f.answer("tool_options_set", undefined, { tool: tools[1] ?? {}, failure: "error: unexpected argument '--no-colour' found", next: "Nothing was saved." }, 900);
  return f;
}

export default defineGroup({
  fixtures: (base) => {
    const made = (name: string, note: string, on: readonly Built[], me: "owner" | "member" = "owner"): Fixture => {
      const f = Fixture.from(base("typical"), name, note);
      if (me === "member") answerHub(f, bob, false);
      else answerHub(f);
      if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "ai_chips", "ai_connections"] };
      // A machine that takes sealed keys, as every running one is.
      if (isObject(f.snapshot) && Array.isArray(f.snapshot["machines"])) f.snapshot["machines"] = f.snapshot["machines"].map((m) => (isObject(m) ? { ...m, boxPubKey: BOX_PUB_KEY } : m));
      connect(f, on);
      f.answer("ai_connections_get", {}, { canEdit: me === "owner", connections: [] });
      f.answer("ai_connection_add", undefined, { failure: { at: "address", text: "Can't reach this address" } }, 600);
      return f;
    };
    const all = ["claude", "openai", "google"] as const;
    const removed = endpoints(made("ai-endpoint-removed", "The leads' model went with its endpoint", all));
    for (const a of removed.answers("ai_picks_get")) {
      const view = a.output as JsonObject;
      a.output = { ...view, leads: { auto: true }, lost: [{ part: "leads", was: "Kimi K3 on Acme" }] };
    }
    const member = endpoints(made("ai-endpoints-member", "Two endpoints as a member reads them", all, "member"), { canEdit: false });
    for (const tool of ["ai_models_get", "ai_setups_get"]) for (const a of member.answers(tool)) a.output = { ...(a.output as JsonObject), canEdit: false };
    return [
      made("ai-none", "AI & models with nothing connected", []),
      made("ai-claude", "AI & models with only Claude connected", ["claude"]),
      made("ai-several", "AI & models with Claude, OpenAI and Google connected", all),
      endpoints(made("ai-endpoints", "Two endpoints beside Claude, OpenAI and Google", all)),
      endpoints(made("ai-endpoints-paused", "One endpoint at its limit, the other refusing its key", all), {
        trouble: {
          long: { kind: "limit", since: AT, until: "2026-10-19T14:20:00.000Z", text: "OpenRouter is at its limit" },
          short: { kind: "key", since: AT, text: "Fireworks refuses the key" },
        },
      }),
      member,
      removed,
      options(endpoints(made("ai-options", "Flags and variables of the coding tools", all))),
      options(endpoints(made("ai-options-dropped", "A flag a newer Codex refuses", all)), { trouble: true }),
      options(endpoints(made("ai-options-member", "Flags and variables as a member reads them", all, "member"), { canEdit: false }), { canEdit: false }),
    ];
  },
});

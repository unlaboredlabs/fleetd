// The custom providers prototype (Settings › AI & models): one workspace with nothing connected, one with only Claude,
// and one with Claude, OpenAI and Google. What the prototype adds (OpenRouter, own addresses, options per tool) is
// sample data of the app's own (src/renderer/screens/settings/endpoints/store.ts): no hub answers it yet.
import { answerGoogle, answerHub, PEOPLE, sam } from "../admin/index.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { asText, isObject, type JsonObject } from "../kit/json.ts";
import { firstProject } from "../kit/chat.ts";
import { arr, obj } from "../kit/stress.ts";

const AT = "2026-10-19T09:00:00.000Z";
const sealedOn = [{ machineId: "devbox", fingerprint: "4f2a91c0" }];
const me = PEOPLE.sam;
const own = { kind: "person", personId: sam["personId"] as string };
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

/** What the clip asks the bot once it runs on an endpoint's model, and its first reply as it streams in. */
export const ASK = "What's left before we ship the new invoice email?";
const REPLY = ["Two things.", " The Danish and Dutch texts need a last read,", " and the preview link still opens the old email.", "\n\nI can put one agent on each now.", " Go?"];

/** The bot's first reply to ASK, a piece at a time as a hub sends one. */
function firstReply(f: Fixture): Fixture {
  const ref = firstProject(f);
  const projectRef: JsonObject = { ...ref };
  const page = obj(f.output("chat_history", { projectRef }));
  const seq = Number(arr(page["messages"]).filter(isObject).at(-1)?.["seq"]);
  const base = (n: number, author: string, text: string, state: string, over: JsonObject = {}): JsonObject => ({ messageId: `m${String(n)}`, projectRef, seq: n, author, text, attachments: [], createdAt: f.now, state, ...over });
  const said = (text: string, state: string): JsonObject => ({
    seq: 1,
    at: f.now,
    type: "chat.message",
    summary: "The lead in the chat",
    ...ref,
    data: { projectRef, messageId: `m${String(seq + 2)}`, seq: seq + 2, author: "lead", state, message: base(seq + 2, "lead", text, state) },
  });
  const turn = (leadWorking: boolean): JsonObject => ({ seq: 1, at: f.now, type: "chat.waiting", summary: "The lead's turn", ...ref, data: { projectRef, needsYou: false, leadWorking, lastSeq: seq + 1, lastMessageAt: f.now } });
  f.answer("chat_send", { text: ASK }, { message: base(seq + 1, "human", ASK, "final", { by: "laptop", clientRequestId: "ai-1", delivery: "turn" }) });
  let offset = 0;
  return f.then("chat_send", { text: ASK }, {
    frames: [
      { ms: 0, kind: "event", payload: turn(true) },
      { ms: 1500, kind: "event", payload: said("", "streaming") },
      ...REPLY.map((append, i) => {
        const at = offset;
        offset += append.length;
        return { ms: 1600 + i * 260, kind: "chat_delta" as const, payload: { projectRef, messageId: `m${String(seq + 2)}`, seq: seq + 2, offset: at, append } };
      }),
      { ms: 3000, kind: "event", payload: said(REPLY.join(""), "final") },
      { ms: 3050, kind: "event", payload: turn(false) },
    ],
  });
}

export default defineGroup({
  fixtures: (base) => {
    const made = (name: string, note: string, on: readonly Built[]): Fixture => {
      const f = Fixture.from(base("typical"), name, note);
      answerHub(f);
      return firstReply(connect(f, on));
    };
    return [
      made("ai-none", "AI & models with nothing connected", []),
      made("ai-claude", "AI & models with only Claude connected", ["claude"]),
      made("ai-several", "AI & models with Claude, OpenAI and Google connected", ["claude", "openai", "google"]),
    ];
  },
});

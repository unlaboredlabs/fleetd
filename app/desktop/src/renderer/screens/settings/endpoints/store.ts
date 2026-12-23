// The endpoints prototype's data: sample endpoints, their models and the options per tool, kept in the page only. No hub
// serves any of it yet. localStorage `fleetd.proto.ai` turns it on: "new" (the design), "models" (the direction not
// taken), and after a space what is set up: "new several", "new broken". Without it the page is as it is on main.
import { useSyncExternalStore } from "react";
import type { AiModel, AiPick, Effort } from "../../../../shared/contracts";
import { SAMPLE_MODELS } from "./sampleModels";

export const LEVELS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export type Speaks = "chat" | "responses" | "messages";

/** The tools fleetd runs models with. A page names one only where a person sets something on it. */
export type Tool = "claude-code" | "codex" | "opencode";
export const TOOL_NAME: Record<Tool, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };
/** What can run a model of an endpoint, by what the endpoint speaks. OpenCode takes all three; Codex wants Responses;
 * Claude Code wants Messages and, by Anthropic's own page, a Claude model. */
export const toolsFor = (speaks: readonly Speaks[], model: string): Tool[] => ["opencode", ...(speaks.includes("messages") && model.includes("claude") ?(["claude-code"] as const) : []), ...(speaks.includes("responses") ? (["codex"] as const) : [])];

export interface EndpointModel {
  readonly id: string;
  readonly name: string;
  /** Who made it, where the endpoint says so. */
  readonly maker?: string | undefined;
  readonly context?: number | undefined;
  readonly price?: readonly [input: number, output: number] | undefined;
  /** The levels it takes; `said` when the endpoint's list says them. */
  readonly levels: readonly Effort[];
  readonly said: readonly Effort[] | undefined;
  readonly on: boolean;
  readonly tool?: Tool | undefined;
  /** Why it can't run now. */
  readonly gone?: string | undefined;
}

export interface Endpoint {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly speaks: readonly Speaks[];
  readonly models: readonly EndpointModel[];
  readonly problem?: { readonly text: string; readonly short: string; readonly fix: "key" | "test" } | undefined;
}

export interface Option {
  readonly key: number;
  readonly name: string;
  readonly value: string;
  /** The Vault variable the value comes from. */
  readonly vault?: string | undefined;
  /** A flag the tool stopped knowing after an update: it runs without it. */
  readonly dropped?: boolean | undefined;
}
export type OptionKind = "flags" | "variables";
export type Options = Readonly<Record<OptionKind, readonly Option[]>>;

export interface State {
  readonly look: "new" | "today" | "models";
  readonly endpoints: readonly Endpoint[];
  readonly options: Readonly<Record<Tool, Options>>;
  readonly picks: Readonly<Record<string, AiPick | null>>;
}

const NO_OPTIONS: Options = { flags: [], variables: [] };
let keys = 0;
const option = (name: string, value: string, vault?: string): Option => ({ key: ++keys, name, value, vault });
export const emptyOption = (): Option => option("", "");

const ON = new Set(
  `anthropic/claude-opus-5.6 anthropic/claude-sonnet-5.6 anthropic/claude-haiku-5.5 deepseek/deepseek-v4.1-flash deepseek/deepseek-v4.1-flash-1214 deepseek/deepseek-v4-pro-0813 deepseek/deepseek-v4-flash-vision-exp
  google/gemini-4-neon google/gemini-4-hydrogen google/gemini-4-argon google/gemini-3.8-flash google/gemini-helium meta/muse-glimmer-1.5 meta/muse-ember-1.1 meta/muse-spark-1.3 meta/muse-wonder minimax/minimax-m4 minimax/minimax-m3.1-flash
  mistralai/mistral-5-flash mistralai/mistral-5-nano mistralai/mistral-large-4-0 moonshotai/kimi-k3.1-pro moonshotai/kimi-k3 nvidia/nemotron-3.5-lightning openai/gpt-6.3-astra openai/gpt-6.2-sol openai/gpt-6-luna qwen/qwen4-35b-a3b
  qwen/qwen4-max qwen/qwen3.8-max-prime qwen/qwen3.8-flash qwen/qwen3.8-27b x-ai/grok-4.7 thinkingmachines/inkling-2-mini thinkingmachines/inkling-2-small z-ai/glm-5.4 z-ai/glm-5.3 z-ai/glm-5.3-flash stepfun/step-5 xiaomi/mimo-v2.6-flash-mopd`.split(/\s+/u),
);

function openRouterModels(on: ReadonlySet<string>): EndpointModel[] {
  return SAMPLE_MODELS.map(([id, name, maker, context, input, output, levels, reasons]) => {
    const said = reasons === 0 ? [] : levels === "" ? undefined : Array.from(levels, (i) => LEVELS[Number(i)] as Effort);
    return { id, name, maker, context, price: [input, output], levels: said ?? ["low", "medium", "high"], said, on: on.has(id) };
  });
}

const own = (id: string, on: boolean, more: Partial<EndpointModel> = {}): EndpointModel => ({ id, name: id, levels: ["low", "medium", "high"], said: undefined, on, ...more });

/** What the sample endpoints answer to a test, by their address. */
function sampleOf(address: string, model?: string, context?: number): Pick<Endpoint, "speaks" | "models"> {
  if (model !== undefined && model !== "") return { speaks: ["chat"], models: [own(model, true, { context })] };
  if (address.includes("openrouter")) return { speaks: ["chat", "responses", "messages"], models: openRouterModels(new Set()) };
  return { speaks: ["chat"], models: [own("acme-coder-32b", false, { context: 262144 }), own("qwen4-35b-a3b", false, { context: 131072 }), own("glm-5.4-fp8", false)] };
}

const slug = (name: string): string => name.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-").replaceAll(/^-|-$/gu, "");

function start(): State {
  const [look = "", set = ""] = (localStorage.getItem("fleetd.proto.ai") ?? "").split(" ");
  const base: State = { look: look === "new" || look === "models" ? look : "today", endpoints: [], options: { "claude-code": NO_OPTIONS, codex: NO_OPTIONS, opencode: NO_OPTIONS }, picks: {} };
  if (set !== "several" && set !== "broken") return base;
  const broken = set === "broken";
  return {
    ...base,
    endpoints: [
      { id: "openrouter", name: "OpenRouter", address: "https://openrouter.ai/api/v1", speaks: ["chat", "responses", "messages"], models: openRouterModels(ON), problem: broken ? { text: "OpenRouter refuses the key", short: "Key refused", fix: "key" } : undefined },
      {
        id: "acme-inference",
        name: "Acme inference",
        address: "https://inference.acme.internal/v1",
        speaks: ["chat"],
        models: [own("acme-coder-32b", true, { context: 262144 }), own("qwen4-35b-a3b", true, { levels: [], context: 131072, ...(broken ? { gone: "The endpoint no longer lists it" } : {}) }), own("glm-5.4-fp8", false)],
        problem: broken ? { text: "No answer since 14:20", short: "No answer", fix: "test" } : undefined,
      },
    ],
    options: {
      ...base.options,
      "claude-code": {
        flags: [{ ...option("--fallback-model", "sonnet"), dropped: broken }],
        variables: [option("BASH_DEFAULT_TIMEOUT_MS", "600000"), option("NPM_TOKEN", "", "NPM_TOKEN")],
      },
    },
  };
}

let state: State | undefined;
let from: string | null = null;
const listeners = new Set<() => void>();
const read = (): State => {
  const now = localStorage.getItem("fleetd.proto.ai");
  if (state === undefined || now !== from) {
    from = now;
    state = start();
  }
  return state;
};
const change = (next: (s: State) => State): void => {
  state = next(read());
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export const useProto = (): State => useSyncExternalStore(subscribe, read);

const editEndpoint = (id: string, edit: (e: Endpoint) => Endpoint) => change((s) => ({ ...s, endpoints: s.endpoints.map((e) => (e.id === id ? edit(e) : e)) }));

export const editModel = (id: string, model: string, edit: Partial<EndpointModel>): void => editEndpoint(id, (e) => ({ ...e, models: e.models.map((m) => (m.id === model ? { ...m, ...edit } : m)) }));
export const addModel = (id: string, model: string): void => editEndpoint(id, (e) => ({ ...e, models: [own(model, false), ...e.models] }));
export const removeEndpoint = (id: string): void => change((s) => ({ ...s, endpoints: s.endpoints.filter((e) => e.id !== id) }));
export const setOptions = (tool: Tool, options: Options): void => change((s) => ({ ...s, options: { ...s.options, [tool]: options } }));
export const setPick = (key: string, pick: AiPick | null): void => change((s) => ({ ...s, picks: { ...s.picks, [key]: pick } }));

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** What a person types as an address, as the test tries it: a scheme, and no slash at its end. */
export const wholeAddress = (typed: string): string => {
  const bare = typed.trim().replace(/\/+$/u, "");
  const schemed = bare === "" || /^https?:\/\//u.test(bare) ? bare : `https://${bare}`;
  return /^https:\/\/openrouter\.ai$/u.test(schemed) ? `${schemed}/api/v1` : schemed;
};

/** A name for an address: the site's own word for a public one, else its host. */
export const nameFor = (typed: string): string => {
  let host: string;
  try {
    host = new URL(wholeAddress(typed)).hostname;
  } catch {
    return "";
  }
  if (!host.includes(".")) return host;
  if (host === "openrouter.ai") return "OpenRouter";
  if (host.endsWith("fireworks.ai")) return "Fireworks";
  return host;
};

export type Step = "answers" | "key" | "model";
export type Failure = { at: "address" | "key" | "model"; text: string };
export type Tested = { ok: true; id: string } | ({ ok: false } & Failure);

/** The one test before an endpoint is saved: does the address answer, does the key work, and does a model reply to one
 * token. What it speaks is found by asking each way; the model is one it lists, or the one typed where it lists none. */
export async function testAndSave(input: { id?: string | undefined; name: string; address: string; key: string; model?: string | undefined; context?: number | undefined }, onStep: (s: Step) => void): Promise<Tested> {
  const address = wholeAddress(input.address);
  await wait(650);
  if (address.includes("10.0.4.20") || address.includes("infernce")) return { ok: false, at: "address", text: "Nothing answers at this address" };
  onStep("answers");
  await wait(600);
  if (/old|expired|wrong/u.test(input.key)) return { ok: false, at: "key", text: "The endpoint refused this key" };
  onStep("key");
  await wait(600);
  const model = input.model?.trim() ?? "";
  if (address.includes("gateway") && model === "") return { ok: false, at: "model", text: "It lists no models, so the test needs one" };
  onStep("model");
  await wait(450);
  const id = input.id ?? slug(input.name);
  const sample = sampleOf(address, model, input.context);
  change((s) => {
    const was = s.endpoints.find((e) => e.id === id);
    const next: Endpoint = was === undefined ? { id, name: input.name, address, ...sample } : { ...was, name: input.name, address, problem: undefined };
    return { ...s, endpoints: was === undefined ? [...s.endpoints, next] : s.endpoints.map((e) => (e.id === id ? next : e)) };
  });
  return { ok: true, id };
}

/** The least context a model may have: under it a tool tidies a chat over and over, and each time costs. */
const LEAST = 32_000;
/** A context size as typed: a number, or why it can't be one. */
export const contextOf = (typed: string): { ok: true; tokens: number } | { ok: false; text: string } => {
  const n = Number(typed.replaceAll(/[\s,.]/gu, ""));
  return !(n > 0) ? { ok: false, text: "A number" } : n < LEAST ? { ok: false, text: "At least 32,000" } : { ok: true, tokens: n };
};

/** An endpoint's models that are on, as the pickers list them: the endpoint's name is their company. */
export const pickable = (endpoints: readonly Endpoint[]): AiModel[] =>
  endpoints.flatMap((e) =>
    e.models
      .filter((m) => m.on)
      .map((m) => {
        const efforts = [...m.levels];
        return { id: `${e.id}:${m.id}`, name: m.name, company: e.name, efforts, defaultEffort: efforts.includes("high") ? "high" : (efforts.at(-1) ?? "high") };
      }),
  );

/** Whose model it is, for a menu inside one endpoint. */
export const makerOf = (endpoints: readonly Endpoint[], model: AiModel): string | undefined => {
  const e = endpoints.find((x) => model.id.startsWith(`${x.id}:`));
  return e?.models.find((m) => `${e.id}:${m.id}` === model.id)?.maker;
};

export const optionCount = (o: Options): number => o.flags.length + o.variables.length;

/** What fleetd sets itself on a tool: where a person sets it instead, or that it stays fleetd's, in a few words. */
const MODEL = "Set by the model you pick";
const APPROVALS = "Set by each bot's approvals";
const CONNECTIONS = "Set in Connections";
const PROVIDER = "Set in the provider";
const HELPERS = "fleetd runs helpers itself";
const OWN = "fleetd sets this for each agent";
const VERSION = "fleetd picks the version";
const UNSAFE = "Not safe on a shared computer";
const FIXED: Record<Tool, readonly (readonly [RegExp, string])[]> = {
  "claude-code": [
    [/^(--(model|effort|thinking)|ANTHROPIC_(MODEL|DEFAULT_.*)|CLAUDE_CODE_EFFORT_LEVEL)$/u, MODEL],
    [/^--(permission-mode|permission-prompt-tool|(allow-)?dangerously-skip-permissions|allowed-?tools|disallowed-?tools|tools)$/iu, APPROVALS],
    [/^--(mcp-config|strict-mcp-config)$/u, CONNECTIONS],
    [/^--agents?$/u, HELPERS],
    [/^(-[prc]|--(print|output-format|input-format|verbose|include-partial-messages|resume|continue|session-id|fork-session|settings|setting-sources|(append-)?system-prompt(-file)?|worktree))$/u, OWN],
    [/^(ANTHROPIC_(BASE_URL|API_KEY|AUTH_TOKEN|CUSTOM_HEADERS)|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_.*)$/u, PROVIDER],
    [/^DISABLE_AUTOUPDATER$/u, VERSION],
    [/^(DISABLE_(AUTO_)?COMPACT|CLAUDE_CODE_AUTO_COMPACT_WINDOW)$/u, OWN],
    [/^CLAUDE_CODE_DISABLE_BACKGROUND_TASKS$/u, HELPERS],
    [/^CLAUDE_(CONFIG_DIR|ENV_FILE)$/u, OWN],
  ],
  codex: [
    [/^(-m|--model)$/u, MODEL],
    [/^(-[as]|--(sandbox|ask-for-approval|full-auto|yolo|dangerously-bypass-approvals-and-sandbox))$/u, APPROVALS],
    [/^(OPENAI_(API_KEY|BASE_URL)|CODEX_API_KEY)$/u, PROVIDER],
    [/^(CODEX_HOME|-c|--(config|profile|cd))$/u, OWN],
  ],
  opencode: [
    [/^(-m|--model|--variant)$/u, MODEL],
    [/^OPENCODE_PERMISSION$/u, APPROVALS],
    [/^--agent$/u, HELPERS],
    [/^(OPENCODE_(CONFIG.*|DB)|--(port|hostname|session|continue|attach|dir))$/u, OWN],
    [/^OPENCODE_DISABLE_AUTOUPDATE$/u, VERSION],
  ],
};
/** Kept from every tool. */
const EVERY: readonly (readonly [RegExp, string])[] = [
  [/^(HOME|PATH|SHELL|TMPDIR|FLEETD_.*)$/u, OWN],
  [/^(LD_.*|DYLD_.*|NODE_OPTIONS|BUN_OPTIONS|BASH_ENV|NODE_TLS_REJECT_UNAUTHORIZED|GIT_SSH_COMMAND)$/u, UNSAFE],
  [/^(ANTHROPIC|OPENAI|XAI|GEMINI|GOOGLE|OPENROUTER)_(API_KEY|BASE_URL|AUTH_TOKEN)$/u, PROVIDER],
];

/** A variable whose name says its value is secret: it goes to the Vault. */
export const isSecret = (name: string): boolean => /(TOKEN|KEY|SECRET|PASSWORD)$/iu.test(name.trim());

/** Flags the tool no longer takes. */
export const droppedCount = (o: Options): number => o.flags.filter((f) => f.dropped === true).length;

/** One real start with a new flag before it is kept: a tool stops at a flag it doesn't know, so no agent ever meets it. */
export async function tryFlag(tool: Tool, name: string): Promise<string | undefined> {
  await wait(900);
  return /modle|bogus/u.test(name) ? `${TOOL_NAME[tool]} doesn't know this flag` : undefined;
}

export function refusal(tool: Tool, kind: OptionKind, name: string): string | undefined {
  const typed = name.trim();
  if (typed === "") return undefined;
  return [...EVERY, ...FIXED[tool]].find(([is]) => is.test(typed))?.[1] ?? (kind === "flags" ? (typed.startsWith("-") ? undefined : "A flag starts with --") : /^[A-Za-z_][A-Za-z0-9_]*$/u.test(typed) ? undefined : "Letters, numbers and _ only");
}

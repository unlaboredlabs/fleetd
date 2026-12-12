// OpenAI's models through fx.sh (`fx acp`) as a session's agent, wherever it runs (this machine, or a box: fleetd hosted
// imports it as `fleetd/box/fx`): which profiles run on it, fx's argv, home and environment, the ACP spec the session's
// host drives it with (./host/acp.ts), the sign-in's command, and what fx's errors mean. Box side (docs/CONTRIBUTING.md
// "The package"): what reads this machine (the installed fx, its install) is ./fx.ts.
//
// fx runs on a ChatGPT sign-in (`fx login codex`, kept as FX_HOME/chatgpt-auth.json) or on an OpenAI API key with an
// endpoint of its own (`OPENAI_API_KEY`, `OPENAI_BASE_URL`), as its home's settings.json says.
import { createHash } from "node:crypto";
import type { Effort } from "../../shared/contracts.ts";
import { effortsOf } from "../../shared/efforts.ts";
import type { RunFailure } from "../../shared/sessions.ts";
import { type AcpSpec, mcpServers } from "./antigravity_spec.ts";
export { signInUrl } from "./sign_in_url.ts";

type Env = Record<string, string>;

export const RUNNER = "fx";
/** The fx fleetd was tested with, and installs (what a box pins). */
export const TESTED = "0.0.18";
/** fx's release for a platform (`linux-x86_64`, `macos-aarch64`, …) and its sha256, from releases.fx.sh. */
export const RELEASE = {
  version: TESTED,
  url: (platform: string) => `https://releases.fx.sh/v${TESTED}/fx-${platform}.tar.gz`,
  sha256: {
    "linux-x86_64": "e4912040c1fb2a1cda4162fd8f40fc66aa80a1a0a306af6332b5426bdcac99b6",
    "linux-aarch64": "432a343b7d0fb15dce454ab1e100401df1ee4f01fb1e689a64557e6b9a57ece5",
    "macos-aarch64": "f37eea7eaf248f7a75765fc3f71be77bcfbc43eaef5cbe76d721dadb97479cfe",
    "macos-x86_64": "becc6f68d42ff20606cd783b72630287ab92bc6eef2d700ed39de17d52b7dd3e",
  } as Record<string, string>,
};
/** fx's name for a machine in its releases. */
export const platform = (os: string, arch: string) => `${os === "darwin" ? "macos" : "linux"}-${arch === "arm64" ? "aarch64" : "x86_64"}`;

/** A profile's model that runs any model fx offers its account (hub/projects/profiles.ts OPENAI_MODELS lists the usual
 * ones): `openai/gpt-6.2-sol`. */
export const PREFIX = "openai/";

/** The model `fx` takes for a profile's model; undefined when it isn't OpenAI's. */
export function fxModel(model: string): string | undefined {
  if (model.startsWith(PREFIX)) return model.slice(PREFIX.length) || undefined;
  return /^gpt-\S+$/.test(model) ? model : undefined;
}

export const KEY_ENV = "OPENAI_API_KEY";
export const ENDPOINT_ENV = "OPENAI_BASE_URL";
/** The internal env var the workspace's OpenAI key reaches the session host in (settings.json
 * `providers.openai.auth.env`), kept separate from `OPENAI_API_KEY` so a bot's own `OPENAI_API_KEY` reaches its shell
 * commands without hijacking fx. The host takes it out of fx's environment and serves fx a relay that adds it
 * (./host/fx_relay.ts), so fx's shell commands never see it. */
export const AUTH_ENV = "FLEETD_FX_API_KEY";
export const DEFAULT_ENDPOINT = "https://api.openai.com/v1";
/** fx's home: its settings, its sign-in and its sessions. */
export const HOME_ENV = "FX_HOME";
/** The ChatGPT sign-in in fx's home: one JSON object, which fx rewrites (a new file) when it renews it. */
export const SIGNIN_FILE = "chatgpt-auth.json";
export const SETTINGS_FILE = "settings.json";
/** What a home holds beside the sign-in that never goes to another machine: fx's lock, logs and caches. Only the
 * sign-in file and settings.json move. */
export const PORTABLE = [SIGNIN_FILE, SETTINGS_FILE];

/** fx's own control variables that no bot variable may overwrite. */
const FX_CONTROL_VARS = [HOME_ENV, "FX_MODEL", "FX_PROVIDER", "FX_AUTO_UPGRADE", "CODEX_HOME", "FX_TEST_CHATGPT_TOKEN_URL", AUTH_ENV];
const RESERVED_OS_VARS = ["HOME", "PATH", "USER", "TMPDIR", "TMP", "TEMP"];
/** Machine credentials and fx settings a session never takes from the machine's environment: the sign-in runs on the
 * person's own ChatGPT sign-in, the key on the workspace's key alone (via AUTH_ENV). */
const MACHINE_CLEARS = [
  KEY_ENV,
  ENDPOINT_ENV,
  ...FX_CONTROL_VARS,
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "AGY_ADC_AUTH",
  "GEMINI_HOME",
];

/** How a session signs in: an OpenAI key when it has one, else the ChatGPT sign-in in its fx home. */
export type Auth = { kind: "signin" } | { kind: "key"; key: string; endpoint?: string };
export const authOf = (vars: Env): Auth =>
  vars[KEY_ENV] ? { kind: "key", key: vars[KEY_ENV]!, ...(vars[ENDPOINT_ENV] ? { endpoint: vars[ENDPOINT_ENV] } : {}) } : { kind: "signin" };

/** A speed a session runs at: OpenAI's Fast or Ultrafast service tier; none, Standard. */
export type Speed = "fast" | "ultrafast";

/** The `service_tier` a key session's requests carry for a speed (OpenAI's API: `priority` is Fast, 2x Standard's
 * price; `ultrafast` its own tier, on the models that offer it). */
export const SERVICE_TIER: Record<Speed, string> = { fast: "priority", ultrafast: "ultrafast" };

/** The speed a session on `auth` runs at for `speed`: a ChatGPT sign-in runs Ultrafast at Fast, since fx sends its
 * `--ultrafast` through its own Gateway only and its `--fast` is the sign-in's one tier (`priority`). */
export const speedOn = (auth: Auth, speed: Speed | undefined): Speed | undefined =>
  auth.kind === "signin" && speed === "ultrafast" ? "fast" : speed;

/** fx's argv: ACP, every shell command, file write and MCP call asked of fleetd first (./host/acp.ts answers them by
 * the role's rules), on the profile's model; on a ChatGPT sign-in at Fast (or Ultrafast, which runs at Fast there)
 * `--fast`. A key session's speed is in its settings (settingsFor): fx's `--fast` sends no tier on a key. */
export const args = (model: string, speed?: Speed, auth: Auth = { kind: "signin" }): string[] => [
  "acp",
  "--ask",
  "--model",
  fxModel(model) ?? model,
  ...(auth.kind === "signin" && speed !== undefined ? ["--fast"] : []),
];

/** fx's provider for an auth: `codex` is its ChatGPT sign-in, `openai` the key's, as settingsFor defines it. */
const providerOf = (auth: Auth) => (auth.kind === "signin" ? "codex" : "openai");

/** The environment fx starts with: `env` without machine provider credentials, then the bot's and order's shell
 * variables (except fx's own control vars and fleetd's reserved ones), then its home (none: fx's own, `~/.fx`, the
 * machine's own sign-in), its provider and the workspace key in `AUTH_ENV`. fx passes its process env to `shell`
 * (running `zsh -f`, which ignores `BASH_ENV`), so the session host takes `AUTH_ENV` out before fx starts and relays
 * fx's model calls with it (./host/fx_relay.ts). */
export function spawnEnv(env: Env, auth: Auth, home: string | undefined, botVars: readonly [string, string][] = []): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) if (!MACHINE_CLEARS.includes(k)) out[k] = v;
  for (const [k, v] of botVars) {
    if (FX_CONTROL_VARS.includes(k) || RESERVED_OS_VARS.includes(k) || k.startsWith("FLEETD_") || k === "OP_SERVICE_ACCOUNT_TOKEN") continue;
    out[k] = v;
  }
  if (home !== undefined) out[HOME_ENV] = home;
  out.FX_PROVIDER = providerOf(auth);
  out.FX_AUTO_UPGRADE = "0";
  if (auth.kind === "key") out[AUTH_ENV] = auth.key;
  return out;
}

/** The prompt cache key a session's every model call carries on the key: one per fleetd session, the same through a
 * resume, a node's restart and the hub's, so OpenAI routes the session's calls to the cache holding its prefix. */
export const cacheKey = (sessionId: string) => `fleetd-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;

/**
 * fx's settings.json in a key session's own home: the key on OpenAI's Responses API at the endpoint, and at Fast or
 * Ultrafast the model's requests' `service_tier` (fx sends a model's `request` fields as written). The key itself
 * never goes in the file: it names AUTH_ENV (`FLEETD_FX_API_KEY`), which the session host turns into a relay on
 * 127.0.0.1 that adds the key (./host/fx_relay.ts), so fx itself runs with no key. fx takes the home only when no one
 * else can write to it (0700).
 *
 * A provider of fx's own naming knows nothing of the model, so fx would send no reasoning at all, and keep none of it
 * through a resume: its `model_metadata` lists the levels the profile picks from (each one's request fragment, which fx
 * adds when the session runs at it: the effort and a reasoning summary; listing them also has fx ask for the encrypted
 * reasoning it sends back on later calls) and a fragment fx adds to every call, the session's cache key (and the
 * speed's tier). On a ChatGPT sign-in fx's own `codex` provider sends the effort and summary itself and refuses
 * settings of fleetd's; its cache key is the `session-id` header fx sends, the same through a resume.
 */
export function settingsFor(auth: Extract<Auth, { kind: "key" }>, model: string, sessionId: string, speed?: Speed): Record<string, unknown> {
  const id = fxModel(model) ?? model;
  const reasoning_efforts = Object.fromEntries(effortsOf(model).map((effort) => [effort, { reasoning: { effort, summary: "auto" } }]));
  const request = { prompt_cache_key: cacheKey(sessionId), ...(speed === undefined ? {} : { service_tier: SERVICE_TIER[speed] }) };
  return {
    provider: "openai",
    providers: {
      openai: {
        protocol: "openai-responses",
        base_url: (auth.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, ""),
        auth: { type: "bearer", env: AUTH_ENV },
        model_metadata: { [id]: { reasoning_efforts, request } },
      },
    },
    models: { openai: id },
    auto_upgrade: false,
  };
}

/** An endpoint fx takes: https, or http on the person's own network only. Undefined when fine, else why not. */
export { endpointProblem } from "../../shared/model_endpoint.ts";

/** The profile's effort as fx's: fx's levels run past Claude's, so each is its own. */
export const thinking = (effort: Effort) => effort;

/** What the host's ACP driver runs the session with (./host/acp.ts). */
export function spec(o: {
  exactReview?: true;
  cwd: string;
  addDirs: string[];
  mcpConfig: string;
  systemPrompt?: string;
  model: string;
  effort: Effort;
  approval: boolean;
  deny: string[];
  allow: string[];
  ask: string[];
  stateFile: string;
  apiKey?: boolean;
}): AcpSpec {
  return {
    agent: "fx",
    cwd: o.cwd,
    addDirs: o.addDirs,
    mcpServers: mcpServers(o.mcpConfig),
    ...(o.exactReview ? { exactReview: true as const } : {}),
    ...(o.systemPrompt ? { systemPrompt: o.systemPrompt } : {}),
    model: fxModel(o.model) ?? o.model,
    effort: thinking(o.effort),
    approval: o.approval,
    deny: o.deny,
    allow: o.allow,
    ask: o.ask,
    stateFile: o.stateFile,
    ...(o.apiKey ? { apiKey: true } : {}),
  };
}

/** The sign-in from the app (`model_signin`): `fx login codex` in the person's own fx home, which prints OpenAI's
 * link and waits for the browser to come back to http://localhost:1455/auth/callback on the same machine. */
export const loginArgv = (binary: string) => [binary, "login", "codex"];
export function loginEnv(env: Env, home: string | undefined): Env {
  const out = spawnEnv(env, { kind: "signin" }, home);
  delete out.DISPLAY;
  delete out.WAYLAND_DISPLAY;
  out.FX_NO_OPEN_BROWSER = "1";
  out.BROWSER = "true";
  return out;
}

/** Where fx's sign-in waits for the browser on the machine it runs on. */
export const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";

/**
 * The address the person's browser ended on after signing in (`http://localhost:1455/auth/callback?code=…&state=…`,
 * a page that doesn't load, as the browser isn't on that machine), as the request to give fx's waiting sign-in:
 * `http://127.0.0.1:1455/auth/callback?…`. Undefined when it isn't such an address.
 */
export function callbackOf(pasted: string): string | undefined {
  let url: URL;
  try {
    url = new URL(pasted.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== String(CALLBACK_PORT)) return undefined;
  if (url.pathname !== CALLBACK_PATH || !url.searchParams.get("code") || !url.searchParams.get("state")) return undefined;
  return `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}${url.search}`;
}

/** The JSON of a sign-in file, or undefined when it isn't one. */
function signin(text: string): Record<string, any> | undefined {
  try {
    const v = JSON.parse(text) as Record<string, any>;
    return typeof v?.access_token === "string" && typeof v.refresh_token === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a file's text is a ChatGPT sign-in fx can run on. */
export const isSignin = (text: string) => signin(text) !== undefined;

/** The ChatGPT account a sign-in is for: the same person signing in again keeps it, though every renewal changes the
 * tokens. */
export const accountOf = (text: string): string | undefined => {
  const id = signin(text)?.account_id;
  return typeof id === "string" && id ? id : undefined;
};

/** When a sign-in's access runs out (epoch ms); fx renews it on its own, shortly before. */
export const expiresAt = (text: string): number | undefined => {
  const ms = signin(text)?.expires_at_ms;
  return typeof ms === "number" ? ms : undefined;
};

/** The plan a sign-in is on, as a person reads it: "ChatGPT Plus", "ChatGPT Pro", else "ChatGPT". */
export function planOf(text: string): string {
  const token = signin(text)?.access_token as string | undefined;
  try {
    const part = token?.split(".")[1];
    if (part) {
      const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, any>;
      const plan = claims["https://api.openai.com/auth"]?.chatgpt_plan_type;
      if (typeof plan === "string" && /^[a-z][a-z_]*$/i.test(plan) && plan !== "free") {
        return `ChatGPT ${plan.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ")}`;
      }
    }
  } catch {}
  return "ChatGPT";
}

/** fx's own words when its home holds no ChatGPT sign-in it can use: never signed in, signed out, or renewing it was
 * refused (fx then deletes the file). */
const SIGNIN_GONE = /needs a Codex subscription login|fx login codex|Saved credential storage is unavailable/i;
const RENEW_LATER = /Credential refresh is temporarily unavailable/i;
const KEY_REFUSED = /provider authentication failed|HTTP 401|invalid_api_key|Incorrect API key/i;
const SPEND_LIMIT = /api_key_spend_limit_exceeded|spend_limit|spending limit/i;
const OUT_OF_CREDIT = /insufficient_quota|exceeded your current quota|billing_hard_limit/i;
const PLAN_LIMIT = /usage_limit_reached|usage limit has been reached/i;
const RATE_LIMITED = /HTTP 429|rate.?limit/i;
const SERVER = /HTTP 5\d\d|overloaded|server_error/i;
const SECURITY_FLAG = /content was flagged for possible cybersecurity risk/i;
const CONTENT_FLAG = /content_policy_violation|blocked by the content filter|content was flagged for possible/i;
const MODEL_UNKNOWN = /model_not_found|does not exist or you do not have access|not a supported model|Unknown model/i;

/** A ChatGPT plan's limit fx kept retrying on: the host cancels the turn and reports it, as fx never ends it alone. */
export const PLAN_LIMIT_TEXT = "Your ChatGPT plan's usage limit is reached.";
/** An API key's rate limit fx kept retrying on past KEY_LIMIT_WAIT_MS: the host cancels the turn and the workspace
 * tries it again shortly, never as a plan's limit. */
export const KEY_RATE_TEXT = "OpenAI is limiting how fast requests go on the API key this runs on; it runs again shortly.";
export const SIGNIN_TEXT = "The ChatGPT sign-in this runs on has expired or was removed. Sign in to ChatGPT again in Settings › AI.";
export const KEY_TEXT = `OpenAI refused the API key this runs on. Check the workspace's OpenAI key in Settings › AI.`;
/** fx's words are the same whether OpenAI is briefly down or refused the sign-in for good (fx 0.0.18 keeps it either
 * way), and fx then retries for about an hour without saying so: read as a sign-in to make again, so the person hears
 * at once; the next message starts fx afresh, so after a brief outage sending it again is enough. */
export const RENEW_TEXT = "The ChatGPT sign-in this runs on couldn't be renewed. Sign in to ChatGPT again in Settings › AI, or, if OpenAI was only briefly down, send the message again.";
/** The node holds no sign-in for the person the work runs on. */
export const SIGNIN_MISSING_TEXT = "This machine doesn't hold the ChatGPT sign-in this runs on. Sign in to ChatGPT again in Settings › AI while it is online.";
/** The node holds no workspace key, though the workspace chose it. */
export const KEY_MISSING_TEXT = `This machine doesn't hold the workspace's OpenAI key. Save it again in Settings › AI while the machine is online.`;
export const CREDIT_TEXT = "The OpenAI API key this runs on is out of credit: add credit in OpenAI's platform (Settings › Billing).";
export const SPEND_TEXT = "The OpenAI API key this runs on has reached its spending limit: raise it in OpenAI's platform (the key's project › Limits).";

/** A failed fx run whose words name nothing (fx's bare "ModelError"): which model failed, and fx's own word for it. */
export const bareText = (model: string | undefined, said: string): string =>
  `OpenAI's ${model ?? "model"} failed without saying why (fx said only “${said}”). Test the OpenAI key or sign-in in Settings › AI.`;

/** fx's words that name nothing: one bare word, an error's type ("ModelError"). */
export const saidNothing = (text: string): boolean => /^[\w.:-]{1,40}$/.test(text.trim());

/**
 * A failed fx run, from fx's own words, in a person's words: undefined when fx said nothing fleetd knows (the
 * session's classify then reads it as Claude's). fx shows a refused request as its reply and ends the turn
 * `refused`; a ChatGPT plan's limit it never ends (./host/acp.ts cancels it and passes PLAN_LIMIT_TEXT).
 */
export function classify(text: string): RunFailure | undefined {
  const said = text.trim();
  const fail = (cls: RunFailure["class"], message: string): RunFailure => ({ class: cls, message: said && !said.startsWith(message) ? `${message}\n${said}` : message, retries: 0 });
  if (SECURITY_FLAG.test(said)) return fail("content_safety", "OpenAI flagged this turn as a possible security risk.");
  if (CONTENT_FLAG.test(said)) return fail("content_safety", "OpenAI blocked this turn under its content safety policy.");
  if (SIGNIN_GONE.test(said)) return fail("auth", SIGNIN_TEXT);
  if (RENEW_LATER.test(said)) return fail("auth", RENEW_TEXT);
  if (said.startsWith(KEY_RATE_TEXT)) return fail("rate_limit", KEY_RATE_TEXT);
  if (said.startsWith(PLAN_LIMIT_TEXT) || PLAN_LIMIT.test(said)) return fail("usage_limit", PLAN_LIMIT_TEXT);
  if (SPEND_LIMIT.test(said)) return fail("usage_limit", SPEND_TEXT);
  if (OUT_OF_CREDIT.test(said)) return fail("usage_limit", CREDIT_TEXT);
  if (KEY_REFUSED.test(said)) return fail("auth", KEY_TEXT);
  if (MODEL_UNKNOWN.test(said)) return fail("invalid_request", "OpenAI doesn't offer this profile's model to the account it runs on.");
  if (RATE_LIMITED.test(said)) return fail("rate_limit", "OpenAI is limiting how fast requests go; it runs again shortly.");
  if (SERVER.test(said)) return fail("overloaded", "OpenAI's servers are busy; it runs again shortly.");
  return undefined;
}

/** fx gives a direct refusal as “HTTP 400: <body>” and a streamed one as “code: message”. Keep the code
 * for classification (model_not_found, content_policy_violation, …), not the raw JSON in the conversation. */
export function refusalWords(text: string): string {
  return text.trim().replace(/^((?:[\w.-]+:\s*)?(?:HTTP [45]\d\d:\s*)?)(\{.*\})$/su, (_, prefix, body) => prefix + codexWords(body, true));
}

/** How long a turn fx keeps retrying on a ChatGPT plan's limit runs before the host cancels it: tries, or ms since the first. */
export const LIMIT_TRIES = 3;
export const LIMIT_WAIT_MS = 90_000;
/** On an API key, whose rate limit passes in seconds, fx retries on its own this long before the host cancels it. */
export const KEY_LIMIT_WAIT_MS = 5 * 60_000;

/** Where fx asks ChatGPT for a turn on a ChatGPT sign-in (fx 0.0.18's own address). */
export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

/** ChatGPT's words in an error's body: its `detail` (a string, or `{ message }`) or `error.message`, else the start. */
function codexWords(body: string, keepCode = false): string {
  try {
    const v = JSON.parse(body) as { detail?: unknown; error?: unknown };
    for (const said of [v.detail, v.error]) {
      const { message, code } = typeof said === "object" && said !== null ? (said as { message?: unknown; code?: unknown }) : { message: said, code: undefined };
      if (typeof message === "string" && message.trim() !== "") {
        const prefix = keepCode && typeof code === "string" && code ? `${code}: ` : "";
        return prefix + message.replace(/\s+/gu, " ").trim().slice(0, 300);
      }
    }
  } catch {}
  return body.trim().split("\n")[0]?.slice(0, 300) || "no reason given";
}

/** A turn's events that show the model at work (it answered), and those that end it refused. */
const ANSWERED = /^response\.(output_|content_part|reasoning|completed)/u;
const FAILED = /^(response\.failed|response\.incomplete|error)$/u;

/**
 * Add a model ID's one tiny call on a person's ChatGPT sign-in (`text`, fx's chatgpt-auth.json): the request fx makes
 * to title a conversation, on `model`, read only until ChatGPT shows the model answering, then let go. Undefined when
 * it answered; else ChatGPT's refusal in its own words (`OpenAI refused it (HTTP 400): …`), never the sign-in's token.
 * It never renews the sign-in (only the workspace does, hub/model_accounts/renew.ts), so one whose access has ended is
 * refused as such. `url`: a test's stand-in for ChatGPT.
 */
export async function signinTry(
  text: string,
  model: string,
  fetcher: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response> = fetch,
  url = CODEX_RESPONSES_URL,
  timeoutMs = 30_000,
): Promise<string | undefined> {
  const s = signin(text);
  const token = s?.access_token as string | undefined;
  const account = accountOf(text);
  if (!s || !token || account === undefined) return "the ChatGPT sign-in held here isn't one fx can run on: sign in with ChatGPT again";
  const ends = expiresAt(text);
  if (ends !== undefined && ends <= Date.now()) return "the ChatGPT sign-in's access has ended and the workspace hasn't renewed it yet: try again shortly, or sign in with ChatGPT again";
  const mask = (said: string) => said.split(token).join("…");
  const id = crypto.randomUUID();
  const body = {
    model: fxModel(model) ?? model,
    store: false,
    stream: true,
    input: [
      { role: "developer", content: [{ type: "input_text", text: "Reply with OK." }] },
      { role: "user", content: [{ type: "input_text", text: "OK" }] },
    ],
    tool_choice: "none",
    parallel_tool_calls: true,
    include: ["reasoning.encrypted_content"],
    text: { verbosity: "low" },
  };
  const headers = {
    accept: "text/event-stream",
    authorization: `Bearer ${token}`,
    "chatgpt-account-id": account,
    "content-type": "application/json",
    "openai-beta": "responses=experimental",
    originator: "fx",
    "user-agent": `fx/${TESTED}`,
    "session-id": id,
    "x-client-request-id": id,
  };
  let response: Response;
  try {
    response = await fetcher(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return mask(`ChatGPT didn't answer: ${(error as Error).message}`);
  }
  if (!response.ok) return mask(`OpenAI refused it (HTTP ${response.status}): ${codexWords(await response.text().catch(() => ""))}`);
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return undefined;
      pending += decoder.decode(value, { stream: true });
      // Server-sent events, one blank line apart: `event: <type>` and `data: <json>`.
      let end: number;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        const event = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = /^data: (.*)$/mu.exec(event)?.[1];
        let parsed: { type?: unknown; response?: { error?: unknown }; error?: unknown; message?: unknown } = {};
        try {
          parsed = data ? (JSON.parse(data) as typeof parsed) : {};
        } catch {}
        const type = /^event: (\S+)$/mu.exec(event)?.[1] ?? (typeof parsed.type === "string" ? parsed.type : "");
        if (FAILED.test(type)) {
          const said = parsed.response?.error ?? parsed.error ?? parsed;
          return mask(`OpenAI refused it: ${codexWords(JSON.stringify({ error: said }))}`);
        }
        if (ANSWERED.test(type)) return undefined;
      }
    }
  } catch (error) {
    return mask(`ChatGPT stopped answering: ${(error as Error).message}`);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

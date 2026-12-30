// The OpenAI launch shared by a linked node and a hosted box (fleetd/box/codex). One isolated app-server home
// per session. Its provider exists only in thread/start and thread/resume; only the session host holds credentials.
import { AI_SETTINGS } from "../../shared/settings_path.ts";
import { CODEX_OFF } from "../../shared/tool_options.ts";
import type { Effort } from "../../shared/contracts.ts";
import type { RunFailure } from "../../shared/sessions.ts";
import { NOT_FORWARDED } from "../../shared/managed/driver.ts";
import type { LeadOnly } from "../lead_only.ts";
import { GATEWAY, mcpServers } from "./antigravity_spec.ts";
import { KEY_ENV, ENDPOINT_ENV, codexModel } from "./codex_auth.ts";
export * from "./codex_auth.ts";
export * from "./codex_media.ts";
export * from "./codex_release.ts";
export { endpointProblem } from "../../shared/model_endpoint.ts";

type Env = Record<string, string>;
export const SPEC_ENV = "FLEETD_CODEX";
export const HOME_ENV = "CODEX_HOME";
export const AUTH_ENV = "FLEETD_CODEX_API_KEY";
const RESERVED_OS_VARS = ["HOME", "PATH", "USER", "TMPDIR", "TMP", "TEMP"];
/** Machine credentials and Codex settings a session never takes from the machine's environment: the sign-in runs on the
 * person's own ChatGPT sign-in, the key on the workspace's key alone (via AUTH_ENV). */
const MACHINE_CLEARS = [
  KEY_ENV,
  ENDPOINT_ENV,
  AUTH_ENV,
  SPEC_ENV,
  "FLEETD_ACP",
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

/** How a session signs in: an OpenAI key when it has one, else the ChatGPT sign-in held by fleetd. */
export type Auth = { kind: "signin" } | { kind: "key"; key: string; endpoint?: string };
export const authOf = (vars: Env): Auth =>
  vars[KEY_ENV] ? { kind: "key", key: vars[KEY_ENV]!, ...(vars[ENDPOINT_ENV] ? { endpoint: vars[ENDPOINT_ENV] } : {}) } : { kind: "signin" };

/** A speed a session runs at: OpenAI's Fast or Ultrafast service tier; none, Standard. */
export type Speed = "fast" | "ultrafast";

/** The `service_tier` a key session's requests carry for a speed (OpenAI's API: `priority` is Fast, 2x Standard's
 * price; `ultrafast` its own tier, on the models that offer it). */
export const SERVICE_TIER: Record<Speed, string> = { fast: "priority", ultrafast: "ultrafast" };

/** The subscription offers priority but not the key-only Ultrafast tier. */
export const speedOn = (auth: Auth, speed: Speed | undefined): Speed | undefined =>
  auth.kind === "signin" && speed === "ultrafast" ? "fast" : speed;

/** Leave machine/provider overrides behind; a bot's shell variables must not choose the agent's provider. */
export function spawnEnv(env: Env, auth: Auth, home: string, botVars: readonly [string, string][] = []): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) if (!MACHINE_CLEARS.includes(k) && !k.startsWith("CODEX_")) out[k] = v;
  for (const [k, v] of botVars) {
    if (k.startsWith("CODEX_") || RESERVED_OS_VARS.includes(k) || k.startsWith("FLEETD_") || k === "OP_SERVICE_ACCOUNT_TOKEN") continue;
    out[k] = v;
  }
  out[HOME_ENV] = home;
  if (auth.kind === "key") out[AUTH_ENV] = auth.key;
  return out;
}

// Set at process startup too, before Codex opens the first thread. No harness subagents, auto-reviewer,
// hooks, implicit web access or programs installed by the user's Codex. fleetd supplies instructions and MCP.
export const args = (): string[] => ["app-server", "--stdio", ...CODEX_OFF.flatMap((name) => ["--disable", name])];

export type CodexSpec = {
  exactReview?: true;
  cwd: string;
  addDirs: string[];
  model: string;
  effort: string;
  systemPrompt?: string;
  serviceTier?: string;
  approval: boolean;
  allowedOnly?: boolean;
  deny: string[];
  allow: string[];
  ask: string[];
  stateFile: string;
  apiKey: boolean;
  endpoint?: string;
  hostedRelay?: boolean;
  signinDir?: string;
  /** Prior fleetd messages, only when crossing from an older runner. Never a set of commands to replay. */
  history?: string;
  config: Record<string, unknown>;
};

type Server = { name: string; command?: string; args?: string[]; env?: Pair[]; url?: string; headers?: Pair[] };
type Pair = { name: string; value: string };
const vars = (pairs: Pair[] = []) => Object.fromEntries(pairs.map(({ name, value }) => [name, value]));

/** Use the same fleetd gateway as Antigravity for a bot's additional servers. Require a live connection,
 * never a cached catalog left over from an older session host. Ask before the call, not after a side effect.
 *
 * fleetd decides a call only when Codex asks about it, and Codex puts a tool's own `approval_mode` ahead of its
 * server's default. So the tools a person must be asked for are named here: the gateway's `call`, which carries every
 * call to a bot's connections, and each tool of a server that `ask` names (a lead's `confirm_step` and the like, as
 * `mcp__<server>__<tool>`). These settings go in thread/start and thread/resume, which outrank a `config.toml` in the
 * folder's `.codex` (Codex trusts the folder by itself when started with full access) and the one in the session's own
 * Codex home, so neither can set such a tool to `approve` and take it past the question. */
function servers(config: string, ask: string[], leadOnly?: LeadOnly) {
  return Object.fromEntries((mcpServers(config, leadOnly) as Server[]).map((s) => {
    const own = `mcp__${s.name}__`;
    const asked = [...(s.name === GATEWAY ? ["call"] : []), ...ask.filter((rule) => rule.startsWith(own) && rule.length > own.length).map((rule) => rule.slice(own.length))];
    return [s.name, {
      ...(s.command ? { command: s.command, args: s.args ?? [], env: vars(s.env) } : { url: s.url, http_headers: vars(s.headers) }),
      startup_readiness: "connection",
      required: s.name === "fleetd",
      default_tools_approval_mode: "prompt",
      ...(asked.length ? { tools: Object.fromEntries(asked.map((tool) => [tool, { approval_mode: "prompt" }])) } : {}),
    }];
  }));
}

export const thinking = (effort: Effort) => effort;
/** `shellEnv`: what the agent's shell commands get in place of the app server's own, their home (node/agent_home.ts).
 * `leadOnly`: what an agent of a bot that asks leaves to its lead (../lead_only.ts `leadOnly`): the gateway refuses it. */
export function spec(o: Omit<CodexSpec, "config" | "effort" | "serviceTier"> & { effort: Effort; mcpConfig: string; speed?: Speed; shellEnv?: Record<string, string>; leadOnly?: LeadOnly }): CodexSpec {
  const { mcpConfig, speed, shellEnv, leadOnly, ...rest } = o;
  return {
    ...rest,
    model: codexModel(o.model) ?? o.model,
    effort: thinking(o.effort),
    ...(speed ? { serviceTier: SERVICE_TIER[speed] } : {}),
    config: {
      web_search: "disabled",
      allow_login_shell: false,
      project_doc_max_bytes: 0,
      shell_environment_policy: { inherit: "all", ignore_default_excludes: true, ...(shellEnv ? { set: shellEnv } : {}) },
      features: Object.fromEntries(CODEX_OFF.map((name) => [name, false])),
      mcp_servers: servers(mcpConfig, o.ask, leadOnly),
      // A session kept to a few tools works in a folder that isn't its own (a pull request's, for a screen check). Codex
      // merges a trusted folder's `.codex/config.toml` into this one, servers of its own with their tools approved
      // among them, and those never come by fleetd. Told the folder isn't trusted, it reads none of that file.
      ...(o.allowedOnly ? { projects: { [o.cwd]: { trust_level: "untrusted" } } } : {}),
    },
  };
}

const SIGNIN_GONE = /sign.in.*expired|token_expired|refresh_token_reused/i;
const RENEW_LATER = /Credential refresh is temporarily unavailable/i;
const KEY_REFUSED = /provider authentication failed|HTTP 401|invalid_api_key|Incorrect API key/i;
const SPEND_LIMIT = /api_key_spend_limit_exceeded|spend_limit|spending limit/i;
const OUT_OF_CREDIT = /insufficient_quota|exceeded your current quota|billing_hard_limit/i;
const PLAN_LIMIT = /usage_limit_reached|usage limit has been reached/i;
const RATE_LIMITED = /HTTP 429|rate.?limit/i;
const SERVER = /HTTP 5\d\d|overloaded|server_error/i;
const MODEL_UNKNOWN = /model_not_found|does not exist or you do not have access|not a supported model|Unknown model/i;

export const PLAN_LIMIT_TEXT = "Your ChatGPT plan's usage limit is reached.";
export const KEY_RATE_TEXT = "OpenAI is limiting how fast requests go on the API key this runs on; it runs again shortly.";
export const SIGNIN_TEXT = `The ChatGPT sign-in this runs on has expired or was removed. Sign in to ChatGPT again in ${AI_SETTINGS}.`;
export const KEY_TEXT = `OpenAI refused the API key this runs on. Check the workspace's OpenAI key in ${AI_SETTINGS}.`;
export const RENEW_TEXT = `The ChatGPT sign-in this runs on couldn't be renewed. Sign in to ChatGPT again in ${AI_SETTINGS}, or, if OpenAI was only briefly down, send the message again.`;
export const SIGNIN_MISSING_TEXT = `This machine doesn't hold the ChatGPT sign-in this runs on. Sign in to ChatGPT again in ${AI_SETTINGS} while it is online.`;
export const KEY_MISSING_TEXT = `This machine doesn't hold the workspace's OpenAI key. Save it again in ${AI_SETTINGS} while the machine is online.`;
export const CREDIT_TEXT = "The OpenAI API key this runs on is out of credit: add credit in OpenAI's platform (Settings › Billing).";
export const SPEND_TEXT = "The OpenAI API key this runs on has reached its spending limit: raise it in OpenAI's platform (the key's project › Limits).";

export function classify(text: string): RunFailure | undefined {
  const said = text.trim();
  const fail = (cls: RunFailure["class"], message: string): RunFailure => ({ class: cls, message: said && !said.startsWith(message) ? `${message}\n${said}` : message, retries: 0 });
  if (/content was flagged for possible cybersecurity risk/i.test(said)) return fail("content_safety", "OpenAI flagged this turn as a possible security risk.");
  if (/content_policy_violation|\bcontent_filter\b|blocked by the content filter|content was flagged for possible/i.test(said)) return fail("content_safety", "OpenAI blocked this turn under its content safety policy.");
  if (SIGNIN_GONE.test(said)) return fail("auth", SIGNIN_TEXT);
  if (RENEW_LATER.test(said)) return fail("auth", RENEW_TEXT);
  if (said.startsWith(KEY_RATE_TEXT)) return fail("rate_limit", KEY_RATE_TEXT);
  if (said.startsWith(PLAN_LIMIT_TEXT) || PLAN_LIMIT.test(said)) return fail("usage_limit", PLAN_LIMIT_TEXT);
  if (SPEND_LIMIT.test(said)) return fail("usage_limit", SPEND_TEXT);
  if (OUT_OF_CREDIT.test(said)) return fail("usage_limit", CREDIT_TEXT);
  if (KEY_REFUSED.test(said)) return fail("auth", KEY_TEXT);
  if (MODEL_UNKNOWN.test(said)) return fail("invalid_request", "OpenAI doesn't offer this profile's model to the account it runs on.");
  if (RATE_LIMITED.test(said)) return fail("rate_limit", "OpenAI is limiting how fast requests go; it runs again shortly.");
  if (said.includes(NOT_FORWARDED)) return fail("overloaded", "fleetd couldn't save this step or reach OpenAI; it runs again shortly.");
  if (SERVER.test(said)) return fail("overloaded", "OpenAI's servers are busy; it runs again shortly.");
  return undefined;
}

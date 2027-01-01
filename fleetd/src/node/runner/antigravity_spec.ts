// Antigravity's launch for a session, wherever it runs (this machine, or a box: fleetd hosted imports it as
// `fleetd/box/antigravity`): which profiles run on it, agy's argv and environment, the ACP spec the session's host drives
// it with (./host/acp.ts), and the sign-in's command. Box side (docs/CONTRIBUTING.md "The package"): what reads this
// machine (the installed agy, its install, whether it is signed in) is ./antigravity.ts.
import type { Effort } from "../../shared/contracts.ts";
import { effortOn } from "../../shared/efforts.ts";
import type { LeadOnly } from "../lead_only.ts";
import type { SessionRole } from "../sessions/types.ts";
import { compactAt } from "./claude/compact.ts";
import type { OpencodeSpec } from "./opencode_spec.ts";
export { signInUrl } from "./sign_in_url.ts";

type Env = Record<string, string>;

/** What the node gives an ACP session's host, as JSON in the file `FLEETD_ACP` names (`spec` writes it). */
export type AcpSpec = {
  exactReview?: true;
  agent?: "antigravity" | "grok" | "opencode";
  /** An OpenCode session's own part (./opencode_spec.ts). */
  opencode?: OpencodeSpec;
  cwd: string;
  addDirs: string[];
  /** ACP `mcpServers`: fleetd's own server and the project's of the session's role. */
  mcpServers: unknown[];
  /** Appended to the agent's own system prompt. */
  systemPrompt?: string;
  model: string;
  /** Refuse a missing or unconfirmed model instead of accepting the account default. */
  exactModel?: true;
  /** The thinking level option's value (`low` … `max`). */
  effort: string;
  /** The `authenticate` method (`gemini-api-key`); none runs on the sign-in agy already has. */
  authMethod?: string;
  /** Every permission request goes to the hub (a lead in approval mode); else fleetd allows what isn't fenced. */
  approval: boolean;
  /** The role's fenced tools, in Claude's rule words (`Bash(git push *--no-verify*)`, `mcp__fleetd__x`, `Edit`). */
  deny: string[];
  /** What runs unasked in approval mode too, in the same words: a lead's own tools (`mcp__fleetd`, `Read`, …). */
  allow: string[];
  /** What always goes to the hub, above `allow`, as Claude ranks its ask rules: a lead's final Confirm on a site
   * (`mcp__fleetd__confirm_step`), a bot's proposal, an automation's, a fetch of a site the person didn't give. */
  ask: string[];
  /** Where the agent's own session id is kept, for the next start's resume. */
  stateFile: string;
  /** The context, in tokens, past which the host has agy compact its conversation where agy doesn't by itself
   * (./host/acp.ts `#over`): the role's size, as Claude's sessions of the role compact (./claude/compact.ts
   * `compactAt`). None: agy's own. */
  compactAt?: number;
};


/** The variable naming a session's ACP spec file (host/acp.ts `AcpSpec`): set, the session's host speaks ACP to its
 * agent instead of Claude's stream-json. */
export const ACP_ENV = "FLEETD_ACP";
/** Where agy keeps its sign-in: a file in its home, never the OS keyring. agy on a machine with no keyring (a box, a
 * host with no D-Bus session) does so anyway; this asks it outright. */
export const FILE_STORAGE: [string, string] = ["AGY_ACP_FORCE_FILE_STORAGE", "1"];

/** The agy fleetd was tested with (what a box pins). */
export const TESTED = "1.6.7";

/** A profile's model that runs any model Antigravity offers (hub/projects/profiles.ts ANTIGRAVITY_MODELS lists the
 * Gemini ones): `antigravity/claude-opus-5-5`. */
export const PREFIX = "antigravity/";

/** The model `agy` takes for a profile's model; undefined when it runs on Claude. */
export function agyModel(model: string): string | undefined {
  if (model.startsWith(PREFIX)) return model.slice(PREFIX.length) || undefined;
  return model.startsWith("gemini-") ? model : undefined;
}

/** The thinking level of a profile's effort on its model, as agy's `thought_level` takes it: Neon, Helium and Hydrogen
 * go up to `xhigh`, the rest to `high` (shared/efforts.ts); a level the model lacks runs the nearest below, where agy
 * would ignore it and run the model's default. */
export const thinking = (model: string, effort: Effort) => effortOn(model, effort);

export const KEY_ENV = "GEMINI_API_KEY";
export const ENDPOINT_ENV = "GOOGLE_GEMINI_BASE_URL";
/** Google and Claude credentials a session never takes from the machine's environment: the sign-in mode runs on agy's
 * own sign-in, the key mode on the workspace's key alone. */
export const GOOGLE_VARS = [KEY_ENV, ENDPOINT_ENV, "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI", "AGY_ADC_AUTH", "GEMINI_HOME"];
const CLAUDE_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
/** Updates come from fleetd (`install`), never under a running agent. */
export const AUTOUPDATE_OFF: [string, string] = ["AGY_CLI_DISABLE_AUTO_UPDATE", "1"];

/** How a session signs in: the workspace's key when it has one, else the machine's own Antigravity sign-in. */
export type Auth = { kind: "signin" } | { kind: "key"; key: string; endpoint?: string };
export const authOf = (vars: Env): Auth =>
  vars[KEY_ENV] ? { kind: "key", key: vars[KEY_ENV]!, ...(vars[ENDPOINT_ENV] ? { endpoint: vars[ENDPOINT_ENV] } : {}) } : { kind: "signin" };

/** agy's argv: a key session keeps its conversations in an Antigravity home of its own (`home`), so the person's own
 * agy keeps its sign-in and settings. */
export const args = (auth: Auth, home: string): string[] => (auth.kind === "key" ? ["acp", "--gemini-dir", home] : ["acp"]);

/** The environment agy starts with: `env` without machine Google or Claude credentials, then the key's and fleetd's own. */
export function spawnEnv(env: Env, auth: Auth): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) if (!GOOGLE_VARS.includes(k) && !CLAUDE_VARS.includes(k)) out[k] = v;
  if (auth.kind === "key") {
    out[KEY_ENV] = auth.key;
    if (auth.endpoint) out[ENDPOINT_ENV] = auth.endpoint;
  }
  out[AUTOUPDATE_OFF[0]] = AUTOUPDATE_OFF[1];
  return out;
}

/** When agy compacts a conversation, in tokens (agy 1.5.15 and later): `agy acp` reads it since 1.5.32. One before
 * compacts a Gemini conversation only past about 540k whatever it says, so there the session's host compacts at the
 * role's size itself (AcpSpec `compactAt`). On the devbox, long writers' model calls averaged 340–370k and peaked at
 * 518k, against Claude's ~200k. */
export const AUTO_COMPACT_OVERRIDE = "AGY_CLI_AUTO_COMPACT_OVERRIDE";

/** The role's compaction size, as Claude's sessions of the role compact (./claude/compact.ts `compactAt`), for agy;
 * none for a person's own thread, or when `env` already sets it. */
export function compactEnv(role: SessionRole, env: Env): Env {
  const at = compactAt(role);
  return at === undefined || env[AUTO_COMPACT_OVERRIDE] ? {} : { [AUTO_COMPACT_OVERRIDE]: String(at) };
}

/** The MCP server an Antigravity session reaches the bot's own servers through (`fleetd mcp-gateway`,
 * cli/mcp_gateway.ts): its `search` and `call` tools in place of every tool of theirs. */
export const GATEWAY = "servers";
/**
 * A gateway `call` unwrapped, once, as the gateway itself reads it (cli/mcp_gateway.ts `call`): the server it names,
 * that server's tool, and the arguments passed on. The rules, the approval card, what an approval is kept for and what
 * is later looked up all go by these three, never by the wrapper or a field the harness adds to it. Undefined for one
 * that names no server or tool, or whose arguments aren't an object: the gateway runs nothing for it and answers with
 * how to call it, so a session's host passes it on unasked, and never asks about it by the wrapper's own name.
 */
export function gatewayCall(input: unknown): { server: string; tool: string; args: Record<string, unknown> } | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { server, tool, arguments: args = {} } = input as Record<string, unknown>;
  if (typeof server !== "string" || !server || typeof tool !== "string" || !tool) return undefined;
  if (args !== null && (typeof args !== "object" || Array.isArray(args))) return undefined;
  return { server, tool, args: (args ?? {}) as Record<string, unknown> };
}
/** The gateway's variable: the bot's servers, as `{"mcpServers": {...}}` in Claude's `--mcp-config` words, and beside
 * them `leadOnly`, what an agent of a bot that asks leaves to its lead (../lead_only.ts), when there is any. */
export const GATEWAY_ENV = "FLEETD_MCP_GATEWAY";
/** fleetd's own server's name in a session's `--mcp-config`. */
export const FLEETD = "fleetd";

/** Claude's `--mcp-config` servers as ACP's `mcpServers`: stdio ones with `env`, http ones with `headers`, each a list.
 * agy shows its model at most TOOL_BUDGET of every server's tools together and hides the biggest past it, so the bot's
 * own servers (Paper's tools alone are 55 KB) never go to agy as they are: fleetd's own does, and beside it the gateway,
 * run by the same fleetd, which holds the rest and gives the model their tools when it searches for them. A session
 * without fleetd's own server gets them as they are.
 *
 * `leadOnly`: the gateway refuses the calls an agent leaves to its lead, with the line it reads (cli/mcp_gateway.ts
 * `call`). Every agent has fleetd's own server, so its bot's servers are always behind the gateway. */
export function mcpServers(config: string, leadOnly?: LeadOnly): unknown[] {
  const all = (JSON.parse(config) as { mcpServers?: Record<string, Record<string, any>> }).mcpServers ?? {};
  const pairs = (o: unknown) => Object.entries((o ?? {}) as Record<string, string>).map(([name, value]) => ({ name, value: String(value) }));
  const fleetd = Object.entries(all).find(([name]) => name.toLowerCase() === FLEETD)?.[1];
  const at = Array.isArray(fleetd?.args) ? (fleetd.args as unknown[]).indexOf("agent-mcp") : -1;
  const bots = Object.fromEntries(Object.entries(all).filter(([name]) => name.toLowerCase() !== FLEETD));
  const gated = fleetd && typeof fleetd.command === "string" && at >= 0 && Object.keys(bots).length > 0;
  const servers = gated ? { [FLEETD]: fleetd } : all;
  const out = Object.entries(servers).map(([name, s]) =>
    s.type === "http" || s.type === "sse"
      ? { type: s.type, name, url: s.url, headers: pairs(s.headers) }
      : { name, command: s.command, args: s.args ?? [], env: pairs(s.env) },
  );
  if (gated) {
    const env = { ...(fleetd.env ?? {}), [GATEWAY_ENV]: JSON.stringify({ mcpServers: bots, ...(leadOnly ? { leadOnly } : {}) }) };
    out.push({ name: GATEWAY, command: fleetd.command, args: [...(fleetd.args as string[]).slice(0, at), "mcp-gateway"], env: pairs(env) });
  }
  return out;
}

/** What the host's ACP driver runs the session with (./host/acp.ts). */
export function spec(o: {
  exactReview?: true;
  cwd: string;
  addDirs: string[];
  mcpConfig: string;
  systemPrompt?: string;
  model: string;
  effort: Effort;
  auth: Auth;
  approval: boolean;
  deny: string[];
  allow: string[];
  ask: string[];
  stateFile: string;
  /** The session's role, whose size the host compacts the conversation at (`compactAt`). */
  role?: SessionRole;
  /** What an agent of a bot that asks leaves to its lead (../lead_only.ts `leadOnly`): the gateway refuses it. */
  leadOnly?: LeadOnly;
}): AcpSpec {
  const at = o.role === undefined ? undefined : compactAt(o.role);
  const model = agyModel(o.model) ?? o.model;
  return {
    cwd: o.cwd,
    addDirs: o.addDirs,
    mcpServers: mcpServers(o.mcpConfig, o.leadOnly),
    ...(o.exactReview ? { exactReview: true as const } : {}),
    ...(o.systemPrompt ? { systemPrompt: o.systemPrompt } : {}),
    model,
    // Helium is offered on Google sign-in but missing in key mode. Never run its workers on Neon by accident.
    ...(o.role === "lead" || o.role === "assistant" || model === "gemini-helium" ? { exactModel: true } : {}),
    effort: o.exactReview ? o.effort : thinking(o.model, o.effort),
    ...(o.auth.kind === "key" ? { authMethod: "gemini-api-key" } : {}),
    approval: o.approval,
    deny: o.deny,
    allow: o.allow,
    ask: o.ask,
    stateFile: o.stateFile,
    ...(at !== undefined ? { compactAt: at } : {}),
  };
}

/** How much MCP tool schema agy 1.5.14 shows its model in one session, all servers together, in `toolBytes`: past it,
 * agy hides the largest tools, biggest first, until the rest fits, and the model never learns of them (no name in its
 * `<mcp_servers>` block, no call that reaches them). Measured with a stand-in server through `agy acp` (W844): tools
 * kept up to 59,744 bytes, hidden from 60,000. fleetd's own tools and the gateway's (`mcpServers`) are all it gets. */
export const TOOL_BUDGET = 60_000;
/** What fleetd's own tools may take of it, per role (cli/agent_mcp/tools.json; agent_mcp_size.test.ts holds them to
 * it): the rest is room for the gateway's. */
export const FLEETD_TOOL_SHARE = 48_500;
/** The most one fleetd tool may take: over the budget agy hides the biggest first, so fleetd's stay small. */
export const TOOL_MAX = 2_000;

/** One MCP tool as tools/list gives it. */
export type ListedTool = { name: string; description?: string; inputSchema?: unknown };

/** A tool's size as agy counts it: the JSON it keeps of the tool (`{"name","description","parameters"}`, compact,
 * `<`, `>` and `&` escaped as Go escapes them). */
export function toolBytes(tool: ListedTool): number {
  const json = JSON.stringify({ name: tool.name, description: tool.description ?? "", parameters: tool.inputSchema ?? {} });
  return Buffer.byteLength(json.replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`));
}

/** What breaks the limits in a set of fleetd's tools: each tool past TOOL_MAX, and the set past FLEETD_TOOL_SHARE,
 * named with their sizes; empty when it fits. */
export function overLimits(tools: ListedTool[]): string[] {
  const out = tools.filter((t) => toolBytes(t) > TOOL_MAX).map((t) => `${t.name} is ${toolBytes(t)} bytes (at most ${TOOL_MAX})`);
  const total = tools.reduce((sum, t) => sum + toolBytes(t), 0);
  if (total > FLEETD_TOOL_SHARE) out.push(`the set is ${total} bytes (at most ${FLEETD_TOOL_SHARE})`);
  return out;
}

/** The sign-in from the app (`antigravity_login`): `agy acp --login`, which prints a Google link and reads the code the
 * page shows. Told it runs over SSH, it never tries to open a browser on the machine and keeps the sign-in where every
 * `agy acp` finds it; with `dir`, a person's own sign-in (node/actions/model_signin.ts), kept in that folder instead. */
export const loginArgv = (binary: string, dir?: string) => [binary, "acp", "--login", ...(dir !== undefined ? ["--gemini-dir", dir] : [])];
export function loginEnv(env: Env): Env {
  const out = spawnEnv(env, { kind: "signin" });
  delete out.DISPLAY;
  delete out.WAYLAND_DISPLAY;
  out.SSH_CONNECTION ||= "127.0.0.1 0 127.0.0.1 0";
  out.BROWSER = "true";
  return out;
}

/** The sign-in check's lines to `agy acp`'s stdin: ACP's `initialize`, then `authenticate` on the stored Google sign-in,
 * which reads it and calls no model. */
export const SIGNED_IN_ASK = [
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "fleetd", version: "1" }, clientCapabilities: {} } }),
  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: "oauth-personal" } }),
];

/** What one stdout line says of the check: the plan's name ("Google AI Pro") when signed in, null when not, and
 * undefined for any other line (keep reading). */
export function planOf(line: string): string | null | undefined {
  let m: Record<string, any>;
  try {
    m = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (m?.id !== 2) return undefined;
  if (m.error) return null;
  const tier = m.result?._meta?.antigravity?.tier?.name;
  return typeof tier === "string" && tier ? tier : "Google";
}

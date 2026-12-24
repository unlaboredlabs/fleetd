// OpenCode's launch for a session on an endpoint a person added (shared/connections.ts), wherever it runs (this machine,
// or a box: fleetd hosted imports it as `fleetd/box/opencode`): its argv and environment, the ACP spec the session's
// host drives it with (./host/acp.ts), and the settings that host writes for it at each start (`settings`). Box side
// (docs/CONTRIBUTING.md "The package"): what reads this machine is ./opencode.ts.
//
// The fence. OpenCode reads settings, plugins, MCP servers, agents and skills from its home, the repo and the machine,
// and runs what it finds. A session's gets none of them: a home of its own (`home`, one folder per session), its two
// switches for the repo, the names those two miss hidden from it (./opencode_fence.mjs), and one settings folder only the
// session's host writes, read-only while it runs (writable, OpenCode installs packages in it). The repo's AGENTS.md is
// passed by its path. The commands the agent runs get the session's own home back (`commandsFile`). It never holds the
// endpoint's key: ./host/opencode_relay.ts does.
import type { Effort } from "../../shared/contracts.ts";
import type { SessionConnection } from "../../shared/connections.ts";
import { nearestBelow } from "../../shared/efforts.ts";
import type { SessionRole } from "../sessions/types.ts";
import { type AcpSpec, spec as acpSpec } from "./antigravity_spec.ts";
import { compactAt } from "./claude/compact.ts";
import fence from "./opencode_fence.mjs" with { type: "text" };

export { ACP_ENV } from "./antigravity_spec.ts";
export { RELEASE, TESTED } from "./opencode_release.ts";
/** For a relay of the hosted service's own, which holds the key there. */
export { withoutKey } from "./host/key_echo.ts";

type Env = Record<string, string>;

export const RUNNER = "opencode";
/** What it weighs while it works, in bytes, for whoever sizes a computer to its agents. The slot board gives each agent
 * 2 GB whatever it runs (hub/slots/sizing.ts), which this is well inside. */
export const MEMORY = 450 * 1024 * 1024;

/** Its folders under `home`. */
export const CONFIG_DIR = ".config/opencode";
export const DATABASE = ".local/share/opencode/opencode.db";
export const COMMANDS_FILE = "commands.sh";
/** What a session's conversation is, under `home`: one database. It is copied with ./opencode_db.ts `snapshot` (OpenCode
 * keeps its latest writes in a `-wal` file beside it), and put back with no `-wal` or `-shm` beside it. */
export const TRANSCRIPT_PATHS = [DATABASE];

/** The one provider OpenCode knows. A neutral name: it treats names it knows (openai, openrouter, …) in ways of its own. */
export const PROVIDER = "endpoint";
const PACKAGES: Record<SessionConnection["kind"], string> = { chat: "@ai-sdk/openai-compatible", responses: "@ai-sdk/openai", messages: "@ai-sdk/anthropic" };

/** How the service's relay (`hostedRelay`) marks an answer of its own, whose `error.message` a person reads as it is and
 * which ends the turn: the header names the failure's class. Any other answer is the endpoint's. */
export const REFUSED = { header: "x-fleetd-refused", classes: ["auth", "invalid_request", "network"] } as const;

/** A session's OpenCode beside what every ACP agent takes (`AcpSpec.opencode`). */
export type OpencodeSpec = {
  /** Its home, a folder of this session alone. */
  home: string;
  connection: SessionConnection;
  /** The key given with the launch, on a computer that keeps none (fleetd's own: the service's token for this session).
   * Absent: the host reads the connection's key on this machine at each call. */
  auth?: { kind: "key"; key: string };
  /** The address is the service's relay on this computer, not the endpoint itself. */
  hostedRelay?: true;
  /** The size a conversation shrinks at, in tokens; none: just under the model's context. */
  compactAt?: number;
  /** What the agent's commands get back: the session's own HOME and XDG folders, then its variables' file. */
  commands: { env: Env; file?: string };
};

export const args = (): string[] => ["acp"];

const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];
/** Set for OpenCode alone; its commands never see them (`commandsFile`). */
const SWITCHES: Env = {
  OPENCODE_PURE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
};
/** Every company's models, which OpenCode carries and a session on one endpoint has no use for: an empty list in their
 * place took it from 605 MB to 330 MB and from 0.4 s to 0.2 s a turn's own work (1.19.6, on the devbox). */
const MODELS_ENV = "OPENCODE_MODELS_PATH";
const MODELS_FILE = "models.json";
/** OpenCode 1.19.6 reads settings twice, and its newer reader takes no notice of its switches: from the working folder up
 * to the repo's root it runs the plugins, installs the packages and names the folders an `opencode.json` or `.opencode`
 * there asks for. It looks whether each is there with `access` and nothing else does, so to it none is: the agent still
 * reads and writes them as any file. Bun, which OpenCode is built with, runs this before OpenCode's own first line, and
 * doesn't start it when the file is missing: the session's host, which writes it and runs on Bun too, gives its place to
 * OpenCode alone (`fenceEnv`). */
const FENCE_ENV = "BUN_INSPECT_PRELOAD";
const FENCE_FILE = "fence.js";

/** The environment a session's host and its OpenCode start with: `env` with no model key or OpenCode setting of the
 * machine's, its own home and the fence's switches. */
export function spawnEnv(env: Env, home: string): Env {
  const clean = Object.entries(env).filter(([name]) => !XDG.includes(name) && !/^(?:OPENCODE_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|XAI_|GROK_|CURSOR_|CLAUDE_CODE_OAUTH_TOKEN|BUN_(?:BE_BUN|OPTIONS)$)/u.test(name));
  return { ...Object.fromEntries(clean), HOME: home, ...SWITCHES, [MODELS_ENV]: `${home}/${MODELS_FILE}`, SHELL: "/bin/bash", BASH_ENV: `${home}/${COMMANDS_FILE}` };
}

/** What the host adds to it for OpenCode's own process. */
export const fenceEnv = (home: string): Env => ({ [FENCE_ENV]: `${home}/${FENCE_FILE}` });

/** What the agent's commands and MCP servers get back: OpenCode's own home is no place for them. */
const ownHome = (env: Env): Env => Object.fromEntries(["HOME", ...XDG].flatMap((name) => (env[name] ? [[name, env[name]]] : [])));

/** What the host's ACP driver runs the session with (./host/acp.ts). `env`: the session's, before `spawnEnv`. */
export function spec(
  o: Omit<Parameters<typeof acpSpec>[0], "auth" | "model"> & Pick<OpencodeSpec, "home" | "connection" | "auth" | "hostedRelay"> & { env: Env; envFile?: string },
): AcpSpec & { opencode: OpencodeSpec } {
  const { compactAt: _, ...common } = acpSpec({ ...o, model: o.connection.model.id, auth: { kind: "signin" } });
  const back = ownHome(o.env);
  const given = Object.entries(back).map(([name, value]) => ({ name, value }));
  const at = compactAt(o.role ?? "plain");
  const { levels } = o.connection.model;
  return {
    ...common,
    mcpServers: (common.mcpServers as { command?: string; env?: { name: string; value: string }[] }[]).map((server) =>
      server.command === undefined ? server : { ...server, env: [...given.filter((v) => !server.env?.some((own) => own.name === v.name)), ...(server.env ?? [])] },
    ),
    agent: RUNNER,
    model: `${PROVIDER}/${o.connection.model.id}`,
    exactModel: true,
    effort: levels.length ? nearestBelow(levels, o.effort) : "",
    opencode: {
      home: o.home,
      connection: o.connection,
      ...(o.auth ? { auth: o.auth } : {}),
      ...(o.hostedRelay ? { hostedRelay: true as const } : {}),
      ...(at !== undefined ? { compactAt: at } : {}),
      commands: { env: back, ...(o.envFile ? { file: o.envFile } : {}) },
    },
  };
}

/** The room a model's answer gets when its endpoint names none; OpenCode never asks for more than 32,000. */
const OUTPUT_ROOM = 32_000;

/** The context and answer sizes OpenCode is told. It shrinks a conversation at `context - output`, so a role's size
 * (`compactAt`) is told as a smaller context. On Anthropic Messages it asks for up to as much again to think in, on top
 * of the answer: both have to fit what the model gives, and the context. */
export function limits(o: Pick<OpencodeSpec, "connection" | "compactAt">): { context: number; output: number } {
  const { context, maxOutput } = o.connection.model;
  const parts = o.connection.kind === "messages" && o.connection.model.levels.length ? 2 : 1;
  const output = Math.floor(Math.min(maxOutput ?? OUTPUT_ROOM * parts, OUTPUT_ROOM * parts, context / 4) / parts);
  const fits = context - output * (parts - 1);
  return { context: o.compactAt === undefined ? fits : Math.min(fits, o.compactAt + output), output };
}

/** Every level OpenCode has a setting of its own for, by some model's name: off unless the connection's model lists it. */
const BUILT_IN_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default", "thinking"];

function level(kind: SessionConnection["kind"], effort: Effort): Record<string, unknown> {
  if (kind === "chat") return { reasoningEffort: effort };
  if (kind === "messages") return { effort };
  return { reasoningEffort: effort, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] };
}

type Action = "allow" | "ask" | "deny";

/** Claude's tool names in a rule, as OpenCode's permissions name what they do. Its `edit` is every way to write a file. */
const TOOLS: Readonly<Record<string, string>> = { Bash: "bash", Read: "read", Edit: "edit", Write: "edit", WebFetch: "webfetch" };

/** OpenCode's own tools no session gets: subagents, its question and plan prompts (nobody sits there to answer), skills
 * from folders, a search that sends the query to a service nobody chose, and language servers. */
const OFF = ["task", "question", "plan_enter", "plan_exit", "skill", "websearch", "lsp"];

/** A role's rules, in Claude's words, as OpenCode's permissions: everything runs (or, in approval mode, asks the host),
 * but what is denied. Its last matching rule wins, so the order here is the ranking. */
export function permissions(o: Pick<AcpSpec, "approval" | "deny" | "ask">): Record<string, Action | Record<string, Action>> {
  const all: Action = o.approval ? "ask" : "allow";
  // `*` first. Its questions about a folder outside the session's and about a repeated call are asked on top of the
  // call's own, which is the one fleetd puts to a person.
  const out: Record<string, Action | Record<string, Action>> = { "*": all, external_directory: "allow", doom_loop: "allow" };
  const add = (rules: string[], action: Action) => {
    for (const rule of rules) {
      const [, name, pattern] = /^([^(]+)(?:\((.*)\))?$/su.exec(rule) ?? [];
      const mcp = /^mcp__(.+?)__(.+)$/u.exec(name ?? "");
      const key = mcp ? toolName(mcp[1]!, mcp[2]!) : TOOLS[name ?? ""];
      if (!key) continue;
      if (pattern === undefined) out[key] = action;
      else if (out[key] !== "deny") {
        // It would read a leading ~ or $HOME as its own home, where the rule means the words as typed.
        const typed = pattern.replace(/^~/u, "?").replace(/^\$HOME/u, "?HOME");
        out[key] = { ...(typeof out[key] === "object" ? out[key] : { "*": out[key] ?? all }), [typed]: action };
      }
    }
  };
  add(o.ask, "ask");
  add(o.deny, "deny");
  for (const name of OFF) out[name] = "deny";
  return out;
}

/** An MCP tool as OpenCode names it to the model. */
export const toolName = (server: string, tool: string): string => [server, tool].map((s) => s.replace(/[^a-zA-Z0-9_-]/gu, "_")).join("_");

/** JSON OpenCode reads as it is: it replaces `{env:X}` and `{file:X}` in the file's text before it parses it. */
const literal = (value: unknown): string => JSON.stringify(value, null, 1).replace(/\{(?=env:|file:)/gu, "\\u007b");

const PLUGIN = "@opencode-ai/plugin";

/**
 * OpenCode's whole settings folder, by path under `home`: its host writes it at each start, since the relay's address,
 * its token and the prompt are the start's own. `search`: the machine has ripgrep, which OpenCode would otherwise fetch
 * at its first search; without it, its two search tools are off and the agent searches with its shell.
 */
export function settings(o: AcpSpec & { opencode: OpencodeSpec }, relay: { url: string; token: string }, search: boolean): Record<string, string> {
  const { connection } = o.opencode;
  const { model } = connection;
  const off = { disable: true };
  const config = {
    model: o.model,
    small_model: o.model,
    enabled_providers: [PROVIDER],
    provider: {
      [PROVIDER]: {
        name: connection.name,
        npm: PACKAGES[connection.kind],
        // How long a call may take is the relay's to say; OpenCode would give up on a slow first word after 5 minutes.
        options: { baseURL: relay.url, apiKey: relay.token, timeout: false, headerTimeout: false },
        models: {
          [model.id]: {
            id: model.id,
            name: model.name,
            tool_call: true,
            attachment: model.images,
            reasoning: model.levels.length > 0,
            modalities: { input: model.images ? ["text", "image"] : ["text"], output: ["text"] },
            limit: limits(o.opencode),
            variants: {
              ...Object.fromEntries(BUILT_IN_LEVELS.map((name) => [name, { disabled: true }])),
              ...Object.fromEntries(model.levels.map((name) => [name, level(connection.kind, name)])),
            },
          },
        },
      },
    },
    agent: {
      build: o.systemPrompt ? { prompt: "{file:./prompt.md}" } : {},
      plan: off,
      general: off,
      explore: off,
      title: off,
    },
    default_agent: "build",
    permission: { ...permissions(o), ...(search ? {} : { grep: "deny", glob: "deny" }) },
    instructions: [`${o.cwd}/AGENTS.md`],
    share: "disabled",
    autoupdate: false,
    snapshot: false,
    formatter: false,
    lsp: false,
    // Its trimming of old tool results is off, as by its default: it tells of each trimmed call as if it were new, and the
    // endpoint then reads the whole conversation again at full price.
    compaction: { auto: true, prune: false },
    experimental: {
      // A tool fleetd refuses is an answer the model reads, not the turn's end.
      continue_loop_on_deny: true,
      // fleetd's own tools may take their time (a file sent, a page opened); OpenCode would drop one after 30 s.
      mcp_timeout: 60 * 60_000,
    },
  };
  return {
    [`${CONFIG_DIR}/opencode.json`]: literal(config).replace('"\\u007bfile:./prompt.md}"', '"{file:./prompt.md}"'),
    ...(o.systemPrompt ? { [`${CONFIG_DIR}/prompt.md`]: o.systemPrompt } : {}),
    // OpenCode installs its plugin package in a settings folder it can write. This one it can't; for a computer whose
    // agents run as root, which no read-only folder stops, these also say it is there already.
    [`${CONFIG_DIR}/package.json`]: JSON.stringify({ dependencies: { [PLUGIN]: "0.0.0" } }),
    [`${CONFIG_DIR}/package-lock.json`]: JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [PLUGIN]: "0.0.0" } } } }),
    [`${CONFIG_DIR}/node_modules/.keep`]: "",
    [`${CONFIG_DIR}/.gitignore`]: "*\n",
    [MODELS_FILE]: "{}",
    [FENCE_FILE]: fence,
    [COMMANDS_FILE]: commandsFile(o.opencode.commands),
  };
}

const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** What each command's bash reads first (`BASH_ENV`): the session's own home back, no switch of OpenCode's, then the
 * file with the bot's and the order's variables. */
export function commandsFile(o: OpencodeSpec["commands"]): string {
  return [
    // The last three are OpenCode's own marks on what it starts.
    `unset ${[...Object.keys(SWITCHES), MODELS_ENV, FENCE_ENV, ...XDG, "BASH_ENV", "OPENCODE", "OPENCODE_PID", "OPENCODE_CLIENT"].join(" ")}`,
    ...Object.entries(o.env).map(([name, value]) => `export ${name}=${quoted(value)}`),
    ...(o.file ? [`if [ -f ${quoted(o.file)} ]; then BASH_ENV=${quoted(o.file)}; export BASH_ENV; . ${quoted(o.file)}; fi`] : []),
    "",
  ].join("\n");
}

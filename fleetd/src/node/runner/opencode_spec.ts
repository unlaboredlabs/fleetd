// OpenCode's launch for a session on an endpoint a person added (shared/connections.ts), wherever it runs (this machine,
// or a box: fleetd hosted imports it as `fleetd/box/opencode`): its argv and environment, the ACP spec the session's
// host drives it with (./host/acp.ts), and the settings that host writes for it at each start (`settings`). Box side
// (docs/CONTRIBUTING.md "The package"): what reads this machine is ./opencode.ts.
//
// The fence. OpenCode reads settings, plugins, MCP servers, agents and skills from its home, the repo and the machine,
// and runs what it finds. A session's gets none of them: a home of its own (`home`, one folder per session), its switches
// for the repo's and Claude Code's folders (`SWITCHES`), and one settings folder only the session's host writes, read-only
// while it runs, with the only plugin there is (`FOREGROUND`). In that folder every tool is off but the ones named
// (`permissions`), so one a later OpenCode adds is off too. The repo's AGENTS.md is passed by its path. The commands the
// agent runs get the session's own home back (`commandsFile`). It never holds the endpoint's key:
// ./host/opencode_relay.ts does.
import type { Effort } from "../../shared/contracts.ts";
import type { SessionConnection } from "../../shared/connections.ts";
import { nearestBelow } from "../../shared/efforts.ts";
import type { SessionRole } from "../sessions/types.ts";
import { type AcpSpec, spec as acpSpec } from "./antigravity_spec.ts";
import { compactAt } from "./claude/compact.ts";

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
const PACKAGES: Record<SessionConnection["kind"], string> = {
  chat: "@opencode/ai/providers/openai-compatible",
  responses: "@opencode/ai/providers/openai-compatible/responses",
  messages: "@opencode/ai/providers/anthropic-compatible",
};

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
  /** What was said so far, for a new conversation when the one it had can't be opened. */
  history?: string;
  /** What the agent's commands get back: the session's own HOME and XDG folders, then its variables' file. */
  commands: { env: Env; file?: string };
};

export const args = (): string[] => ["acp"];

const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];
/** Set for OpenCode alone; its commands never see them (`commandsFile`). */
const SWITCHES: Env = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  // It would read its settings again when a file in their folder changes, and watch the repo's folders.
  OPENCODE_DISABLE_FILEWATCHER: "1",
};
/** Every company's models, which OpenCode carries and a session on one endpoint has no use for: an empty list in their
 * place. */
const MODELS_ENV = "OPENCODE_MODELS_PATH";
const MODELS_FILE = "models.json";

/** The environment a session's host and its OpenCode start with: `env` with no model key or OpenCode setting of the
 * machine's, its own home and the fence's switches. */
export function spawnEnv(env: Env, home: string): Env {
  const clean = Object.entries(env).filter(([name]) => !XDG.includes(name) && !/^(?:OPENCODE_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|XAI_|GROK_|CURSOR_|CLAUDE_CODE_OAUTH_TOKEN|BUN_(?:BE_BUN|OPTIONS)$)/u.test(name));
  return { ...Object.fromEntries(clean), HOME: home, ...SWITCHES, [MODELS_ENV]: `${home}/${MODELS_FILE}`, SHELL: "/bin/bash", BASH_ENV: `${home}/${COMMANDS_FILE}` };
}

/** What the agent's commands and MCP servers get back: OpenCode's own home is no place for them. */
const ownHome = (env: Env): Env => Object.fromEntries(["HOME", ...XDG].flatMap((name) => (env[name] ? [[name, env[name]]] : [])));

/** What the host's ACP driver runs the session with (./host/acp.ts). `env`: the session's, before `spawnEnv`. */
export function spec(
  o: Omit<Parameters<typeof acpSpec>[0], "auth" | "model"> & Pick<OpencodeSpec, "home" | "connection" | "auth" | "hostedRelay" | "history"> & { env: Env; envFile?: string },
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
      ...(o.history ? { history: o.history } : {}),
      commands: { env: back, ...(o.envFile ? { file: o.envFile } : {}) },
    },
  };
}

/** The room a model's answer gets when its endpoint names none. */
const OUTPUT_ROOM = 32_000;

/** The context and answer sizes OpenCode is told. It shrinks a conversation at `context - output` (`compaction.buffer`),
 * so a role's size (`compactAt`) is told as a smaller context. On Anthropic Messages the answer's room is also what the
 * model thinks in: twice as much. */
export function limits(o: Pick<OpencodeSpec, "connection" | "compactAt">): { context: number; output: number } {
  const { context, maxOutput } = o.connection.model;
  const room = o.connection.kind === "messages" && o.connection.model.levels.length ? 2 * OUTPUT_ROOM : OUTPUT_ROOM;
  const output = Math.floor(Math.min(maxOutput ?? room, room, context / 4));
  return { context: o.compactAt === undefined ? context : Math.min(context, o.compactAt + output), output };
}

function level(kind: SessionConnection["kind"], effort: Effort): Record<string, unknown> {
  if (kind === "chat") return { reasoningEffort: effort };
  if (kind === "messages") return { effort };
  return { reasoningEffort: effort, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] };
}

type Effect = "allow" | "ask" | "deny";
export type Rule = { action: string; resource: string; effect: Effect };

/** Claude's tool names in a rule, as OpenCode's permissions name what they do. Its `edit` is every way to write a file. */
const TOOLS: Readonly<Record<string, string>> = { Bash: "shell", Read: "read", Edit: "edit", Write: "edit", WebFetch: "webfetch" };

/** OpenCode's own tools a session gets. Off with all others: subagents, its questions (nobody sits there to answer),
 * skills from folders, and a search that sends the query to a service nobody chose. */
const ON = ["shell", "read", "edit", "glob", "grep", "webfetch", "todowrite"];

/** A role's rules, in Claude's words, as OpenCode's: its own tools and the session's MCP servers' run (or, in approval
 * mode, ask the host), but what is denied. Its last matching rule wins, so the order here is the ranking. */
export function permissions(o: Pick<AcpSpec, "approval" | "deny" | "ask" | "mcpServers">): Rule[] {
  const effect: Effect = o.approval ? "ask" : "allow";
  const servers = o.mcpServers.map((s) => `${toolName((s as { name: string }).name, "")}*`);
  const rules = (given: string[], effect: Effect): Rule[] =>
    given.flatMap((rule) => {
      const [, name = "", pattern] = /^([^(]+)(?:\((.*)\))?$/su.exec(rule) ?? [];
      const mcp = /^mcp__(.+?)__(.+)$/u.exec(name);
      const action = mcp ? toolName(mcp[1]!, mcp[2]!) : TOOLS[name];
      // It would read a leading ~ or $HOME as its own home, where the rule means the words as typed.
      return action ? [{ action, resource: pattern?.replace(/^~/u, "?").replace(/^\$HOME/u, "?HOME") ?? "*", effect }] : [];
    });
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...[...ON, ...servers].map((action) => ({ action, resource: "*", effect })),
    // Asked on top of the call's own question, which is the one fleetd puts to a person.
    { action: "external_directory", resource: "*", effect: "allow" },
    ...rules(o.ask, "ask"),
    ...rules(o.deny, "deny"),
  ];
}

/** An MCP tool as OpenCode names it to the model. */
export const toolName = (server: string, tool: string): string => [server, tool].map((s) => s.replace(/[^a-zA-Z0-9_-]/gu, "_")).join("_");

/** JSON OpenCode reads as it is: it replaces `{env:X}` and `{file:X}` in the file's text before it parses it. */
const literal = (value: unknown): string => JSON.stringify(value, null, 1).replace(/\{(?=env:|file:)/gu, "\\u007b");

const SHELL_PLUGIN = "fleetd-shell";
/** The one plugin a session has, fleetd's own: a command keeps its call until it ends, and is stopped at its timeout.
 * OpenCode would move it to the background there, or when the model asks, and wake the session once it ended: a turn
 * nobody sent, that no stop reaches and whose end it doesn't tell. A call of its automations is never moved (its
 * tool/plugin/shell.ts), and `background` is what makes the timeout stop the command. No `cancel`: a stop then ends the
 * call at once. */
const FOREGROUND = `const input = {
  type: "object",
  properties: {
    command: { type: "string", description: "Shell command string to execute" },
    workdir: { type: "string", description: "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead." },
    timeout: { type: "integer", minimum: 0, description: "Optional timeout in milliseconds, 120000 (2 minutes) unless given. The command is stopped at it: give a long build or test run a larger one." },
  },
  required: ["command"],
};
export default {
  id: "fleetd.shell",
  effect: (ctx) =>
    ctx.tool.transform((tools) =>
      tools.update("shell", (tool) => {
        const run = tool.execute;
        tool.input = input;
        tool.description = tool.description.replace(/Commands still running after .*? when they complete\\./, "A command still running at its timeout is stopped.");
        tool.execute = ({ command, workdir, timeout }, context) =>
          run({ command, ...(workdir ? { workdir } : {}), timeout: timeout || 120000, background: true }, { ...context, cancel: undefined, automation: { id: "fleetd" } });
      }),
    ),
};
`;

/** OpenCode's whole settings folder, by path under `home`: its host writes it at each start, since the relay's address, its
 * token and the prompt are the start's own. */
export function settings(o: AcpSpec & { opencode: OpencodeSpec }, relay: { url: string; token: string }): Record<string, string> {
  const { connection } = o.opencode;
  const { model } = connection;
  const limit = limits(o.opencode);
  const off = { disabled: true };
  const config = {
    model: o.model,
    providers: {
      [PROVIDER]: {
        name: connection.name,
        package: PACKAGES[connection.kind],
        // The name every endpoint of this kind knows it by.
        ...(connection.kind === "chat" ? { compatibility: { maxTokensField: "max_tokens" } } : {}),
        // How long a call may take is the relay's to say; OpenCode would give up on a slow first word after 5 minutes.
        settings: { baseURL: relay.url, apiKey: relay.token, headerTimeout: false, chunkTimeout: false },
        models: {
          [model.id]: {
            modelID: model.id,
            name: model.name,
            // Its own levels for a model's name are off: only the ones the connection lists are there.
            capabilities: { tools: true, input: model.images ? ["text", "image"] : ["text"], output: ["text"], reasoning: { supported: model.levels.length > 0 } },
            limit,
            variants: model.levels.map((id) => ({ id, settings: level(connection.kind, id) })),
          },
        },
      },
    },
    agents: {
      // Its own rule for this agent lets it ask questions, after the ones below.
      build: { ...(o.systemPrompt ? { system: o.systemPrompt } : {}), permissions: [{ action: "question", resource: "*", effect: "deny" }] },
      plan: off,
      general: off,
      explore: off,
      title: off,
      summary: off,
    },
    default_agent: "build",
    permissions: permissions(o),
    // Off: its tools to rename and move the session and to delete worktrees, which no rule above can take from it.
    plugins: ["-opencode.tools", `./${SHELL_PLUGIN}`],
    instructions: [`${o.cwd}/AGENTS.md`],
    share: "disabled",
    update: "disable",
    automations: false,
    snapshots: false,
    formatter: false,
    lsp: false,
    // In the background it would write summaries ahead of time, some of them for nothing, each at the price of a call.
    compaction: { auto: true, background: false, buffer: limit.output },
    // An image stays in the conversation's database, not in a file beside it, or a copy (./opencode_db.ts) would lack it.
    experimental: { todo: true, media_blob: false },
  };
  return {
    [`${CONFIG_DIR}/opencode.json`]: literal(config),
    [`${CONFIG_DIR}/${SHELL_PLUGIN}/index.js`]: FOREGROUND,
    [MODELS_FILE]: "{}",
    [COMMANDS_FILE]: commandsFile(o.opencode.commands),
  };
}

const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** What each command's bash reads first (`BASH_ENV`): the session's own home back, no switch of OpenCode's, then the
 * file with the bot's and the order's variables. */
export function commandsFile(o: OpencodeSpec["commands"]): string {
  return [
    // The last ones are OpenCode's own marks on what it starts.
    `unset ${[...Object.keys(SWITCHES), MODELS_ENV, ...XDG, "BASH_ENV", "OPENCODE", "OPENCODE_CLIENT", "OPENCODE_TERMINAL"].join(" ")}`,
    ...Object.entries(o.env).map(([name, value]) => `export ${name}=${quoted(value)}`),
    ...(o.file ? [`if [ -f ${quoted(o.file)} ]; then BASH_ENV=${quoted(o.file)}; export BASH_ENV; . ${quoted(o.file)}; fi`] : []),
    "",
  ].join("\n");
}

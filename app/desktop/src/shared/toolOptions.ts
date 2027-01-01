// The command-line flags and environment variables an owner or admin gives a coding tool (Settings › AI & models › Flags
// and variables), for the apps, the hub, the node and fleetd cloud: how a typed line is read, and what is fleetd's own. Any
// flag may be typed; the ones fleetd itself starts the tool with, or that would let work go on unseen, are refused with
// the reason, while typing and again wherever they are saved or used. Whether a tool takes the rest, one real start says.

export const CODING_TOOLS = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity" },
  { id: "grok", name: "Grok Build" },
  { id: "opencode", name: "OpenCode" },
] as const;
export type CodingToolId = (typeof CODING_TOOLS)[number]["id"];

export const isCodingTool = (id: string): id is CodingToolId => CODING_TOOLS.some((t) => t.id === id);
export const codingToolName = (id: string): string => CODING_TOOLS.find((t) => t.id === id)?.name ?? id;

/** A flag with the values after it: `["--betas", "a", "b"]`. */
export type ToolFlag = string[];
/** What is wrong with a flag or a variable: `what` is its name, never a value. */
export type ToolOptionProblem = { what: string; text: string };

export const FLAGS_MAX = 20;
export const FLAG_LINE_MAX = 2000;
export const VARIABLES_MAX = 30;
/** As every secret a machine keeps: one line of at most 4 KiB. */
export const VARIABLE_MAX_BYTES = 4096;

const WHY = {
  model: "fleetd starts it on the model picked in AI & models.",
  effort: "fleetd starts it at the reasoning level picked with the model.",
  session: "fleetd starts and resumes its conversations.",
  allowed: "fleetd decides what it may do and which folders it works in.",
  settings: "fleetd gives it its settings.",
  home: "fleetd gives it its home, settings and memory, which a restart needs to find again.",
  mcp: "fleetd gives it its connections. Add them in Connections.",
  prompt: "fleetd gives it its instructions.",
  output: "fleetd talks with it this way.",
  work: "fleetd starts every agent itself, so none runs where you can't see or stop it.",
  ends: "The tool would answer it and stop.",
  account: "Keys, sign-ins and addresses are set in AI & models, so work is paid by the right account.",
  compact: "fleetd shrinks long conversations itself.",
  update: "fleetd keeps to a version it was tested with.",
  code: "It runs code or loosens checks before the tool starts.",
  own: "It is fleetd's own.",
} as const;
type Why = keyof typeof WHY;

const words = (text: string) => text.split(/\s+/u).filter(Boolean);

/** A flag's name as every way of writing it: `--no-session_persistence` and `--sessionPersistence` are one. */
const bare = (name: string) => name.replace(/[-_]/gu, "").toLowerCase();

type Refused = Partial<Record<Why, string>>;

/** fleetd's own flags of every tool, by why. A flag's `no` form is refused with it. */
const EVERYWHERE: Refused = {
  model: "model fallback-model small-model",
  effort: "effort reasoning-effort thinking max-thinking-tokens",
  session: "resume continue session session-id fork fork-session",
  allowed: "dangerously-skip-permissions yolo cwd",
  output: "output-format input-format",
  ends: "help version",
};

const FLAGS: Record<CodingToolId, Refused> = {
  claude: {
    model: "advisor",
    effort: "thinking-display",
    session: "no-session-persistence session-persistence from-pr resume-session-at rewind-files prefill session-mirror",
    allowed: "permission-mode permission-prompt-tool allow-dangerously-skip-permissions tools allowed-tools disallowed-tools add-dir worktree",
    settings: "settings setting-sources managed-settings bare safe-mode plugin-dir plugin-url disable-slash-commands",
    mcp: "mcp-config strict-mcp-config channels dangerously-load-development-channels",
    prompt: "system-prompt system-prompt-file append-system-prompt append-system-prompt-file append-subagent-system-prompt exclude-dynamic-system-prompt-sections",
    output: "print include-partial-messages replay-user-messages verbose json-schema include-hook-events prompt-suggestions sdk-url",
    work: "agent agents background bg tmux chrome ide remote remote-control rc teleport cloud teammate-mode",
    ends: "init init-only maintenance",
  },
  codex: {
    account: "forced-login-method startup-sign-out startup-oauth",
    settings: "profile",
    home: "log-dir",
    output: "stdio listen code-mode-host startup-client-info",
    prompt: "cloud-skills-snapshot",
    ends: "print-startup-config",
  },
  antigravity: {
    allowed: "add-dir sandbox",
    home: "gemini-dir app-data-dir cli-dir-name",
    account: "cloud-code-endpoint login use-stubby-auth",
    settings: "include-default-customizations is-google3-workspace",
    output: "stdio worker process-per-session",
    mcp: "ide-mcp-port",
    work: "agent",
  },
  grok: {
    allowed: "trust always-approve allow deny tools disallowed-tools permission-mode sandbox worktree add-dir directory",
    session: "restore-code",
    home: "memory experimental-memory",
    settings: "settings config plugin-dir",
    mcp: "mcp-config",
    prompt: "system-prompt system-prompt-override rules append-system-prompt",
    output: "single prompt prompt-file prompt-json verbatim json-schema",
    work: "subagents agent agents best-of-n check background",
    update: "auto-update",
    account: "api-key endpoint base-url",
  },
  opencode: {
    output: "port hostname mdns mdns-domain cors",
    account: "login",
    settings: "pure",
    prompt: "prompt",
    work: "agent",
    ends: "wizard completions",
  },
};

/** One-letter flags: their case counts. */
const SHORT: Partial<Record<CodingToolId, Record<string, Why>>> = {
  claude: { p: "output", c: "session", r: "session", w: "allowed", v: "ends", h: "ends" },
  codex: { p: "settings", m: "model", s: "allowed", a: "allowed", C: "allowed", h: "ends", V: "ends" },
  antigravity: { p: "output", c: "session", i: "output", h: "ends", v: "ends" },
  grok: { p: "output", m: "model", c: "session", r: "session", s: "session", w: "allowed", h: "ends", v: "ends", V: "ends" },
  opencode: { h: "ends", v: "ends", m: "model", c: "session", s: "session" },
};

const flagsOf = (id: CodingToolId): Map<string, Why> => {
  const out = new Map<string, Why>();
  for (const refused of [EVERYWHERE, FLAGS[id]]) {
    for (const [why, names] of Object.entries(refused)) for (const name of words(names)) out.set(bare(name), why as Why);
  }
  return out;
};
const REFUSED = Object.fromEntries(CODING_TOOLS.map(({ id }) => [id, flagsOf(id)])) as Record<CodingToolId, Map<string, Why>>;

/** Searching the web, which fleetd keeps off in Codex. */
const CODEX_SEARCH = /^(?:standalone_)?web_search/u;
/** What fleetd turns off in Codex: switched on by name, or by its settings, it is refused.
 * Monitor wakes agents between turns. A long clock.sleep inside a turn looks like a stalled model to the watchdog. */
export const CODEX_OFF = ["multi_agent", "multi_agent_v2", "guardian_approval", "apps", "hooks", "plugins", "browser_use", "computer_use", "image_generation", "goals", "sleep_tool", "shell_snapshot", "enable_request_compression", "skill_mcp_dependency_install"] as const;
const CODEX_OLD_NAMES = ["collab", "connectors", "codex_hooks", "memories", "memory_tool"];
const CODEX_FEATURES = new Set<string>([...CODEX_OFF, ...CODEX_OLD_NAMES]);

/** Codex's settings (`-c key=value`) that are fleetd's: by the key's first part, or how it begins (`*`). */
const CODEX_SETTINGS: Refused = {
  account: "model_provider model_providers openai_base_url chatgpt_base_url experimental_realtime* forced_* cli_auth* mcp_oauth* preferred_auth_method oss_provider",
  effort: "model_reasoning* plan_mode_reasoning_effort",
  compact: "model_context_window model_auto_compact* compact_prompt experimental_compact*",
  prompt: "instructions developer_instructions base_instructions model_instructions_file experimental_instructions_file project_doc* include_* personality",
  model: "model review_model model_catalog_json service_tier",
  allowed: "approval* approvals* sandbox* permissions default_permissions projects project_root_markers allow_login_shell",
  mcp: "mcp*",
  work: "agents apps multi_agent*",
  code: "notify hooks plugins marketplaces skills shell_environment_policy zsh_path js_repl* experimental_use* tool_suggest",
  home: "profile profiles sqlite_home memories history log_dir",
  update: "check_for_update*",
};

const codexFeature = (name: string): Why | undefined => (CODEX_SEARCH.test(name) ? "allowed" : CODEX_FEATURES.has(name) ? "work" : undefined);

function codexSetting(assignment: string): Why | undefined {
  const eq = assignment.indexOf("=");
  const path = (eq < 0 ? assignment : assignment.slice(0, eq)).split(".").map((part) => part.trim().replace(/^(["'])(.*)\1$/u, "$2").toLowerCase());
  const [first = "", second] = path;
  if (first === "features") return second === undefined ? "work" : codexFeature(second);
  if (CODEX_SEARCH.test(first) || (first === "tools" && (second === undefined || CODEX_SEARCH.test(second)))) return "allowed";
  for (const [why, names] of Object.entries(CODEX_SETTINGS)) {
    if (words(names).some((n) => (n.endsWith("*") ? first.startsWith(n.slice(0, -1)) : first === n))) return why as Why;
  }
  return undefined;
}

/** A typed line as a shell reads its words: quotes and backslashes, and nothing else. Undefined for an open quote. */
export function wordsOf(line: string): string[] | undefined {
  const out: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && /["\\$`]/u.test(line[i + 1] ?? "")) word = (word ?? "") + line.charAt(++i);
      else word = (word ?? "") + ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= "";
    } else if (ch === "\\" && i + 1 < line.length) word = (word ?? "") + line.charAt(++i);
    else if (/\s/u.test(ch)) {
      if (word !== undefined) out.push(word);
      word = undefined;
    } else word = (word ?? "") + ch;
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) out.push(word);
  return out;
}

const isFlag = (word: string) => /^-(?!\d)./u.test(word);
/** `--max-turns` of `--max-turns=3`: what a message may name, never its value. */
export const flagName = (word: string): string => word.replace(/=.*/su, "");
const shownFlag = (word: string): string => {
  const name = flagName(word);
  return name.length > 60 ? `${name.slice(0, 60)}…` : name;
};

function flagWhy(tool: CodingToolId, [word = "", ...values]: ToolFlag): Why | undefined {
  const name = flagName(word);
  const long = name.startsWith("--") || (tool === "antigravity" && name.length > 2);
  if (long) {
    const key = bare(name.replace(/^-+/u, ""));
    const refused = REFUSED[tool];
    const why = refused.get(key) ?? (key.startsWith("no") ? refused.get(key.slice(2)) : undefined);
    if (why !== undefined) return why;
    if (tool !== "codex") return undefined;
    const given = word.includes("=") ? [word.slice(word.indexOf("=") + 1), ...values] : values;
    if (key === "config") return given.map(codexSetting).find((w) => w !== undefined);
    if (key === "enable" || key === "disable") return given.map((f) => codexFeature(f.toLowerCase())).find((w) => w !== undefined);
    return undefined;
  }
  if (tool === "codex" && name === "-c") return (word.startsWith("-c=") ? [word.slice(3), ...values] : values).map(codexSetting).find((w) => w !== undefined);
  return SHORT[tool]?.[name.slice(1)];
}

/** The flags in `line`, or what is wrong with it: the first flag of fleetd's own, a word no flag takes, an open quote. */
export function readFlags(tool: CodingToolId, line: string): { flags: ToolFlag[] } | { problem: ToolOptionProblem } {
  const read = splitFlags(line);
  const problem = "flags" in read ? flagsProblem(tool, read.flags) : undefined;
  return problem === undefined ? read : { problem };
}

/** The flags in `line` whosever they are: one saved may have become fleetd's own since. */
export function splitFlags(line: string): { flags: ToolFlag[] } | { problem: ToolOptionProblem } {
  const no = (what: string, text: string) => ({ problem: { what, text } });
  if (line.length > FLAG_LINE_MAX) return no("", `Flags take at most ${FLAG_LINE_MAX.toLocaleString("en-US")} characters.`);
  if (/[^\P{Cc}\s]/u.test(line)) return no("", "Flags are plain text.");
  const all = wordsOf(line);
  if (all === undefined) return no("", "A quote isn't closed.");
  const flags: ToolFlag[] = [];
  for (const word of all) {
    if (word === "--") return no("--", "“--” ends the flags. Leave it out.");
    if (isFlag(word)) flags.push([word]);
    else if (flags.length === 0) return no("", "Start with a flag, such as --name or --name value.");
    else flags.at(-1)?.push(word);
  }
  return { flags };
}

/** What is wrong with `flags` read already: asked again where they are saved and used, by the fleetd that is there. */
export function flagsProblem(tool: CodingToolId, flags: readonly ToolFlag[]): ToolOptionProblem | undefined {
  if (flags.length > FLAGS_MAX) return { what: "", text: `A tool takes at most ${FLAGS_MAX} flags.` };
  for (const flag of flags) {
    const [word = ""] = flag;
    const shown = shownFlag(word);
    if (!isFlag(word) || word === "--") return { what: shown, text: "Start with a flag, such as --name or --name value." };
    // `-pc` is `-p -c` to most tools, and `-cmodel=x` is `-c model=x`: written out, each can be told apart.
    if (!word.startsWith("--") && tool !== "antigravity" && flagName(word).length > 2) return { what: shown.slice(0, 2), text: "Write each one-letter flag on its own, with its value after a space." };
    const why = flagWhy(tool, flag);
    if (why !== undefined) return { what: shown, text: `${shown} can't be set here. ${WHY[why]}` };
  }
  return undefined;
}

const TOOL_VARS = /^(?:ANTHROPIC|CLAUDE(?:_CODE)?|OPENAI|AZURE_OPENAI|CODEX|CHATGPT|GEMINI|GOOGLE(?:_CLOUD|_GENAI)?|VERTEX|AGY|ANTIGRAVITY|CLOUD_CODE|XAI|GROK|CURSOR|OPENCODE|OPENROUTER)_/u;

/** Variables refused for every tool, the first rule that fits giving the reason. */
const VARIABLES: readonly (readonly [Why, RegExp])[] = [
  ["own", /^(?:FLEETD_.*|PATH|PWD|OLDPWD|USER|LOGNAME|TERM|TMPDIR|TMP|TEMP|CLAUDECODE|CLAUDE_CODE_(?:TMPDIR|ENTRYPOINT|SSE_PORT|CHILD_SESSION|SILENT_TURN_REMINDER|STARTUP_FAILURE_RESULTS)|OP_SERVICE_ACCOUNT_TOKEN)$/u],
  ["code", /^(?:LD_.*|DYLD_.*|NODE_(?:OPTIONS|PATH|TLS_REJECT_UNAUTHORIZED|REPL_.*)|BUN_.*|BASH_ENV|ENV|SHELL|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|IFS|ZDOTDIR|GIT_.*|PERL5OPT|PERL5DB|RUBYOPT|PYTHONSTARTUP|JAVA_TOOL_OPTIONS|(?:RUSTC|CARGO)_.*WRAPPER|CLAUDE_CODE_(?:SHELL.*|GIT_BASH_PATH|.*SANDBOX.*))$/u],
  ["compact", /^(?:DISABLE_(?:AUTO_)?COMPACT|CLAUDE_CODE_MAX_CONTEXT_TOKENS|(?:CLAUDE|AGY|GEMINI|CODEX|GROK|OPENCODE)_.*COMPACT.*)$/u],
  ["update", /^(?:DISABLE_(?:AUTOUPDATER|UPDATES)|FORCE_AUTOUPDATE_PLUGINS|(?:CLAUDE_CODE|CODEX|AGY|GEMINI|GROK|OPENCODE)_.*(?:AUTO_?UPDATE|UPDATER?).*)$/u],
  ["work", /^(?:CLAUDE_CODE_(?:.*(?:BACKGROUND|WORKFLOW|AGENT|TEAM|SUBAGENT|FORK|COORDINATOR|CRON|REMOTE|BRIDGE|DAEMON|TASK_LIST|WORKTREE).*)|CLAUDE_AGENT.*|CLAUDE_AUTO_BACKGROUND_TASKS|GROK_(?:SUBAGENTS?|GOAL|.*AGENT.*)|CODEX_.*AGENT.*|OPENCODE_.*(?:SUBAGENT|BACKGROUND|AGENT).*)$/u],
  ["model", /^(?:(?:CLAUDE_CODE|CLAUDE|ANTHROPIC|OPENAI|CODEX|GEMINI|GOOGLE|AGY|XAI|GROK|OPENCODE)_(?:.*_)?MODELS?(?:_.*)?|CLAUDE_CODE_(?:.*FAST_MODE.*))$/u],
  ["effort", /^(?:CLAUDE|GROK|XAI|CODEX|OPENAI|AGY|GEMINI|OPENCODE)_.*(?:EFFORT|REASONING).*$/u],
  ["home", /^(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|XDG_.*|(?:CLAUDE|CODEX|GEMINI|AGY|GROK|OPENCODE|ANTIGRAVITY)(?:_.*)?_(?:HOME|DIR|DB|CONFIG(?:_.*)?)|CODEX_SQLITE.*|CLAUDE_ENV_FILE|CLAUDE_CODE_(?:.*(?:MEMORY|SESSION|RESUME|PLUGIN|SKILL|SETTINGS|HOOK|SIMPLE|TRANSCRIPT|CLAUDE_MDS).*)|GROK_MEMORY|OPENCODE_(?:PURE|DISABLE_.*|PERMISSION|TUI.*|CLIENT|PLUGIN.*|AUTH_CONTENT|SERVER_.*|FILEWATCHER_.*|SIMULATE|PTY_HANDOFF)|SKIP_PRECOMPACT.*)$/u],
  ["mcp", /^(?:ENABLE_CLAUDEAI_MCP_SERVERS|CLAUDE_CODE_.*MCP.*)$/u],
  ["account", /^(?:API_KEY_HELPER.*|.*_USE_(?:BEDROCK|VERTEX|VERTEXAI|FOUNDRY|MANTLE|ANTHROPIC_.*|GATEWAY|STUBBY.*)|CLAUDE_CODE_(?:API_.*|HOST_.*|SKIP_.*AUTH.*|OAUTH.*|CLIENT_.*|PROXY_.*|ACCOUNT.*|ORGANIZATION.*)|GOOGLE_(?:CLOUD|GENAI)_.*|OPENAI_(?:ORG.*|PROJECT.*)|AWS_BEARER_TOKEN_BEDROCK|AGY_(?:ADC_AUTH|ACP_.*)|CLOUD_CODE_.*|GROK_AUTH_.*)$/u],
];
/** And, of the tools' own and their companies' (TOOL_VARS), by what the name says it is: a key, a sign-in or an address;
 * what a conversation is kept as; a program it runs, or a check it loosens. */
const TOOL_RULES: readonly (readonly [Why, RegExp])[] = [
  ["account", /(?:_|^)(?:KEY|KEYS|TOKEN|SECRET|CREDENTIALS?|AUTH|PASSWORD|URL|URI|ENDPOINT|HOST|HEADERS?|BASE|ORIGIN|SOCKET)(?:_FILE|_PATH|_DESCRIPTOR|_COMMAND|_OVERRIDE)?$/u],
  ["account", /^(?:ANTHROPIC_(?!(?:BETAS|LOG)$).*|(?:GOOGLE_)?VERTEX_.*|GOOGLE_EXTERNAL_ACCOUNT_.*|OPENAI_IDENTITY_.*|CLAUDE_GATEWAY_.*)$|_(?:PROFILE|ISSUER|ADDRESS|ACCOUNT|EMAIL|TENANT)(?:_|$)/u],
  ["model", /^CLAUDE_CODE_(?:EXTRA_BODY|.*ADVISOR.*)$/u],
  ["work", /_(?:SWARM|CHROME)(?:_|$)/u],
  ["home", /_(?:HISTORY|SESSION|CONVERSATION|MEMORY|PLUGINS?|SAFE_MODE|RESTRICTED|ARGS)(?:_|$)|_DIR_NAME$/u],
  ["allowed", /^OPENCODE_(?:AUTO_SHARE|EXPERIMENTAL)$/u],
  ["code", /_(?:PATH|BIN|BINARY|EXE|EXECUTABLES?|PYTHON|WRAPPER|HELPER|FLAGS?)$|_(?:SSL|TLS|INSECURE|SAFETY|SANDBOX|DANGEROUSLY|TRUST|PERM|PERMISSIONS?|ALLOW)(?:_|$)/u],
];

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** Why `name` can't be a variable of a coding tool's; undefined when it can. The same for each: what one tool's key or
 * switch is never helps another. */
export function variableProblem(name: string): ToolOptionProblem | undefined {
  if (!NAME.test(name)) return { what: name.slice(0, 60), text: "A name has letters, digits and _, and doesn't start with a digit." };
  const upper = name.toUpperCase();
  const why = [...VARIABLES, ...(TOOL_VARS.test(upper) ? TOOL_RULES : [])].find(([, rule]) => rule.test(upper))?.[0];
  return why === undefined ? undefined : { what: name, text: `${name} can't be set here. ${WHY[why]}` };
}

/** What is wrong with a set of names: one refused, one twice, too many. */
export function variablesProblem(names: readonly string[]): ToolOptionProblem | undefined {
  if (names.length > VARIABLES_MAX) return { what: "", text: `A tool takes at most ${VARIABLES_MAX} variables.` };
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  return names.map(variableProblem).find((p) => p !== undefined) ?? (twice === undefined ? undefined : { what: twice, text: `${twice} is there twice.` });
}

/** `args`, which fleetd starts the tool with, and a person's flags where that tool takes them: before fleetd's own for
 * Claude Code, whose flags take every word up to the next one, and before Grok Build's command; after the command of
 * the others. */
export function withFlags(tool: CodingToolId, args: readonly string[], flags: readonly ToolFlag[]): string[] {
  const given = flags.flat();
  if (tool === "claude") return [...given, ...args];
  if (tool !== "grok") return [...args, ...given];
  const at = args.lastIndexOf("agent");
  return at < 0 ? [...given, ...args] : [...args.slice(0, at), ...given, ...args.slice(at)];
}

const LOOPBACK = ["127.0.0.1", "localhost", "::1"];

/** `env` with a person's variables under fleetd's own: one already there stays. With a proxy among them, this machine's
 * own addresses are always left out of it, so the tool still reaches what fleetd runs beside it. */
export function withVariables(env: Record<string, string>, variables: readonly (readonly [string, string])[]): Record<string, string> {
  const given = variables.filter(([name]) => !Object.hasOwn(env, name) && variableProblem(name) === undefined);
  const out = { ...env, ...Object.fromEntries(given) };
  if (!variables.some(([name]) => /_PROXY$/iu.test(name))) return out;
  const except = [...new Set([out["NO_PROXY"], out["no_proxy"]].flatMap((v) => (v ?? "").split(",")).map((v) => v.trim()).filter(Boolean).concat(LOOPBACK))].join(",");
  return { ...out, NO_PROXY: except, no_proxy: except };
}

/** Values too ordinary to hide even in an error. */
const PLAIN = new Set("true false yes no on off none null auto always never default enabled disabled debug info warn warning error trace verbose silent quiet localhost".split(" "));
export const plainValue = (value: string): boolean => PLAIN.has(value.trim().toLowerCase()) || /^\d{1,9}(?:\.\d{1,4})?$/u.test(value.trim());

/** The words that say secret also end a part of a name (`PGPASSWORD`, `SSHPASS`, `ACCESSKEY2`); the short ones are a part. */
const SECRET_NAME = /(?:KEYS?|TOKENS?|SECRETS?|PASS|PASSWD|PASSWORDS?|PASSPHRASE|PWD|CREDENTIALS?|(?:_|^)(?:CREDS?|AUTH|COOKIE|HEADERS?|DSN|PAT|JWT))\d*(?:_|$)/u;
/** What only points at a secret, or says how one is used: `ACME_TOKEN_FILE`, `AUTH_MODE`. */
const ABOUT_ONE = /_(?:FILE|PATH|DIR|NAME|ID|MODE|TYPE|METHOD|URL|HOST|REGION|TTL|TIMEOUT|LIMIT)$/u;
/** An address with a password or a key in it, an id nobody could guess, letters and digits run together. */
const SECRET_VALUE = /:\/\/[^/\s@]+@|[?&][^=&\s]*(?:key|token|secret|sig|pass)[^=&\s]*=|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{20}|(?=[a-z\d]{12})(?:\d*[a-z]+\d+){3}/iu;
const LONG_MIXED = /[\w+-]{32,}/gu;

/** Whether a variable's value is taken out of all a session reads and says: one that is a secret by its name or its look.
 * An ordinary one (`us-east-1`, `grpc`) stays, as hiding it would change the code the agent works on. */
export function secretValue(name: string, value: string): boolean {
  if (plainValue(value)) return false;
  const upper = name.toUpperCase();
  if (SECRET_NAME.test(upper) && !ABOUT_ONE.test(upper)) return true;
  return SECRET_VALUE.test(value) || (value.match(LONG_MIXED) ?? []).some((run) => /[a-z]/u.test(run) && /[A-Z]/u.test(run) && /\d/u.test(run));
}

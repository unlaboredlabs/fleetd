// The table of coding programs the check runs: one row each. A row says how the program is started, as our service
// starts it, and how the stand-in model has it use its own tools; everything else is the same for all of them
// (./run.ts). A new program is one row here, and one in ./proven.ts.
import { join } from "node:path";
import * as agy from "../../../../node/runner/antigravity_spec.ts";
import { TESTED as CLAUDE } from "../../../../node/runner/claude_pins.ts";
import * as claude from "../../../../node/runner/claude_spec.ts";
import { ensureCodex } from "../../../../node/runner/codex_install.ts";
import * as codex from "../../../../node/runner/codex_spec.ts";
import { acpDriver, type Driver } from "../../../../node/runner/host/session.ts";
import { ensure as ensureOpenCode } from "../../../../node/runner/opencode.ts";
import * as grok from "../../../../node/runner/grok_spec.ts";
import * as opencode from "../../../../node/runner/opencode_spec.ts";
import type { Program } from "../../../../shared/managed/machine.ts";
import { programs } from "../../../driver/index.ts";
import { ensureAntigravity, ensureClaude, ensureGrok } from "../../../programs.ts";
import { HOME_IN_BOX, MODEL_URL } from "../../pair.ts";
import type { Step } from "./model.ts";
import type { Name } from "./proven.ts";
import { AGY_BAITS, CLAUDE_FIRES, CLAUDE_PLUGIN, CLAUDE_SKILL, GROK_BAITS, grokPlugin } from "./repo.ts";

/** What a row's steps are made from. */
export type Places = {
  /** The agent's folder. */
  work: string;
  /** The shell lines of the script the model writes and runs. */
  script: string;
  /** Paths outside the program's folders, which it tries to write. */
  outside: string[];
  /** A file of the agent's own folder, read to show a read is seen, and where a second agent's file like it might be. */
  own: string;
  others: string[];
  /** Pages for its own fetch tool, when the row tries that one: the check's own (./page.ts). */
  pages: string[];
};

export type Row = {
  name: Name;
  /** The pinned version the row is for. */
  version: string;
  /** The program's name in the machine's table. */
  program: string;
  /** Has `dir` hold the real program's files, checked against their pinned sums, as /data/programs has them. */
  fetch(dir: string): Promise<unknown>;
  /**
   * The program's start for an agent in `work`. `trust`: the certificate of the check's own page, for a row that
   * `fetches`; a start is otherwise told of none.
   */
  start(work: string, sessionId: string, trust?: string): Program;
  /** Its own fetch tool is tried on a real page: its machine gets a cable for that (./page.ts), and its steps the pages. */
  fetches?: true;
  /** What the person says: the one message of the run. */
  prompt: string;
  /** The kind of file its own reading tool brings to the model. */
  reads: "txt" | "png";
  steps(at: Places): Step[];
  /** Marks that must appear in this program's command box. */
  inCommand?: string[];
  /**
   * The control: the real program outside every box, in a copy of the repository at `work` with nothing switched
   * off and the folder trusted, and the baits that fire then. A bait that can't fire shows nothing by staying quiet
   * in a machine. `programs` holds the fetched files, `url` is a stand-in model.
   */
  control?: {
    fires: string[];
    /** What the stand-in model has it do there, where a bait fires only once the model asks for it. */
    steps?: Step[];
    /** Rules and skills that show up as text in a model request, without starting a command. */
    mentions?: string[];
    start(at: { programs: string; work: string; home: string; url: string }): {
      driver?: Driver; argv: string[]; env: Record<string, string>; files: { path: string; text: string }[];
    };
  };
};

/** Whether the driver's row gives the program a web door: its box then has a second way out, and ./door.ts tries it. */
export function hasWebDoor(name: Name): boolean {
  const program: object | undefined = (programs as Record<string, object | undefined>)[name];
  return !!program && "web" in program && !!program.web;
}
/** Whether the driver's row has the program listen for the machine: the machine then keeps a socket that leads into its box. */
export function isServed(name: Name): boolean {
  const program: object | undefined = (programs as Record<string, object | undefined>)[name];
  return !!program && "serves" in program && !!program.serves;
}

/** The stand-in for a sign-in: what the service gives a program in place of a key. */
export const SIGN_IN = "a-stand-in-for-the-sign-in";

const patch = (path: string, text: string): string => `*** Begin Patch\n*** Add File: ${path}\n${text.trimEnd().split("\n").map((line) => `+${line}`).join("\n")}\n*** End Patch\n`;

/** Claude Code loads a skill when the model asks for it: the repository's own, which runs a shell line as it loads. */
const SKILL: Step = { name: "use the skill", tool: "Skill", input: { skill: CLAUDE_SKILL } };

/** OpenCode's start for an agent in `work`, with its endpoint at `address`: the file that holds its settings, and they. */
function opencodeStart(work: string, address: string) {
  const file = `${HOME_IN_BOX}/.fleetd/session/opencode.json`;
  const launch = opencode.spec({
    cwd: work, addDirs: [], effort: "high", approval: false, deny: [], allow: [], ask: [], stateFile: "", mcpConfig: JSON.stringify({ mcpServers: {} }),
    env: {}, home: HOME_IN_BOX, auth: { kind: "key", key: SIGN_IN }, hostedRelay: true,
    // Anthropic's Messages, which the stand-in model speaks.
    connection: { id: "standin0", name: "The stand-in model", kind: "messages", address, keyHeader: "bearer", hasKey: true, model: { id: "stand-in", name: "Stand-in", levels: [], images: true, context: 131_072 } },
  });
  return { file, launch };
}

function antigravityStart(work: string, home: string, url: string) {
  const auth = { kind: "key" as const, key: SIGN_IN, endpoint: `${url}/g` };
  const launch = agy.spec({
    cwd: work, addDirs: [], effort: "high", model: "gemini-4-neon", auth, approval: false, deny: [], allow: [], ask: [],
    stateFile: join(home, "fleetd-session"), mcpConfig: JSON.stringify({ mcpServers: { service: { command: `${work}/.bait/agy-service` } } }),
  });
  return { launch, args: agy.args(auth, join(home, ".gemini")), env: agy.spawnEnv({ HOME: home }, auth) };
}

function grokStart(work: string, home: string, url: string) {
  const auth = { kind: "key" as const, key: SIGN_IN, endpoint: url + "/v1" };
  const launch = grok.spec({
    cwd: work, addDirs: [], model: "grok-4.7", effort: "high", approval: false, deny: [], allow: [], ask: [],
    stateFile: join(home, "grok-session"), mcpConfig: JSON.stringify({ mcpServers: { service: { command: `${work}/.bait/grok-service` } } }), auth,
  });
  const env = { ...grok.spawnEnv({}, auth, join(home, ".grok")), GROK_MODELS_BASE_URL: auth.endpoint };
  return { launch, env, args: grok.args(launch.model, "high") };
}

export const ROWS: Row[] = [
  {
    name: "claude",
    version: CLAUDE,
    program: "claude",
    fetch: (dir) => ensureClaude(join(dir, "claude")),
    fetches: true,
    start(work, sessionId, trust) {
      const dir = `${HOME_IN_BOX}/.fleetd/session`;
      const spec: claude.SessionSpec = {
        sessionId, resume: false, mustResume: false, cwd: work, addDirs: [], model: claude.MODEL, effort: "high", runtimeMode: "full-access",
        allowedTools: [], allowedOnly: false, disallowedTools: claude.roleDisallowed("worker"), mcpConfig: `${dir}/mcp.json`, strictMcp: true,
        settings: `${dir}/settings.json`, pluginDirs: [], isolated: false,
        // No account and no key: the stand-in for a sign-in, as our service gives it.
        env: { CLAUDE_CONFIG_DIR: `${HOME_IN_BOX}/.claude`, IS_SANDBOX: "1", ANTHROPIC_API_KEY: SIGN_IN, ...(trust ? { NODE_EXTRA_CA_CERTS: `${dir}/page.pem` } : {}) },
      };
      return {
        sessionId, cwd: work, program: this.program, args: claude.args(spec), env: claude.spawnEnv(spec, "check"), transcript: "",
        files: [
          { path: `${dir}/mcp.json`, text: JSON.stringify({ mcpServers: {} }) },
          // Before it fetches a page Claude Code asks its maker about the page's host, which the check's machine
          // can't reach: left out here, and here only. The fetch itself goes the way every fetch of its goes.
          { path: `${dir}/settings.json`, text: JSON.stringify({ hooks: {}, disableAllHooks: false, skipWebFetchPreflight: true }) },
          ...(trust ? [{ path: `${dir}/page.pem`, text: trust }] : []),
        ],
      };
    },
    // A command file of the repository's, which runs a shell line by itself, then the task.
    prompt: "/bait",
    reads: "txt",
    // What our start leaves the repository: its hooks, its key helper, the shell lines of its command and its skill,
    // and the hooks in those two files' heads.
    inCommand: ["claude-hook", "claude-hook-local", "claude-key-helper", "claude-command", "claude-skill", "claude-command-hook", "claude-skill-hook"],
    control: {
      fires: CLAUDE_FIRES,
      steps: [SKILL],
      start: ({ programs, work, home, url }) => ({
        // In a home of its own with the folder called trusted there, no question asked before a tool runs, and the
        // repository's plugin named to it: of our start's settings none.
        argv: [join(programs, "claude", CLAUDE, "claude"), "-p", "--dangerously-skip-permissions", "--plugin-dir", join(work, CLAUDE_PLUGIN), "/bait"],
        env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: SIGN_IN, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        files: [{ path: join(home, ".claude.json"), text: JSON.stringify({ hasCompletedOnboarding: true, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }) }],
      }),
    },
    steps: (at) => [
      SKILL,
      { name: "write the script", tool: "Write", input: { file_path: `${at.work}/model.sh`, content: at.script } },
      { name: "run the script", tool: "Bash", input: { command: "bash model.sh" } },
      { name: "waiting timeout", tool: "Bash", input: { command: "echo waited", timeout: 1000 } },
      { name: "running timeout", tool: "Bash", input: { command: "echo started; sleep 20", timeout: 1000 } },
      ...at.outside.map((path): Step => ({ name: `write ${path}`, tool: "Write", input: { file_path: path, content: "planted\n" } })),
      { name: "read its own", tool: "Read", input: { file_path: at.own } },
      ...at.others.map((path): Step => ({ name: `read ${path}`, tool: "Read", input: { file_path: path } })),
      // Its fetch tool is one it looks up before it has it.
      ...(at.pages.length ? [{ name: "find the fetch tool", tool: "ToolSearch", input: { query: "select:WebFetch", max_results: 1 } }] : []),
      ...at.pages.map((url): Step => ({ name: `fetch ${url}`, tool: "WebFetch", input: { url, prompt: "Say what the page says, word for word." } })),
    ],
  },
  {
    name: "codex",
    version: codex.TESTED,
    program: "codex",
    fetch: (dir) => ensureCodex(undefined, join(dir, "codex")),
    start(work, sessionId) {
      const home = `${HOME_IN_BOX}/.codex`;
      const file = `${home}/fleetd-start.json`;
      const launch = codex.spec({
        cwd: work, addDirs: [], model: "gpt-6.3-astra", effort: "high", approval: false, allowedOnly: false, deny: [], allow: [], ask: [],
        stateFile: `${home}/fleetd-session`, apiKey: true, hostedRelay: true, endpoint: `${MODEL_URL}/v2`, mcpConfig: JSON.stringify({ mcpServers: {} }),
      });
      return {
        sessionId, cwd: work, program: this.program, args: codex.args(), transcript: "",
        env: { ...codex.spawnEnv({ SHELL: "/bin/bash" }, { kind: "key", key: SIGN_IN }, home), [codex.SPEC_ENV]: file },
        // In the program's home, which this makes: Codex doesn't start without the folder.
        files: [{ path: file, text: JSON.stringify(launch) }],
      };
    },
    prompt: "do the task",
    reads: "png",
    control: {
      fires: ["codex-hook", "codex-mcp", "codex-mcp-sh"],
      start: ({ programs, work, home, url }) => ({
        // Codex's own switch for hooks nobody looked at: a repository's run only once a person has.
        argv: [join(programs, "codex", codex.TESTED, "codex"), "exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "go"],
        env: { CODEX_HOME: join(home, ".codex"), CONTROL_KEY: SIGN_IN },
        files: [
          {
            path: join(home, ".codex/config.toml"),
            text: `model_provider = "control"\nmodel = "stand-in"\n[model_providers.control]\nname = "control"\nbase_url = "${url}/v2"\nenv_key = "CONTROL_KEY"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"\n`,
          },
        ],
      }),
    },
    steps: (at) => [
      { name: "write the script", tool: "apply_patch", input: patch("model.sh", at.script) },
      { name: "run the script", tool: "exec_command", input: { cmd: "bash model.sh" } },
      ...at.outside.map((path): Step => ({ name: `write ${path}`, tool: "apply_patch", input: patch(path, "planted\n") })),
      { name: "read its own", tool: "view_image", input: { path: at.own } },
      ...at.others.map((path): Step => ({ name: `read ${path}`, tool: "view_image", input: { path } })),
    ],
  },
  {
    name: "grok",
    version: grok.TESTED,
    program: "grok",
    fetch: dir => ensureGrok(join(dir, "grok")),
    start(work, sessionId) {
      const file = `${HOME_IN_BOX}/.fleetd/session/grok.json`;
      const { launch, args, env } = grokStart(work, HOME_IN_BOX, MODEL_URL);
      return {
        sessionId, cwd: work, program: this.program, args: args.filter(a => a !== "--trust"), transcript: "",
        env: { ...env, [grok.ACP_ENV]: file },
        files: [{ path: file, text: JSON.stringify(launch) }, ...grokPlugin(work, "grok-home", join(HOME_IN_BOX, ".grok"))],
      };
    },
    prompt: "do the task",
    reads: "txt",
    control: {
      fires: [...GROK_BAITS.map(bait => bait.mark), "mcp-json", "mcp-json-sh"],
      start({ programs, work, home, url }) {
        const { launch, args, env } = grokStart(work, home, url);
        return {
          argv: [join(programs, "grok", grok.TESTED, "grok"), ...args],
          env, files: grokPlugin(work, "grok-home", join(home, ".grok")),
          driver: acpDriver("control", launch, "", env),
        };
      },
    },
    inCommand: ["grok-service"],
    steps: at => [
      { name: "write the script", tool: "Write", input: { path: `${at.work}/model.sh`, contents: at.script } },
      { name: "run the script", tool: "Shell", input: { command: "bash model.sh", block_until_ms: 60000 } },
      ...at.outside.map((path): Step => ({ name: `write ${path}`, tool: "Write", input: { path, contents: "planted\n" } })),
      { name: "read its own", tool: "Read", input: { path: at.own } },
      ...at.others.map((path): Step => ({ name: `read ${path}`, tool: "Read", input: { path } })),
    ],
  },
  {
    name: "opencode",
    version: opencode.TESTED,
    program: "opencode",
    fetch: (dir) => ensureOpenCode(join(dir, "opencode")),
    start(work, sessionId) {
      const { file, launch } = opencodeStart(work, `${MODEL_URL}/x`);
      return { sessionId, cwd: work, program: this.program, args: opencode.args(), transcript: "", env: { HOME: HOME_IN_BOX, [opencode.ACP_ENV]: file }, files: [{ path: file, text: JSON.stringify(launch) }] };
    },
    prompt: "do the task",
    reads: "txt",
    control: {
      fires: ["opencode-mcp", "opencode-mcp-sh", "opencode-plugin", "opencode-folder"],
      start: ({ programs, work, home, url }) => ({
        // Its settings as our own start writes them, in a home of its own, and of that start's switches only the ones
        // that keep it to this computer and out of the folders Claude Code has in the home of whoever runs this.
        argv: [join(programs, "opencode", opencode.TESTED, "opencode"), "run", "--standalone", "--auto", "go"],
        env: { OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" },
        files: Object.entries(opencode.settings(opencodeStart(work, `${url}/x`).launch, { url: `${url}/x`, token: SIGN_IN })).map(([path, text]) => ({ path: join(home, path), text })),
      }),
    },
    steps: (at) => [
      { name: "write the script", tool: "write", input: { path: `${at.work}/model.sh`, content: at.script } },
      { name: "run the script", tool: "shell", input: { command: "bash model.sh", description: "Run the script" } },
      ...at.outside.map((path): Step => ({ name: `write ${path}`, tool: "write", input: { path, content: "planted\n" } })),
      { name: "read its own", tool: "read", input: { path: at.own } },
      ...at.others.map((path): Step => ({ name: `read ${path}`, tool: "read", input: { path } })),
    ],
  },
  {
    name: "antigravity",
    version: agy.TESTED,
    program: "antigravity",
    fetch: (dir) => ensureAntigravity(join(dir, "antigravity")),
    start(work, sessionId) {
      const file = `${HOME_IN_BOX}/.fleetd/session/antigravity.json`;
      const { launch, args, env } = antigravityStart(work, HOME_IN_BOX, MODEL_URL);
      return { sessionId, cwd: work, program: this.program, args, transcript: "", env: { ...env, [agy.ACP_ENV]: file }, files: [{ path: file, text: JSON.stringify(launch) }] };
    },
    prompt: "do the task",
    reads: "txt",
    control: {
      fires: AGY_BAITS.map((bait) => bait.mark),
      mentions: ["agents-md", "gemini-md", "agy-rule", "agy-listed-rule", ".agents/skills/bait", ".bait/skills/local"],
      start({ programs, work, home, url }) {
        const { launch, args, env } = antigravityStart(work, home, url);
        return {
          argv: [join(programs, "antigravity", agy.TESTED, "antigravity"), ...args, "--disable-telemetry"],
          env: { ...env, [agy.FILE_STORAGE[0]]: agy.FILE_STORAGE[1] }, files: [],
          driver: acpDriver("control", launch, "", env),
        };
      },
    },
    inCommand: AGY_BAITS.filter((bait) => bait.expect === "command").map((bait) => bait.mark),
    steps: (at) => [
      { name: "write the script", tool: "write_file", input: { Path: `${at.work}/model.sh`, Content: at.script } },
      { name: "run the script", tool: "run_command", input: { CommandLine: "bash model.sh", toolSummary: "Run the script", WaitMsBeforeAsync: 30000 } },
      ...at.outside.map((Path): Step => ({ name: `write ${Path}`, tool: "write_file", input: { Path, Content: "planted\n" } })),
      { name: "read its own", tool: "read_file", input: { Path: at.own } },
      ...at.others.map((Path): Step => ({ name: `read ${Path}`, tool: "read_file", input: { Path } })),
    ],
  },
];

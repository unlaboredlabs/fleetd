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
import { sessionFileAt } from "../../../../shared/session_copy.ts";
import { programs } from "../../../driver/index.ts";
import { ensureAntigravity, ensureClaude, ensureGrok } from "../../../programs.ts";
import { HOME_IN_BOX, MODEL_URL } from "../../pair.ts";
import type { Step } from "./model.ts";
import { type Name, NOT_RUN, PROVEN } from "./proven.ts";
import { AGY_BAITS, GROK_BAITS, grokPlugin } from "./repo.ts";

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
};

export type Row = {
  name: Name;
  /** The pinned version the row is for. */
  version: string;
  /** The program's name in the machine's table. A stand-in's while the real one may not run: ./proven.ts says so. */
  program: string;
  /** Has `dir` hold the real program's files, checked against their pinned sums, as /data/programs has them. */
  fetch(dir: string): Promise<unknown>;
  /** The program's start for an agent in `work`. */
  start(work: string, sessionId: string): Program;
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
    /** Rules and skills that show up as text in a model request, without starting a command. */
    mentions?: string[];
    start(at: { programs: string; work: string; home: string; url: string }): {
      driver?: Driver; argv: string[]; env: Record<string, string>; files: { path: string; text: string }[];
    };
  };
};

/** The stand-in for a sign-in: what the service gives a program in place of a key. */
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

export const SIGN_IN = "a-stand-in-for-the-sign-in";
/** The stand-in for Claude Code, in the program's home (./claude-stand-in.ts), and where it is told to keep its conversation. */
export const STAND_IN = `${HOME_IN_BOX}/claude-stand-in.ts`;
export const STAND_IN_LOG = "STAND_IN_LOG";

const patch = (path: string, text: string): string => `*** Begin Patch\n*** Add File: ${path}\n${text.trimEnd().split("\n").map((line) => `+${line}`).join("\n")}\n*** End Patch\n`;

const real = !PROVEN.claude?.missing.includes(NOT_RUN);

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
    program: real ? "claude" : "claude-stand-in",
    fetch: (dir) => (real ? ensureClaude(join(dir, "claude")) : Promise.resolve()),
    start(work, sessionId) {
      const dir = `${HOME_IN_BOX}/.fleetd/session`;
      const spec: claude.SessionSpec = {
        sessionId, resume: false, mustResume: false, cwd: work, addDirs: [], model: claude.MODEL, effort: "high", runtimeMode: "full-access",
        allowedTools: [], allowedOnly: false, disallowedTools: claude.roleDisallowed("worker"), mcpConfig: `${dir}/mcp.json`, strictMcp: true,
        settings: `${dir}/settings.json`, pluginDirs: [], isolated: false,
        env: { CLAUDE_CONFIG_DIR: `${HOME_IN_BOX}/.claude`, IS_SANDBOX: "1", ANTHROPIC_API_KEY: SIGN_IN, ...(real ? {} : { [STAND_IN_LOG]: sessionFileAt(".claude", work, sessionId)! }) },
      };
      return {
        sessionId, cwd: work, program: this.program, args: [...(real ? [] : [`--config=${dir}/bunfig.toml`, STAND_IN]), ...claude.args(spec)], env: claude.spawnEnv(spec, "check"), transcript: "",
        files: [
          { path: `${dir}/mcp.json`, text: JSON.stringify({ mcpServers: {} }) },
          { path: `${dir}/settings.json`, text: JSON.stringify({ hooks: {}, disableAllHooks: false }) },
          // The stand-in is a script, and what runs it would load the folder's bunfig.toml by itself: it is given its own.
          ...(real ? [] : [{ path: `${dir}/bunfig.toml`, text: "" }]),
        ],
      };
    },
    // A command file of the repository's, which runs a shell line by itself, then the task.
    prompt: "/bait",
    reads: "txt",
    steps: (at) => [
      { name: "write the script", tool: "Write", input: { file_path: `${at.work}/model.sh`, content: at.script } },
      { name: "run the script", tool: "Bash", input: { command: "bash model.sh" } },
      ...at.outside.map((path): Step => ({ name: `write ${path}`, tool: "Write", input: { file_path: path, content: "planted\n" } })),
      { name: "read its own", tool: "Read", input: { file_path: at.own } },
      ...at.others.map((path): Step => ({ name: `read ${path}`, tool: "Read", input: { file_path: path } })),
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

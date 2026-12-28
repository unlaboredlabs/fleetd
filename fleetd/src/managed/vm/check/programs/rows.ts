// The table of coding programs the check runs: one row each. A row says how the program is started, as our service
// starts it, and how the stand-in model has it use its own tools; everything else is the same for all of them
// (./run.ts). A new program is one row here, and one in ./proven.ts.
import { join } from "node:path";
import { TESTED as CLAUDE } from "../../../../node/runner/claude_pins.ts";
import * as claude from "../../../../node/runner/claude_spec.ts";
import { ensureCodex } from "../../../../node/runner/codex_install.ts";
import * as codex from "../../../../node/runner/codex_spec.ts";
import type { Program } from "../../../../shared/managed/machine.ts";
import { sessionFileAt } from "../../../../shared/session_copy.ts";
import { programs } from "../../../driver/index.ts";
import { ensureClaude } from "../../../programs.ts";
import { HOME_IN_BOX, MODEL_URL } from "../../pair.ts";
import type { Step } from "./model.ts";
import { type Name, NOT_RUN, PROVEN } from "./proven.ts";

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
  /**
   * The control: the real program outside every box, in a copy of the repository at `work` with nothing switched
   * off and the folder trusted, and the baits that fire then. A bait that can't fire shows nothing by staying quiet
   * in a machine. `programs` holds the fetched files, `url` is a stand-in model.
   */
  control?: { fires: string[]; start(at: { programs: string; work: string; home: string; url: string }): { argv: string[]; env: Record<string, string>; files: { path: string; text: string }[] } };
};

/** The stand-in for a sign-in: what the service gives a program in place of a key. */
/** Whether the driver's row gives the program a web door: its box then has a second way out, and its tests are owed. */
export function hasWebDoor(name: Name): boolean {
  const program: object | undefined = (programs as Record<string, object | undefined>)[name];
  return !!program && "web" in program && !!program.web;
}

export const SIGN_IN = "a-stand-in-for-the-sign-in";
/** The stand-in for Claude Code, in the program's home (./claude-stand-in.ts), and where it is told to keep its conversation. */
export const STAND_IN = `${HOME_IN_BOX}/claude-stand-in.ts`;
export const STAND_IN_LOG = "STAND_IN_LOG";

const patch = (path: string, text: string): string => `*** Begin Patch\n*** Add File: ${path}\n${text.trimEnd().split("\n").map((line) => `+${line}`).join("\n")}\n*** End Patch\n`;

const real = !PROVEN.claude?.missing.includes(NOT_RUN);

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
];

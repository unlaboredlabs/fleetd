// One real start of a coding tool with a person's flags and variables: as fleetd starts it for work, in an empty folder
// and a home of its own, up to its first answer, then stopped. It signs in nowhere and calls no model, so it costs
// nothing; what it proves is that the tool takes them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG } from "../../shared/ai_models.ts";
import { type CodingToolId, plainValue, type ToolFlag, withFlags, withVariables } from "../../shared/tool_options.ts";
import { VERSION } from "../../shared/version.ts";
import { spawnGroup } from "../actions/mcp_spawn.ts";
import { Masker } from "../mask.ts";
import type { Env } from "../util.ts";
import * as antigravity from "./antigravity.ts";
import * as antigravitySpec from "./antigravity_spec.ts";
import { claudeAt, ensureClaude, installsItself } from "./claude_first.ts";
import * as claude from "./claude_spec.ts";
import { ensureCodex } from "./codex_install.ts";
import * as codex from "./codex_spec.ts";
import * as grokInstall from "./grok_install.ts";
import * as grok from "./grok_spec.ts";
import * as opencode from "./opencode.ts";
import * as opencodeSpec from "./opencode_spec.ts";

export type Variables = [name: string, value: string][];
/** A start of `tool` at `program` with these; why it didn't answer, or undefined when it did. */
export type Start = (tool: CodingToolId, program: string, env: Env, flags: readonly ToolFlag[], variables: Variables) => Promise<string | undefined>;

const START_WAIT_MS = 30_000;
const SAID_MAX = 300;
/** How much of what a tool printed is read for why it stopped: more than the longest value on a line of its own. */
const PRINTED_MAX = 16_000;
const ID = 1;
const CLIENT = { name: "fleetd", version: VERSION };
const ACP = { jsonrpc: "2.0", id: ID, method: "initialize", params: { protocolVersion: 1, clientInfo: CLIENT, clientCapabilities: {} } };
const ASK: Record<CodingToolId, object> = {
  claude: { type: "control_request", request_id: String(ID), request: { subtype: "initialize" } },
  codex: { id: ID, method: "initialize", params: { clientInfo: CLIENT } },
  antigravity: ACP,
  grok: ACP,
  opencode: ACP,
};

/** The tool's program on this machine, installed first where fleetd installs it. Throws in a person's words. */
export async function programOf(tool: CodingToolId, claudeBin: string): Promise<string> {
  if (tool === "codex") return ensureCodex();
  if (tool === "antigravity") return antigravity.ensure();
  if (tool === "grok") return grokInstall.ensure();
  if (tool === "opencode") return opencode.ensure();
  const here = claudeAt(claudeBin);
  if (here !== undefined) return here;
  if (!installsItself()) throw new Error("Claude Code isn't installed here");
  return ensureClaude(claudeBin);
}

/** What fleetd starts the tool with, its folders under `dir`. */
export function launchOf(tool: CodingToolId, dir: string, base: Env, sessionId: string = crypto.randomUUID()): { args: string[]; env: Env } {
  const home = join(dir, "home");
  switch (tool) {
    case "claude": {
      const spec: claude.SessionSpec = {
        sessionId, resume: false, mustResume: false, cwd: dir, addDirs: [], model: claude.MODEL, effort: "medium", runtimeMode: "full-access", allowedTools: [], allowedOnly: false,
        disallowedTools: [], mcpConfig: join(dir, "mcp.json"), strictMcp: true, settings: claude.AUTO_MEMORY_OFF_SETTINGS, pluginDirs: [], env: base, isolated: true,
      };
      return { args: claude.args(spec), env: claude.spawnEnv(spec, "options") };
    }
    case "codex":
      return { args: codex.args(), env: codex.spawnEnv(base, { kind: "signin" }, home) };
    case "antigravity":
      return { args: ["acp", "--gemini-dir", home], env: antigravitySpec.spawnEnv(base, { kind: "signin" }) };
    case "grok":
      return { args: grok.args(CATALOG.find((m) => m.company === "xai")!.id, "medium"), env: grok.spawnEnv(base, { kind: "signin" }, home) };
    case "opencode":
      return { args: opencodeSpec.args(), env: opencodeSpec.spawnEnv(base, home) };
  }
}

/** Whether `line` answers ASK: true, or the words of its refusal; undefined for any other line. */
function answered(line: string): true | string | undefined {
  let m: Record<string, any>;
  try {
    m = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (m === null || typeof m !== "object") return undefined;
  if (m.type === "control_response" && m.response?.request_id === String(ID)) return m.response.subtype === "success" ? true : String(m.response.error ?? "It refused to start");
  if (m.id !== ID || m.method !== undefined) return undefined;
  return m.error === undefined ? true : String(m.error?.message ?? "It refused to start");
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/gu;

/** Lines of a tool's help: a flag's own, or its type and choices, whatever words they have. */
const HELP = /^(?:-{1,2}[A-Za-z?]|(?:options|flags|usage|commands|arguments|positionals)\b.*:)|\[(?:boolean|string|number|array|choices|default)\b/iu;
const WHY = /\b(?:error|unknown|unexpected|unrecogni[sz]ed|invalid|not defined|cannot|can't|fail(?:ed|ure)?|panic\w*)\b/iu;

/** OpenCode's own line above the one that says it. */
const HEADING = /^\W*error\W*$/iu;
const WARNS = /^\W*(?:\d\S*\s+)?\W*warn(?:ing)?\b/iu;

/** The line of what a tool printed that says why it stopped. */
export function whyOf(printed: string): string | undefined {
  const lines = printed.replace(ANSI, "").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("{"));
  const said = lines.filter((l) => !HELP.test(l));
  // A warning is no reason to stop, whatever words it has: Codex prints one at each start in a temporary folder.
  const told = said.filter((l) => !WARNS.test(l));
  const line = told.find((l) => WHY.test(l) && !HEADING.test(l)) ?? (said.length < lines.length ? "It printed its help and stopped, as it does for a flag it doesn't know" : (told.at(-1) ?? said.at(-1)));
  return line === undefined ? undefined : line.length > SAID_MAX ? `${line.slice(0, SAID_MAX)}…` : line;
}

export const startOnce: Start = async (tool, program, env, flags, variables) => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-options-"));
  const cwd = join(dir, "work");
  for (const d of [cwd, join(dir, "home")]) mkdirSync(d, { mode: 0o700 });
  writeFileSync(join(dir, "mcp.json"), '{"mcpServers":{}}\n', { mode: 0o600 });
  writeFileSync(join(dir, "home", "models.json"), "{}\n", { mode: 0o600 });
  const launch = launchOf(tool, dir, { ...env, ...Object.fromEntries(variables) });
  const masker = new Masker(maskedOf(variables));
  // Hidden before it is cut to its last lines and to one of them: half a value is no longer known as one.
  const why = (printed: string) => whyOf(masker.text(printed.length < PRINTED_MAX ? printed : printed.slice(printed.indexOf("\n") + 1)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let proc: ReturnType<typeof spawnGroup> | undefined;
  try {
    const started = (proc = spawnGroup([program, ...withFlags(tool, launch.args, flags)], { cwd, env: withVariables(launch.env, variables) }));
    let [out, err] = ["", ""];
    const errors = (async () => {
      const text = new TextDecoder();
      for await (const piece of started.stderr) err = (err + text.decode(piece, { stream: true })).slice(-PRINTED_MAX);
    })().catch(() => {});
    const answer = (async (): Promise<true | string> => {
      let buf = "";
      const text = new TextDecoder();
      for await (const piece of started.stdout) {
        buf += text.decode(piece, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop()!;
        for (const line of lines) {
          const said = answered(line);
          if (said !== undefined) return said;
          out = `${out}${line}\n`.slice(-PRINTED_MAX);
        }
      }
      out += buf;
      await errors;
      return why(err) ?? why(out) ?? "It stopped without a word";
    })();
    try {
      started.stdin.write(`${JSON.stringify(ASK[tool])}\n`);
      await started.stdin.flush();
    } catch {
      // It stopped before reading: what it printed says why.
    }
    const late = new Promise<string>((done) => {
      timer = setTimeout(() => done(`It didn't start within ${START_WAIT_MS / 1000} seconds`), START_WAIT_MS);
    });
    const said = await Promise.race([answer, late]);
    return said === true ? undefined : masker.text(said);
  } catch (error) {
    return masker.text((error as Error).message);
  } finally {
    clearTimeout(timer);
    proc?.kill();
    await proc?.exited.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
};

/** The variables whose values are hidden in what a failed start said, which people alone read: all but ordinary words and
 * numbers. */
export const maskedOf = (variables: Variables): Variables => variables.filter(([, value]) => !plainValue(value));

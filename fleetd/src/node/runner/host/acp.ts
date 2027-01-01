// Antigravity's `agy acp` stdio, both ways, as a pure state machine like
// ./mapper.ts: JSON-RPC lines in, RunnerEvents out, and the lines fleetd writes back. No I/O and no clock: the session
// feeds it lines and the time.
//
// The start: `initialize`, `authenticate` with the session's method, then `session/resume` of the conversation the
// session had (its id kept in the spec's state file), else `session/new`, and the profile's model and thinking level.
// Sends that come before the session is up wait for it.
//
// Run accounting, as the mapper's: every `send` opens a run, and every open run ends with exactly one RunEnded: from
// its `session/prompt` answer, or from the process exit. A plain send while a turn runs waits for it (Queued). A
// mode-`boundary` send steers it: its prompt goes at once, agy answers the running prompt (`end_turn`) and carries the
// turn on as the new one. The first run completes if it already answered, otherwise the steer supersedes it.
// A mode-`now` send cancels and supersedes the running turn.
import { isLong } from "../../../shared/model_prices.ts";
import { GROK_SETTINGS } from "../../../shared/settings_path.ts";
import { createHash } from "node:crypto";
import type { SpanStatus } from "../../../shared/contracts.ts";
import { managedFailure } from "../../../shared/sessions.ts";
import type { ItemKind, ItemStatus, PermissionDecision, RunFailure, RunUsage, SendMode, ThreadItem, ToolClass } from "../../../shared/sessions.ts";
import { headUtf16, tailUtf16 } from "../../util.ts";
import type { DecidedBy, ExitInfo, RunOutcome, RunnerEvent } from "./events.ts";
import { evidence, type FailureEvidence } from "./failure.ts";
import { systemNow, type Now } from "./mapper.ts";
import { SpanBuilder } from "./spans.ts";
import { companyOf, shortName } from "../../../shared/ai_models.ts";
import { redact } from "../../../shared/redact.ts";
import { type AcpSpec, agyModel, FLEETD, GATEWAY, gatewayCall } from "../antigravity_spec.ts";

export type { AcpSpec };

/** What one line or command produced: events, and the lines to write to the agent. */
/** `close`: the agent can take no turn any more (it refused its start), so its input closes and it exits; the next
 * message starts another. */
export type AcpOut = { events: RunnerEvent[]; replies: unknown[]; close?: true; wake?: string };
export type Classify = (e: FailureEvidence) => RunFailure | undefined;

const STDERR_TAIL = 4000;
const MESSAGE_MAX = 4000;
const OUTPUT_MAX = 16_000;
const THINKING_TITLE_MAX = 120;
const CLIENT = { name: "fleetd", title: "fleetd", version: "1" };

type Pending =
  | { what: "initialize" | "authenticate" | "resume" | "new" | "config" | "compact" }
  | { what: "prompt"; runId: string };
/** `status`: the agent's latest word on the call (`pending` while it asks, `in_progress` once it runs). */
/** `subagent`: the agent's own subagent tool (`harnessSubagent`), read off the call's first frame: later ones may not
 * name it. */
type Tool = { runId: string; title: string; startedAt: string; kind: ItemKind; toolName: string; status?: string; subagent?: boolean };
type Ask = { rpcId: string | number; allow: string; deny: string; toolName: string; summary: string };

const emptyUsage = (): RunUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
const addUsage = (a: RunUsage, b: RunUsage): RunUsage => ({
  ...a,
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
  cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
  ...(a.costUsd !== undefined || b.costUsd !== undefined ? { costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0) } : {}),
});

/** What the agents that speak ACP differ in: the name errors use, the one the agent is told (`identityText`), and where
 * fleetd's system prompt goes: its own place in a new session (agy), the first message (Grok Build has none), or the
 * settings it is started with (OpenCode, ./opencode.ts), anew at each start, so a changed one needs no message. */
const AGENTS: Record<NonNullable<AcpSpec["agent"]>, { name: string; harness: string; prompt: "session" | "message" | "settings" }> = {
  antigravity: { name: "Antigravity", harness: "Google Antigravity's agent (agy)", prompt: "session" },
  grok: { name: "Grok Build", harness: "Grok Build (grok)", prompt: "message" },
  opencode: { name: "OpenCode", harness: "OpenCode", prompt: "settings" },
};
const rec = (v: unknown): Record<string, any> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const firstLine = (s: string) => (s.split("\n")[0] ?? "").replace(/\r$/, "");

/**
 * How agy ends a turn it gave up on the model in, past its own tries (some 2.5 minutes of them): a call that got no
 * answer (a dropped or reset connection, an endpoint that didn't answer), one the endpoint kept refusing, or a model that
 * kept being busy. It says why in a chunk of its own, one line between line breaks with a warning sign
 * (`"\n⚠ There was a network issue connecting to the server, please try again.\n"`, `"\n⚠ agent executor error: … Error
 * 503, Message: …\n"`), and answers the prompt `end_turn`, as if the work were done. fleetd ends the turn Failed in those
 * words instead, classed as any failure is (a network issue `network`, a 5xx `overloaded`, a 429 a limit, a 400 a bad
 * request), so the node tries a passing one again as it does Claude's.
 */
const AGY_NOTICE = /^\n⚠\uFE0F?\s*([^\n]+)\n$/u;
/** agy 1.5's own words for it, which end a reply's last line as they are, the warning sign or not. */
const AGY_GAVE_UP = [/^there was a network issue connecting to the server, please try again\.?$/i, /^our servers are experiencing high traffic right now, please try again in a minute\.?$/i];
/** agy's own failed call (`agent executor error: … Error 503, Message: …`), a notice whatever came before it. */
const AGY_EXECUTOR = /^agent executor error:/i;
/** A notice in other words is agy's when it is the whole reply and says something failed. */
const FAILED_WORDS = /\berror\b|\bfail|try again|network|connect|unavailable|timed? ?out|server|quota|exceeded|limit|overloaded|busy|traffic/i;
/** On an account's sign-in agy words a refused call by its status instead (`"\n⚠ RESOURCE_EXHAUSTED (code 429): …\n"`). */
const AGY_REFUSED = /^\n⚠\uFE0F?\s*([A-Z_]+ \(code (\d{3})\): [^]*\S)\s*\n$/u;
const NO_CREDIT = /\b(?:credit balance is too low|out of (?:usage )?credits?|insufficient[_ ]quota|exceeded your current quota)\b/i;

/**
 * agy's words for giving up, with the HTTP status they name, when the turn's reply ends with them: its known words as
 * the reply's last line, its executor error as the reply's last chunk in a notice's shape (`last`), or, in any words
 * that say something failed, a reply that is all one such chunk. The model's own text ends the turn as it is, a
 * warning sign of its own included.
 *
 * A refusal worded by its status (AGY_REFUSED) is agy's after other text too when `own`: it came as no model step's text.
 */
export function gaveUp(reply: string, last = "", own = true): { text: string; status?: number } | undefined {
  const refused = AGY_REFUSED.exec(last);
  if (refused && own && reply.trimEnd().endsWith(last.trimEnd())) return { text: refused[1]!, status: Number(refused[2]) };
  const line = reply.trimEnd().split("\n").pop()!.trim().replace(/^\W+/u, "");
  const notice = AGY_NOTICE.exec(last)?.[1]?.trim();
  const text =
    AGY_GAVE_UP.some((r) => r.test(line))
      ? line
      : notice !== undefined && (reply.trim() === last.trim() ? FAILED_WORDS.test(notice) || NO_CREDIT.test(notice) || managedFailure(notice) : AGY_EXECUTOR.test(notice) && reply.trimEnd().endsWith(last.trimEnd()))
        ? notice
        : undefined;
  if (text === undefined) return undefined;
  const status = Number(/\bError:? (\d{3})\b/.exec(text)?.[1]);
  return { text, ...(status ? { status } : {}) };
}

/** A glob as Claude's permission rules read one: `*` is any run of characters. */
const glob = (pattern: string, text: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "s").test(text);

/** The MCP tool an agent's call runs, with its arguments. agy 1.5 names one `mcp_<server>_<tool>`, its input the
 * tool's arguments (and agy's a `toolSummary` of its own); a session's agent has fleetd's own server and fleetd's
 * gateway (../antigravity_spec.ts `mcpServers`), or the session's servers, `servers`, so the name says which. An input
 * naming `ServerName` and `ToolName` says so outright. Through the gateway,
 * `call` names the server's own tool, which is what the rules, the asks and the thread name, with that tool's own
 * arguments (`gatewayCall`): `unread` marks a gateway call that can't be unwrapped, for which the gateway runs nothing. */
function mcpTool(call: Record<string, any>, servers: string[] = []): { server: string; tool: string; args: unknown; unread?: true } | undefined {
  const input = rec(call.rawInput) ?? rec(call.args) ?? {};
  let server = str(input.ServerName);
  let tool = str(input.ToolName);
  let args: unknown = input.Arguments;
  if ((input.variant === "MCPTool" || call._meta?.["x.ai/tool"]?.name === "use_tool") && typeof input.tool_name === "string" && input.tool_name.includes("__")) {
    const split = input.tool_name.indexOf("__");
    server = input.tool_name.slice(0, split);
    tool = input.tool_name.slice(split + 2);
    args = input.tool_input;
  }
  if (!server || !tool) {
    const name = str(call.name) ?? "";
    const own = [FLEETD, GATEWAY, ...servers].sort((a, b) => b.length - a.length).find((s) => name.startsWith(`mcp_${s}_`));
    if (!own) return undefined;
    const { toolSummary: _, ...rest } = input;
    [server, tool, args] = [own, name.slice(own.length + 5), rest];
  }
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {}
  }
  if (server === GATEWAY && tool === "call") return gatewayCall(args) ?? { server, tool, args: args ?? input, unread: true };
  return { server, tool, args: args ?? input };
}

/** The tool's name in Claude's rule words, and what a `Name(pattern)` rule matches. */
export function ruleName(call: Record<string, any>, servers: string[] = []): [string, string | undefined] {
  const input = rec(call.rawInput) ?? {};
  const mcp = mcpTool(call, servers);
  if (mcp) return [`mcp__${mcp.server}__${mcp.tool}`, undefined];
  const name = str(call.name) ?? "";
  if (call.kind === "execute" || name === "run_command" || name === "shell") return ["Bash", str(input.CommandLine) ?? str(input.command) ?? ""];
  if (name === "write_file") return ["Write", str(input.Path) ?? str(input.path)];
  // view_file, list_dir, read_file and the rest of agy's reads: Claude's Read, which a lead's allowed rules name.
  if (call.kind === "read") return ["Read", str(input.Path) ?? str(input.path) ?? str(input.AbsolutePath) ?? str(input.DirectoryPath) ?? str(rec(call.locations?.[0])?.path)];
  if (call.kind === "edit") return ["Edit", str(input.Path) ?? str(input.path) ?? str(input.TargetFile)];
  if (call.kind === "fetch") return ["WebFetch", str(input.Url) ?? str(input.url)];
  if (name.includes("search_web") || name === "web_search") return ["WebSearch", str(input.query) ?? str(input.Query)];
  return [name, undefined];
}

/** The agent's own subagent tool: agy's invoke_subagent, manage_subagents, define_subagent, browser_subagent and the
 * like, its swarm (parallel worker conversations) and run_workflow (agents in a pipeline). Antigravity
 * cannot switch these off, so fleetd refuses every call to one (`#agentRequest`) and cancels the turn of one that ran
 * unasked: every helper is a fleetd agent, started with fleetd's own tools. */
export function harnessSubagent(call: Record<string, any>, servers: string[] = []): boolean {
  if (mcpTool(call, servers)) return false;
  const name = str(call.name) ?? "";
  return /subagent/i.test(name) || name === "swarm" || name === "run_workflow";
}

/** agy's tools it announces in progress before it asks for them (then pending, then its permission request): only a
 * later frame says one runs. */
const ASKED_AFTER_START = new Set(["run_workflow"]);

/** Why a turn whose agent ran its own subagent anyway ends failed. */
export const SUBAGENT_TEXT =
  "The agent started a subagent of its own, which fleetd doesn't allow: fleetd ended the turn. Agents start helpers only with fleetd's own tools.";

/** Why a send still waiting when the agent's process ended for its subagent fails: the node keeps it for the next. */
export const CLOSED_TEXT = "fleetd ended the agent's process to stop the subagent it ran; the next message starts it again.";

/** True when one of `rules` names the call, as Claude reads them: `Edit`, `Bash(git *)`, and `mcp__fleetd` for every
 * tool of the server. */
export function fenced(rules: string[], call: Record<string, any>, servers: string[] = []): boolean {
  return matchesRule(rules, ...ruleName(call, servers));
}

/** Both app-server and ACP use the same permission rules. */
export function matchesRule(rules: string[], name: string, target?: string): boolean {
  return rules.some((rule) => {
    const open = rule.indexOf("(");
    if (open < 0) return rule === name || (rule.startsWith("mcp__") && !rule.slice(5).includes("__") && name.startsWith(`${rule}__`));
    return rule.slice(0, open) === name && target !== undefined && rule.endsWith(")") && glob(rule.slice(open + 1, -1), target);
  });
}

function toolKind(call: Record<string, any>, servers: string[]): [ItemKind, string] {
  const input = rec(call.rawInput) ?? rec(call.args) ?? {};
  const name = str(call.name) ?? str(call.kind) ?? "tool";
  const title = str(call.title) ?? name;
  const path = str(rec(call.locations?.[0])?.path) ?? str(input.Path) ?? str(input.path);
  const mcp = mcpTool(call, servers);
  if (mcp) {
    const { server, tool } = mcp;
    return [{ type: "tool", toolName: `mcp__${server}__${tool}`, input: mcp.args, outputOmitted: false, class: { type: "mcp", server, tool } }, `${server} ${tool}`];
  }
  switch (call.kind) {
    case "execute":
      return [{ type: "command", command: str(input.CommandLine) ?? str(input.command) ?? title, outputOmitted: false }, str(input.toolSummary) ?? str(input.command) ?? title];
    case "edit":
    case "delete":
    case "move":
      return path ? [{ type: "file_change", toolName: name, path }, title] : [{ type: "tool", toolName: name, input, outputOmitted: false }, title];
  }
  // What a search looked for (fx's `pattern`, agy's `Query` and `Pattern`) and the page a fetch read (agy's `Url`, fx's `url`),
  // shown in the activity and kept in history: a credential in either shows as [secret].
  const shown = (v: string | undefined) => (v === undefined ? undefined : redact(v));
  const pattern = shown(str(input.pattern) ?? str(input.Pattern) ?? str(input.Query) ?? str(input.query));
  const url = shown(pageOnly(str(input.Url) ?? str(input.url)));
  const cls: ToolClass | undefined =
    call.kind === "read" && !path && pattern
      ? { type: "search", pattern }
      : call.kind === "read"
        ? { type: "read", ...(path ? { path } : {}) }
        : call.kind === "search"
          ? { type: "search", ...(pattern ? { pattern } : {}) }
          : call.kind === "fetch"
            ? { type: "web", ...(url ? { url } : {}) }
            : undefined;
  return [{ type: "tool", toolName: name, input, outputOmitted: false, ...(cls ? { class: cls } : {}) }, title];
}

/** A URL as the activity shows it: the page, without its query, fragment or sign-in, where a token may ride in any shape. */
function pageOnly(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return raw.split(/[?#]/u)[0];
  }
}

/** A tool call's name and input shaped for SpanBuilder's toolKind/toolLabel. */
function spanTool(call: Record<string, any>, servers: string[], title: string): [string, unknown] {
  const mcp = mcpTool(call, servers);
  if (mcp) return [`mcp__${mcp.server}__${mcp.tool}`, mcp.args];
  const [name, target] = ruleName(call, servers);
  switch (name) {
    case "Bash":
      return ["Bash", { command: target || title }];
    case "Read":
    case "Edit":
    case "Write":
      return [name, { file_path: target || title }];
    case "WebFetch":
      return ["WebFetch", { url: target || title }];
    case "WebSearch":
      return ["WebSearch", { query: target || title }];
    default:
      return [name || str(call.name) || "tool", call.rawInput ?? call.args];
  }
}

/** Reads a USD amount from an ACP `cost` object (`{ amount, currency }`); ignores non-USD currencies. */
function usdAmount(cost: unknown): number | undefined {
  const c = rec(cost);
  if (!c) return undefined;
  const amount = c.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return undefined;
  const currency = str(c.currency);
  if (currency !== undefined && currency.toUpperCase() !== "USD") return undefined;
  return amount;
}

/** A tool call's output as text: its `rawOutput.output`, else its text content. */
function outputOf(update: Record<string, any>): string | undefined {
  const raw = rec(update.rawOutput);
  if (typeof raw?.output === "string") return raw.output;
  const parts: string[] = [];
  for (const c of Array.isArray(update.content) ? update.content : []) {
    const text = str(rec(rec(c)?.content)?.text);
    if (text) parts.push(text);
  }
  return parts.length ? parts.join("\n") : undefined;
}

/** What a command agy runs on in the background shows as its output until it exits. */
export const BACKGROUND_OUTPUT = "Running in the background: the agent is woken when it exits.";
/** How long agy stays quiet once the last step of a turn it woke into by itself told its usage, before that turn ends:
 * its words come within moments of that usage, before or after it, all at once or streamed. */
export const WOKE_QUIET_MS = 5_000;
export const NATIVE_WAKE_GRACE_MS = 60_000;

export function commandExit(title: string, exit: number | undefined, status: string, output?: string): string {
  const reason = exit === undefined ? status : `exited (code ${exit})`;
  return `Background command "${headUtf16(title, 200)}" ${reason}.${output ? `\n${tailUtf16(output, MESSAGE_MAX)}` : ""}`;
}

/** agy compacts its context by itself and says nothing of it over ACP but the context its `usage_update` tells
 * (`used`): a fall from at least this many tokens to under half is a compaction, recorded as claude's are. */
export const COMPACTED_FROM = 50_000;

/** Built-in turn-discipline line appended to every ACP session's system prompt. */
export const ACP_TURN_PROMPT = "Do the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.";

/**
 * What the agent is told it runs on: the model this session launched with and the harness running it, as Claude Code
 * tells a claude session its own. A lead asked what model or harness it is answers from this, never from a Leads pick,
 * an instruction or a memory that says what it was meant to run on.
 */
export function identityText(spec: Pick<AcpSpec, "model" | "agent" | "opencode">, asked?: string): string {
  const own = spec.opencode?.connection.model;
  const id = own?.id ?? agyModel(spec.model) ?? spec.model;
  const { harness } = AGENTS[spec.agent ?? "antigravity"];
  const instead = asked && asked !== spec.model ? `${asked} was asked for, but this account isn't offered it. ` : "";
  const model = id ? `You are powered by the model named ${own?.name ?? shortName(id)}. The exact model ID is ${id}. ` : "";
  // agy runs Claude's models too (`antigravity/claude-opus-5-5`): the harness is never Claude Code, the model may be Claude.
  // An added endpoint's model may be anyone's, whatever its name says.
  const not = own || (id && companyOf(id) === "claude") ? "not Claude Code" : "not Claude and not Claude Code";
  return (
    `${instead}${model}You run in ${harness}: you are ${not}. Asked what model or harness you run on, say this, ` +
    "whatever a setting, a memory or an earlier instruction says you were meant to run on; only fleetd's own " +
    "updated system instructions replace it."
  );
}

/** agy's own command that compacts its conversation now: it asks the model for a continuation summary and goes on from
 * that alone. Sent while a turn runs, agy ends that turn's prompt after the step under way, then compacts. */
export const COMPACT = "/compact";
/** The prompt a turn a mid-turn compaction ended goes on with, as the same run. */
export const CARRY_ON = "fleetd compacted your conversation to save context. Carry on with the task from where you left off; if it is already done, end your turn.";
/** The first agy whose ACP server compacts at the size it is given (AGY_CLI_AUTO_COMPACT_OVERRIDE). */
const COMPACTS_ITSELF = "1.5.32";
/** How often agy may refuse a run's `/compact` (it refuses one while the turn waits on a permission's answer) before
 * that run tries no other. */
const COMPACT_REFUSALS = 3;

/** fleetd's system prompt for a session of `spec`, its last words what the session runs on: `model`, in place of the
 * one asked for. */
export function renderPrompt(spec: AcpSpec, model = spec.model): string {
  const own = `${identityText({ ...spec, model }, spec.model)}\n\n${ACP_TURN_PROMPT}`;
  return spec.systemPrompt ? `${spec.systemPrompt.trimEnd()}\n\n${own}` : own;
}

export class AcpDriver {
  #nextId = 0;
  #pending = new Map<number, Pending>();
  #sessionId: string | undefined;
  #version = "";
  /** Sends waiting for the session to come up or for the running turn to end, oldest first. */
  #waiting: { runId: string; text: string }[] = [];
  /** The run whose prompt is out. */
  #active: string | undefined;
  /** Every run sent and not yet ended. */
  #open: string[] = [];
  /** A mode-`now` send the cancelled turn ends superseded by. */
  #superseding: string | undefined;
  /** A mode-`boundary` send whose prompt went out while a turn ran: it takes the turn over once the running prompt
   * answers. */
  #steering: string | undefined;
  /** A steer a person's stop dropped: its prompt is out, and it ends withdrawn when it answers, never as a turn. */
  #dropped: string | undefined;
  #cancelled = false;
  /** The last active run ended `Interrupted` (a stop/watchdog cancel): a failed `tool_call_update` right after is the
   * cancelled command tearing down, not the agent waking into a new turn. */
  #interrupted = false;
  #stopping = false;
  #tools = new Map<string, Tool>();
  #background = new Map<string, Tool>();
  #unanswered?: { at: number; notices: string[] };
  #toolCalls = new Map<string, number>();
  /** The context the agent last told it holds (`usage_update`'s `used`), to see it compact (COMPACTED_FROM). */
  #contextUsed: number | undefined;
  #asks = new Map<string, Ask>();
  /** Session options still to set, in order: agy applies a set as it comes, so one sent before the last is answered
   * lands on the model as it was (a thinking level set before the model's switch picked another model). */
  #settings: { configId: string; value: string }[] = [];
  /** A session option's set is out and unanswered: no prompt goes out before it is. */
  #setting = false;
  #text = { id: "", text: "", n: 0 };
  #thought = "";
  #thoughts = 0;
  #reply = "";
  /** The running turn's last text chunk, as agy sent it: its give-up notice comes as one (`gaveUp`). */
  #lastChunk = "";
  /** That chunk's `messageId` (agy 1.6): agy's own notice has one to itself, a model step's chunks share theirs. */
  #lastStep: string | undefined;
  /** That chunk can be agy's own notice: it began a message, and no usage followed, as one does a model step. An agy
   * that sends neither (1.5.0) doesn't tell the two apart, and a key session's refusals are worded AGY_EXECUTOR's way. */
  #lastOwn = false;
  #woken: string | undefined;
  /** The woken turn's last model step told its usage with no call of its open: its words, before or after that usage
   * (agy sends them either way round), are all that is left of it, and the turn ends once agy goes quiet (`quiet`). */
  #wokeDone = false;
  /** When agy last said anything: the woken turn ends WOKE_QUIET_MS past it. */
  #heardMs = 0;
  #minted = 0;
  #stderrTail = "";
  #runStderr = "";
  #startError: string | undefined;
  /** The context agy last told (`usage_update`'s `used`) is past the role's size (`spec.compactAt`): fleetd
   * compacts it at the turn's next call, else before the next turn's prompt. Never for an agy that does by itself
   * (COMPACTS_ITSELF), as a `/compact` beside its own would summarize its fresh summary again. */
  #over = false;
  /** A `/compact` fleetd sent for run `runId`: `then` goes as that run's prompt once the compaction and the run's
   * prompt it ended (`running` until it answers) have both answered (`done`), so the run goes on as one. */
  #compacting: { runId: string; then: string; running: boolean; done: boolean } | undefined;
  /** The usage of run `runId`'s prompts and compactions so far, added to its last prompt's at its end. */
  #carried: { runId: string; usage: RunUsage } | undefined;
  /** How often agy refused run `runId`'s `/compact`: past COMPACT_REFUSALS it tries no other. */
  #refused: { runId: string; n: number } | undefined;
  /** The turn was cancelled because the agent ran its own subagent unasked: it ends Failed with SUBAGENT_TEXT. */
  #ranSubagent = false;
  /** The subagent calls fleetd refused: their end is the refusal, not a run. */
  readonly #refusedCalls = new Set<string>();
  /** The turn that ran a subagent ended, and the agent's input closed: the subagent lives in the agent's process,
   * so the process ends with it.
   * No prompt goes to it any more; the next message starts another, which resumes the session. */
  #closed = false;
  /** The session's MCP servers' names, which name its tools (`mcp_<server>_<tool>`). */
  readonly #servers: string[];
  readonly #spans: SpanBuilder;
  readonly #agent: (typeof AGENTS)[keyof typeof AGENTS];
  #model: string | undefined;
  /** A model change can reset the effort. Confirm the model before sending the prompt, and the effort too for assigned reviews. */
  #exactSetting?: "model" | "thought_level";
  /** Cumulative session USD cost seen on `usage_update` during the active turn. */
  #sessionCostUsd: number | undefined;
  /** Latest cumulative session USD cost already accounted for by prior turns in this ACP session. */
  #lastSessionCostUsd: number | undefined;
  /** True when `session/resume` succeeded (its first cumulative cost includes earlier turns). */
  #resumed = false;
  /** fleetd's system prompt for the model the session runs on, and its hash: a model the account isn't offered renders
   * it again for the one it runs on instead (#ready). */
  #renderedPrompt: string;
  #promptSha: string;
  /** Updated system instructions prepended to the next user turn after `session/resume` when the prompt changed or no hash was recorded. */
  #pendingSystemNote: string | undefined;
  /** The hash of the prompt a new conversation started with (`session/new`'s). */
  #sentSha: string | undefined;
  /** Runs currently carrying `#pendingSystemNote`; `.prompt-sha` is recorded only once one completes. */
  readonly #deliveringPromptRuns = new Set<string>();

  constructor(
    readonly spec: AcpSpec,
    readonly resumeId: string | undefined,
    readonly classify: Classify,
    readonly keep: (sessionId: string) => void = () => {},
    readonly warn: (message: string) => void = () => {},
    readonly sessionId = "acp",
    readonly lastPromptSha?: string,
    readonly keepPromptSha: (sha: string) => void = () => {},
  ) {
    this.#servers = spec.mcpServers.map((s) => str(rec(s)?.name)).filter((n): n is string => n !== undefined);
    this.#spans = new SpanBuilder(sessionId);
    this.#model = spec.model || undefined;
    this.#agent = AGENTS[spec.agent ?? "antigravity"];
    this.#renderedPrompt = renderPrompt(spec);
    this.#promptSha = createHash("sha256").update(this.#renderedPrompt).digest("hex");
  }

  /** The lines that start the agent: its `initialize`. */
  start(): AcpOut {
    return {
      events: [],
      replies: [this.#request("initialize", { what: "initialize" }, { protocolVersion: 1, clientInfo: CLIENT, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })],
    };
  }

  send(runId: string, text: string, mode: SendMode, now?: Now): AcpOut {
    const out: AcpOut = { events: [], replies: [] };
    this.#open.push(runId);
    this.#waiting.push({ runId, text });
    // The agent refused its start before this came: the send fails at once in its words rather than wait forever.
    if (this.#startError !== undefined) {
      this.#startFailed(this.#startError, now ?? systemNow(), out);
      return out;
    }
    if (this.#active !== undefined) {
      out.events.push({ Queued: { run_id: runId } });
      // A turn the agent woke into by itself has no prompt of fleetd's to steer: the send waits for it, as a plain one.
      if (mode === "boundary" && this.spec.agent !== "grok" && !this.#cancelled && this.#steering === undefined && this.#compacting === undefined && this.#sessionId !== undefined && this.#active !== this.#woken) {
        this.#waiting.pop();
        this.#steering = runId;
        out.replies.push(this.#prompt(runId, text));
        return out;
      }
      if (mode === "now" && !this.#cancelled) {
        this.#superseding = runId;
        this.#cancel(out, now);
        out.events.push({ SendNow: { run_id: runId, outcome: "stopped", stopped_tool: this.#runningTool() ?? null } });
      }
      return out;
    }
    this.#next(now ?? systemNow(), out);
    return out;
  }

  /** A send still waiting ends withdrawn; one whose prompt is out can't be taken back. */
  withdraw(runId: string, now?: Now): AcpOut | undefined {
    const at = this.#waiting.findIndex((w) => w.runId === runId);
    if (at < 0) return undefined;
    this.#waiting.splice(at, 1);
    const out: AcpOut = { events: [{ Withdrawn: { run_id: runId, cancelled: true, by_stop: false } }], replies: [] };
    this.#end(runId, "Interrupted", undefined, now ?? systemNow(), out);
    return out;
  }

  /** A person's stop: the running turn is cancelled, and what waited on it ends withdrawn. */
  stop(now?: Now): AcpOut {
    this.#unanswered = undefined;
    const out: AcpOut = { events: [], replies: [] };
    const at = now ?? systemNow();
    for (const w of this.#waiting.splice(0)) {
      out.events.push({ Withdrawn: { run_id: w.runId, cancelled: true, by_stop: true } });
      this.#end(w.runId, "Interrupted", undefined, at, out);
    }
    this.#superseding = undefined;
    if (this.#steering !== undefined) {
      this.#dropped = this.#steering;
      this.#steering = undefined;
    }
    if (this.#active !== undefined && !this.#cancelled) this.#cancel(out, now);
    return out;
  }

  /** The cancel a shutdown writes before it closes stdin. */
  interrupt(): unknown[] {
    const out: AcpOut = { events: [], replies: [] };
    if (this.#active !== undefined && !this.#cancelled) this.#cancel(out);
    return out.replies;
  }

  /** The answer to a permission the agent still waits for; undefined once it doesn't. */
  answer(requestId: string, decision: PermissionDecision, by?: DecidedBy, now?: Now): AcpOut | undefined {
    const ask = this.#asks.get(requestId);
    if (!ask) return undefined;
    this.#asks.delete(requestId);
    this.#spans.answered(requestId, by, (now ?? systemNow()).ms);
    return { events: [], replies: [this.#selected(ask.rpcId, decision.behavior === "allow" ? ask.allow : ask.deny)] };
  }

  hasOpenRun(): boolean {
    return this.#open.length > 0;
  }

  stopping(): void {
    this.#stopping = true;
  }

  stderr(line: string): void {
    const add = (buf: string) => {
      const next = buf ? `${buf}\n${line}` : line;
      return next.length > STDERR_TAIL * 2 ? tailUtf16(next, STDERR_TAIL) : next;
    };
    this.#stderrTail = add(this.#stderrTail);
    this.#runStderr = add(this.#runStderr);
  }

  stderrTail(): string {
    return tailUtf16(this.#stderrTail, STDERR_TAIL);
  }

  /** One stdout line; undefined when it isn't JSON-RPC (it then counts as stderr). */
  line(raw: string, now: Now): AcpOut | undefined {
    let m: Record<string, any> | undefined;
    try {
      m = rec(JSON.parse(raw));
    } catch {
      return undefined;
    }
    if (!m || m.jsonrpc !== "2.0") return undefined;
    const out: AcpOut = { events: [], replies: [] };
    this.#heardMs = now.ms;
    if (typeof m.method === "string") {
      if (m.id !== undefined) this.#agentRequest(m.id, m.method, rec(m.params) ?? {}, now, out);
      else if (m.method === "session/update") this.#update(rec(m.params?.update) ?? {}, now, out);
    } else if (typeof m.id === "number") {
      const pending = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (pending) this.#answered(pending, rec(m.result), rec(m.error), now, out);
    }
    return out;
  }

  exited(exit: ExitInfo, now: Now): RunnerEvent[] {
    const out: AcpOut = { events: [], replies: [] };
    for (const runId of [...this.#open]) {
      const outcome: RunOutcome =
        this.#stopping || this.#cancelled
          ? "Interrupted"
          : { Failed: this.#failure(evidence({ isError: true, text: this.#startError ?? (this.#closed ? CLOSED_TEXT : ""), exit, stderr: tailUtf16(this.#runStderr, STDERR_TAIL), nowMs: now.ms })) };
      this.#end(runId, outcome, undefined, now, out);
    }
    out.events.push({ Exited: exit });
    return out.events;
  }

  #request(method: string, pending: Pending, params: unknown): unknown {
    const id = ++this.#nextId;
    this.#pending.set(id, pending);
    return { jsonrpc: "2.0", id, method, params };
  }

  /** `session/cancel`, and every permission the agent still waits for answered `cancelled`, as ACP has the client do:
   * the agent may wait on them before it ends the turn. Their cards close with them. */
  #cancel(out: AcpOut, now?: Now): void {
    this.#cancelled = true;
    out.replies.push({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.#sessionId } });
    for (const [requestId, ask] of this.#asks) {
      out.replies.push({ jsonrpc: "2.0", id: ask.rpcId, result: { outcome: { outcome: "cancelled" } } });
      this.#spans.withdrawn(requestId, (now ?? systemNow()).ms);
      if (now) {
        const kind: ItemKind = { type: "permission", requestId, toolName: ask.toolName, summary: ask.summary };
        out.events.push({ Item: this.#item(requestId, "cancelled", `${ask.toolName} ${ask.summary}`, now.at, now, kind) });
      }
    }
    this.#asks.clear();
  }

  #selected(rpcId: string | number, optionId: string): unknown {
    return { jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "selected", optionId } } };
  }

  #setup(): Record<string, unknown> {
    return {
      cwd: this.spec.cwd,
      mcpServers: this.spec.mcpServers,
      ...(this.spec.addDirs.length ? { additionalDirectories: this.spec.addDirs } : {}),
    };
  }

  #answered(p: Pending, result: Record<string, any> | undefined, error: Record<string, any> | undefined, now: Now, out: AcpOut): void {
    const failed = error ? `${str(error.message) ?? "error"}${error.data ? `: ${typeof error.data === "string" ? error.data : JSON.stringify(error.data)}` : ""}` : undefined;
    switch (p.what) {
      case "initialize":
        this.#version = str(result?.agentInfo?.version) ?? str(result?._meta?.agentVersion) ?? "";
        if (failed) return this.#startFailed(`the agent refused fleetd's initialize: ${failed}`, now, out);
        if (this.spec.authMethod) out.replies.push(this.#request("authenticate", { what: "authenticate" }, { methodId: this.spec.authMethod, ...(this.spec.agent === "grok" ? { _meta: { headless: true } } : {}) }));
        else this.#openSession(out);
        return;
      case "authenticate":
        if (failed && this.spec.authMethod === "cached_token") return this.#startFailed(`Grok Build couldn't use your subscription: ${failed}`, now, out);
        if (failed && this.spec.agent === "grok") return this.#startFailed(`Grok Build refused the workspace's xAI key: ${failed}`, now, out);
        if (failed) return this.#startFailed(`Antigravity refused the project's Gemini API key: ${failed}`, now, out);
        this.#openSession(out);
        return;
      case "resume":
        // A conversation the agent no longer has starts anew.
        if (failed) {
          this.warn(`session/resume refused, starting a new conversation: ${failed}`);
          this.#pendingSystemNote = undefined;
          out.replies.push(this.#newSession());
          return;
        }
        this.#sessionId = this.resumeId;
        this.#resumed = true;
        // agy persists `session/new`'s system prompt across fresh processes but doesn't replace it on
        // `session/resume` (agy's `session/resume` `_meta` append is ephemeral
        // per process). When the rendered prompt changed — or no hash exists yet for a pre-existing session — prepend
        // one superseding block to the next user turn so it lives in conversation history, and record `.prompt-sha`
        // only once that turn completes (#ready, once it knows the model the session runs on).
        return this.#ready(result, now, out);
      case "new":
        if (failed && this.spec.agent === "antigravity" && error?.code === -32000) return this.#startFailed(`Antigravity is not signed in on this machine (${failed}). Sign in with: agy acp --login`, now, out);
        if (failed) return this.#startFailed(`${this.#agent.name} didn't start a session: ${failed}`, now, out);
        this.#sessionId = str(result?.sessionId);
        if (!this.#sessionId) return this.#startFailed(`${this.#agent.name} started a session with no id`, now, out);
        this.keep(this.#sessionId);
        if (this.#agent.prompt === "session") {
          this.#sentSha = this.#promptSha;
          this.keepPromptSha(this.#promptSha);
        }
        return this.#ready(result, now, out);
      case "config":
        if (this.spec.exactReview || this.spec.exactModel) {
          if (failed) return this.#startFailed(`${this.spec.exactReview ? "Review" : "Lead"} setting refused: ${failed}`, now, out);
          return this.#ready(result, now, out);
        }
        if (failed) this.warn(`${this.#agent.name} refused a session option: ${failed}`);
        this.#nextSetting(out);
        return this.#next(now, out);
      case "prompt":
        return this.#promptEnded(p.runId, result, failed, now, out);
      case "compact":
        return this.#compacted(result, failed, now, out);
    }
  }

  /** The conversation the session had, else a new one. */
  #openSession(out: AcpOut): void {
    out.replies.push(
      this.resumeId
        ? this.#request("session/resume", { what: "resume" }, { sessionId: this.resumeId, ...this.#setup() })
        : this.#newSession(),
    );
  }

  #newSession(): unknown {
    if (this.#agent.prompt !== "session") return this.#request("session/new", { what: "new" }, this.#setup());
    return this.#request("session/new", { what: "new" }, { ...this.#setup(), _meta: { antigravity: { systemPrompt: { append: this.#renderedPrompt } } } });
  }

  /** The session is up: its model and thinking level, then the first waiting send. */
  #ready(result: Record<string, any> | undefined, now: Now, out: AcpOut): void {
    const options: Record<string, any>[] = Array.isArray(result?.configOptions) ? result!.configOptions : [];
    const option = (id: string) => options.find((o) => o?.id === id) ?? options.find((o) => o?.category === id);
    const values = (o: Record<string, any> | undefined) => (Array.isArray(o?.options) ? o!.options.flatMap((v: any) => (Array.isArray(v?.options) ? v.options : [v])).map((v: any) => v?.value) : []);
    const set = (o: Record<string, any>, value: string) => this.#settings.push({ configId: (str(o.id) ?? str(o.category))!, value });
    const model = option("model");
    if (this.spec.exactReview || this.spec.exactModel) {
      for (const [id, wanted] of [["model", this.spec.model], ["thought_level", this.spec.effort]] as const) {
        if (this.#agent.prompt !== "session" && id === "thought_level" && !wanted) continue;
        const field = option(id);
        if (field && wanted && field.currentValue === wanted) continue;
        // Unlike a review, a lead may run at the nearest supported reasoning level. A model change can alter that list.
        if (!this.spec.exactReview && id === "thought_level" && !values(field).includes(wanted)) continue;
        if (!field || !wanted || !values(field).includes(wanted) || this.#exactSetting === id || this.#exactSetting === "thought_level") {
          if (!this.spec.exactReview) return this.#startFailed(`${this.#agent.name} cannot confirm ${this.spec.model}. Check the account or choose another model.`, now, out);
          return this.#startFailed(`The runner cannot confirm the assigned review ${id}: ${wanted}.`, now, out);
        }
        this.#exactSetting = id;
        set(field, wanted);
        return this.#nextSetting(out);
      }
    }
    if (this.spec.model && model && model.currentValue !== this.spec.model) {
      if (values(model).includes(this.spec.model)) set(model, this.spec.model);
      else {
        this.warn(`model ${this.spec.model} isn't offered to this account; it runs on ${model.currentValue}`);
        // The prompt names the model that runs, and its hash with it: a later start on the model asked for differs.
        const actual = str(model.currentValue);
        if (actual) {
          this.#renderedPrompt = renderPrompt(this.spec, actual);
          this.#promptSha = createHash("sha256").update(this.#renderedPrompt).digest("hex");
          // A new conversation, still empty, starts again with that prompt as its own system prompt, so nothing in it
          // names a model that doesn't run. A resumed one is told on its next turn (below).
          if (!this.#resumed && this.#sentSha !== this.#promptSha) {
            // No send goes to the conversation left behind: they wait for the new one.
            this.#sessionId = undefined;
            out.replies.push(this.#newSession());
            return;
          }
        }
      }
    }
    // What the agent was last told (a new conversation's own prompt, a resumed one's recorded hash) isn't this prompt:
    // the next user turn carries it.
    const told = this.#resumed ? this.lastPromptSha : this.#sentSha;
    if (told !== this.#promptSha && this.#agent.prompt !== "settings") this.#queueSystemNote();
    const thought = option("thought_level");
    if (this.spec.effort && thought && thought.currentValue !== this.spec.effort && values(thought).includes(this.spec.effort)) set(thought, this.spec.effort);
    const resolvedModel = this.spec.model || str(model?.currentValue) || "";
    if (resolvedModel) this.#model = resolvedModel;
    out.events.push({ Init: { version: this.#version, model: resolvedModel, cwd: this.spec.cwd, agent_tools: null } });
    this.#nextSetting(out);
    this.#next(now, out);
  }

  /** The next session option's set, once the one before it is answered. */
  #nextSetting(out: AcpOut): void {
    const next = this.#settings.shift();
    this.#setting = next !== undefined;
    if (next) out.replies.push(this.#request("session/set_config_option", { what: "config" }, { sessionId: this.#sessionId, ...next }));
  }

  /** The agent refused its start: each waiting send fails in its words, then its input closes so the next message
   * starts it afresh. With none waiting yet it stays until one comes, which then fails the same: if it were
   * gone before the node's first send reached it, that send would only read "the agent exited". */
  #startFailed(message: string, now: Now, out: AcpOut): void {
    this.#startError = message;
    if (this.#waiting.length > 0) out.close = true;
    for (const w of this.#waiting.splice(0)) {
      this.#end(w.runId, { Failed: this.#failure(evidence({ isError: true, text: message, stderr: tailUtf16(this.#runStderr, STDERR_TAIL), nowMs: now.ms })) }, undefined, now, out);
    }
  }

  /** Sends the oldest waiting send's prompt, when the session is up and no turn runs. */
  #next(now: Now, out: AcpOut): void {
    if (this.#sessionId === undefined || this.#setting || this.#active !== undefined || this.#compacting !== undefined || this.#startError !== undefined || this.#closed) return;
    const w = this.#waiting.shift();
    if (!w) return;
    this.#begin(w.runId, now, out);
    // The context grew past the role's size in the turn before: it compacts first, and this prompt goes once it has.
    if (this.#over && !w.text.trimStart().startsWith("/")) this.#compact(w.runId, w.text, false, out);
    else out.replies.push(this.#prompt(w.runId, w.text));
  }

  /** A call of the running turn ended with its context past the role's size, and none other is open (one may wait on
   * a permission's answer, when agy takes no prompt): agy compacts once the step it takes next is done, and the turn
   * goes on from its summary (CARRY_ON). Never a turn agy woke into by itself, which no prompt of fleetd's ends, nor
   * one being cancelled or steered. */
  #compactMidTurn(runId: string, out: AcpOut): void {
    if (!this.#over || this.#compacting !== undefined || runId !== this.#active || runId === this.#woken) return;
    if (this.#cancelled || this.#steering !== undefined || this.#superseding !== undefined || this.#asks.size > 0) return;
    if ([...this.#tools.values()].some((t) => t.runId === runId)) return;
    if (this.#refused?.runId === runId && this.#refused.n >= COMPACT_REFUSALS) return;
    this.#compact(runId, CARRY_ON, true, out);
  }

  #compact(runId: string, then: string, running: boolean, out: AcpOut): void {
    this.#compacting = { runId, then, running, done: false };
    out.replies.push(this.#request("session/prompt", { what: "compact" }, { sessionId: this.#sessionId, prompt: [{ type: "text", text: COMPACT }] }));
  }

  /** agy answered fleetd's `/compact`: its summary call's usage is the run's, and the run goes on once the prompt the
   * compaction ended has answered too. One agy refused ended nothing: the context is as it was, and a turn still
   * running goes on and ends by itself (a later call may try again). */
  #compacted(result: Record<string, any> | undefined, failed: string | undefined, now: Now, out: AcpOut): void {
    const c = this.#compacting;
    if (!c) return;
    c.done = true;
    this.#carry(c.runId, result);
    if (failed) {
      this.warn(`Antigravity refused to compact its conversation: ${failed}`);
      this.#refused = { runId: c.runId, n: (this.#refused?.runId === c.runId ? this.#refused.n : 0) + 1 };
      if (c.running) {
        this.#compacting = undefined;
        return this.#next(now, out);
      }
    } else if (str(result?.stopReason) !== "cancelled") this.#over = false;
    if (!c.running) this.#afterCompact(now, out);
  }

  /** The compaction and the prompt it ended have both answered: the run goes on with its prompt, or ends as a stop or
   * a `now` send cancelled it meanwhile. */
  #afterCompact(now: Now, out: AcpOut): void {
    const c = this.#compacting!;
    this.#compacting = undefined;
    if (this.#active !== c.runId) return this.#next(now, out);
    if (this.#cancelled) return this.#promptEnded(c.runId, { stopReason: "cancelled" }, undefined, now, out);
    out.replies.push(this.#prompt(c.runId, c.then));
  }

  /** A prompt's or compaction's usage, kept for run `runId`'s end. */
  #carry(runId: string, result: Record<string, any> | undefined): void {
    const usage = this.#usageOf(result);
    if (!usage) return;
    const was = this.#carried?.runId === runId ? this.#carried.usage : undefined;
    this.#carried = { runId, usage: was ? addUsage(was, usage) : usage };
  }

  /** A prompt's answer's usage: agy's token counts and this prompt's USD cost. */
  #usageOf(result: Record<string, any> | undefined): RunUsage | undefined {
    const u = rec(result?.usage) ?? rec(result?._meta?.usage);
    const reportedCost = this.#runCostUsd(u, result);
    return (
      u && {
        ...emptyUsage(),
        inputTokens: Number(u.inputTokens) || 0,
        outputTokens: Number(u.outputTokens) || 0,
        cacheReadInputTokens: Number(u.cachedReadTokens) || 0,
        cacheCreationInputTokens: Number(u.cachedWriteTokens ?? u.cacheCreationTokens) || 0,
        ...(reportedCost !== undefined ? { costUsd: reportedCost } : {}),
      }
    );
  }

  #queueSystemNote(): void {
    this.#pendingSystemNote = `## Updated system instructions (supersede earlier ones)\n${this.#renderedPrompt}`;
  }

  #prompt(runId: string, text: string): unknown {
    let body = text;
    if (!text.trimStart().startsWith("/") && this.#pendingSystemNote !== undefined) {
      body = `${this.#pendingSystemNote}\n\n${text}`;
      this.#pendingSystemNote = undefined;
      this.#deliveringPromptRuns.add(runId);
    }
    return this.#request("session/prompt", { what: "prompt", runId }, { sessionId: this.#sessionId, prompt: [{ type: "text", text: body }] });
  }

  #begin(runId: string, now: Now, out: AcpOut): void {
    this.#unanswered = undefined;
    if (!this.#open.includes(runId)) this.#open.push(runId);
    if (this.#carried?.runId !== runId) this.#carried = undefined;
    this.#active = runId;
    this.#cancelled = false;
    this.#interrupted = false;
    this.#runStderr = "";
    this.#reply = "";
    this.#lastChunk = "";
    this.#lastStep = undefined;
    this.#ranSubagent = false;
    this.#refusedCalls.clear();
    this.#sessionCostUsd = undefined;
    this.#toolCalls.set(runId, 0);
    this.#spans.runStarted(runId, now.ms);
    out.events.push({ RunStarted: { run_id: runId } });
  }

  #promptEnded(runId: string, result: Record<string, any> | undefined, failed: string | undefined, now: Now, out: AcpOut): void {
    if (runId === this.#dropped) {
      this.#dropped = undefined;
      if (this.#deliveringPromptRuns.delete(runId)) this.#queueSystemNote();
      out.events.push({ Withdrawn: { run_id: runId, cancelled: true, by_stop: true } });
      this.#end(runId, "Interrupted", undefined, now, out);
      if (this.#active === undefined) this.#next(now, out);
      return;
    }
    if (runId === this.#steering && this.#active !== undefined) {
      // A steer agy refused ends alone, and the turn it meant to steer runs on.
      if (failed) {
        this.#steering = undefined;
        if (this.#deliveringPromptRuns.delete(runId)) this.#queueSystemNote();
        this.#end(runId, { Failed: this.#failure(evidence({ isError: true, text: failed, nowMs: now.ms })) }, undefined, now, out);
        return;
      }
      // The steer answered before the turn it steered: that one ends first, and its own answer, when it comes, ends
      // nothing more.
      const steered = this.#active;
      for (const [id, p] of this.#pending) if (p.what === "prompt" && p.runId === steered) this.#pending.delete(id);
      this.#promptEnded(steered, { stopReason: "end_turn" }, undefined, now, out);
    }
    const reason = str(result?.stopReason);
    // The prompt fleetd's mid-turn `/compact` ended: the run goes on once the compaction is done (#afterCompact).
    const c = this.#compacting;
    if (c?.runId === runId && c.running && !failed && reason !== "cancelled" && !this.#cancelled) {
      c.running = false;
      this.#flush(now, out);
      this.#carry(runId, result);
      if (c.done) this.#afterCompact(now, out);
      return;
    }
    // A stop, a `now` send or a failure ended it instead: the run ends here, and the compaction, once it answers (or
    // now, if it has), only lets the next send go (#afterCompact).
    if (c?.runId === runId && c.running) {
      c.running = false;
      if (c.done) this.#compacting = undefined;
    }
    // A steer can arrive as the model finishes its answer. Only text still buffered at the end is final:
    // a tool call or thought already flushed any narration before it into #reply.
    const hasFinalText = this.#text.text.trim() !== "";
    this.#flush(now, out);
    const own = this.#usageOf(result);
    const carried = this.#carried?.runId === runId ? this.#carried.usage : undefined;
    if (carried) this.#carried = undefined;
    const usage = carried && own ? addUsage(carried, own) : (own ?? carried);
    const steer = this.#steering !== runId ? this.#steering : undefined;
    let outcome: RunOutcome;
    if (this.#ranSubagent && this.#active === runId) outcome = { Failed: this.#failure(evidence({ isError: true, text: SUBAGENT_TEXT, nowMs: now.ms })) };
    else if (reason === "cancelled" || (failed && this.#cancelled)) outcome = this.#superseding ? { Superseded: { by: this.#superseding } } : "Interrupted";
    else if (failed) outcome = { Failed: this.#failure(evidence({ isError: true, text: failed, stderr: tailUtf16(this.#runStderr, STDERR_TAIL), nowMs: now.ms })) };
    else if (reason === "refusal") outcome = { Failed: this.#failure(evidence({ isError: true, text: "The model refused the request.", nowMs: now.ms })) };
    else if (steer !== undefined && !hasFinalText) outcome = { Superseded: { by: steer } };
    else outcome = this.#replied(now, steer);
    this.#superseding = undefined;
    if (this.#deliveringPromptRuns.delete(runId)) {
      if (typeof outcome === "object" && "Completed" in outcome) {
        if (this.#pendingSystemNote === undefined) this.keepPromptSha(this.#promptSha);
      } else {
        this.#queueSystemNote();
      }
    }
    // Grok counts cached tokens in the prompt. Only a single call gives us its exact length.
    const grok = result?._meta?.usage;
    const long = this.spec.agent === "grok" && !carried && grok?.modelCalls === 1 && !grok.usageIsIncomplete &&
      usage && isLong(this.#model ?? "", usage.inputTokens, now.ms) ? usage : undefined;
    this.#end(runId, outcome, usage, now, out, long);
    if (this.#ranSubagent && this.#active === undefined) {
      this.#closed = true;
      out.close = true;
      return;
    }
    if (steer !== undefined) {
      this.#steering = undefined;
      this.#begin(steer, now, out);
    } else this.#next(now, out);
  }

  /**
   * This run's USD cost (per-run delta, never cumulative): uses an explicit per-prompt `usage.costUsd` when present,
   * else subtracts the previous cumulative USD session total (`usage.totalCostUsd`, `result.cost`, or `usage_update`).
   * On the first turn of a resumed ACP session without per-prompt `usage.costUsd`, records the baseline and omits
   * `costUsd` so prior turns are never counted again.
   */
  #runCostUsd(u: Record<string, any> | undefined, result: Record<string, any> | undefined): number | undefined {
    const total = [u?.totalCostUsd, usdAmount(result?.cost), this.#sessionCostUsd].find(
      (c): c is number => typeof c === "number" && Number.isFinite(c) && c >= 0,
    );
    if (typeof u?.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0) {
      if (total !== undefined) this.#lastSessionCostUsd = Math.max(this.#lastSessionCostUsd ?? 0, total);
      return u.costUsd;
    }
    // Grok Build's: what xAI says the prompt cost, long requests at their price, in ten-billionths of a dollar. One it
    // knows only a part of isn't it.
    const grok = rec(result?._meta?.usage);
    if (typeof grok?.costUsdTicks === "number" && grok.costUsdTicks > 0 && grok.costIsPartial !== true && grok.usageIsIncomplete !== true) return grok.costUsdTicks / 1e10;
    if (total === undefined) return undefined;
    if (this.#resumed && this.#lastSessionCostUsd === undefined) {
      this.#lastSessionCostUsd = total;
      return undefined;
    }
    const prev = this.#lastSessionCostUsd ?? 0;
    this.#lastSessionCostUsd = Math.max(prev, total);
    return Math.max(0, total - prev);
  }

  #end(runId: string, outcome: RunOutcome, usage: RunUsage | undefined, now: Now, out: AcpOut, long?: RunUsage): void {
    // A turn that ended with its reply, or that a steer took over at its end (not one fleetd cancelled).
    const completed = typeof outcome === "object" && ("Completed" in outcome || ("Superseded" in outcome && !(this.#active === runId && this.#cancelled)));
    for (const [id, tool] of [...this.#tools]) {
      if (tool.runId !== runId) continue;
      this.#tools.delete(id);
      // A command agy still runs as its turn ends normally runs on in the background (`IsDaemon`, or one past its
      // `WaitMsBeforeAsync`), and agy wakes the agent by itself when it exits; so does one a steer took the turn over
      // from. Its call ends as Claude's
      // `run_in_background` does, so the node keeps agy up for it (sessions `#watching`); any other call is cut off.
      if (completed && tool.kind.type === "command" && tool.status === "in_progress") {
        this.#background.set(id, tool);
        this.#spans.toolResult(id, "", "ok", undefined, undefined, now.ms);
        const kind: ItemKind = { ...tool.kind, output: BACKGROUND_OUTPUT, outputOmitted: false, background: true, waitForExit: true };
        out.events.push({ Item: { ...this.#item(id, "completed", tool.title, tool.startedAt, now, kind), runId } });
        continue;
      }
      out.events.push({ Item: { ...this.#item(id, "cancelled", tool.title, tool.startedAt, now, tool.kind), runId } });
    }
    if (typeof outcome === "object" && "Failed" in outcome) {
      out.events.push({ Item: { ...this.#item(`${runId}-error`, "failed", firstLine(outcome.Failed.message), now.at, now, { type: "error", failure: outcome.Failed }), runId } });
    }
    const spanStatus: SpanStatus = outcome === "Interrupted" || (typeof outcome === "object" && "Superseded" in outcome) ? "cancelled" : typeof outcome === "object" && "Completed" in outcome ? "ok" : "failed";
    const spans = this.#spans.runEnded(runId, spanStatus, [undefined, undefined], now.ms, usage, this.#model, long);
    if (spans.length) out.events.push({ Spans: spans });
    this.#open = this.#open.filter((r) => r !== runId);
    if (this.#active === runId) {
      this.#active = undefined;
      this.#cancelled = false;
      this.#interrupted = outcome === "Interrupted";
      this.#sessionCostUsd = undefined;
    }
    if (this.#woken === runId) this.#woken = undefined;
    const toolCalls = this.#toolCalls.get(runId) ?? 0;
    this.#toolCalls.delete(runId);
    out.events.push({ RunEnded: { run_id: runId, outcome, usage: usage ?? null, tool_calls: toolCalls } });
  }

  /** A turn that ended with its reply: Completed, unless agy's reply says it gave up on the model (`gaveUp`). */
  #replied(now: Now, steer?: string): RunOutcome {
    const notice = this.#agent.prompt === "session" ? gaveUp(this.#reply, this.#lastChunk, this.#lastOwn) : undefined;
    if (notice === undefined) return { Completed: { text: this.#reply } };
    // A steer's prompt asks the model again, so agy's give-up notice stays in the superseded run.
    if (steer !== undefined) return { Superseded: { by: steer } };
    const failure = this.#failure(evidence({ isError: true, text: notice.text, apiErrorStatus: notice.status, stderr: tailUtf16(this.#runStderr, STDERR_TAIL), nowMs: now.ms }));
    // A notice in words nothing classes is still agy giving up on the model: tried again, as a dropped call is.
    return { Failed: failure.class === "other" && !NO_CREDIT.test(notice.text) ? { ...failure, class: "network" } : failure };
  }

  #failure(e: FailureEvidence): RunFailure {
    const grok = this.spec.agent === "grok";
    if (grok && this.spec.authMethod === "cached_token") {
      if (/(?:\bstatus |\bHTTP |"http_status":)402\b|\b402 Payment Required\b/iu.test(e.text)) {
        return { class: "usage_limit", message: "Your Grok subscription is out of usage. Wait for the limit to reset or check your plan in Grok Build.", retries: 0 };
      }
      if (/authentication required|\b401\b|couldn't use your subscription|not authenticated/iu.test(e.text)) {
        return { class: "auth", message: `Grok Build couldn't refresh your sign-in. Sign in again in ${GROK_SETTINGS}.`, retries: 0 };
      }
    }
    const status = grok && /API error \(status (\d{3})\b/u.exec(e.text)?.[1];
    const known = this.classify({ ...e, ...(status ? { apiErrorStatus: Number(status) } : {}), runner: e.runner ?? this.#agent.name });
    return (
      known ?? {
        class: e.exit ? "process_exited" : "other",
        message: headUtf16(e.text.trim(), MESSAGE_MAX) || `${this.#agent.name} ended the run with an error`,
        retries: 0,
      }
    );
  }

  #runningTool(): string | undefined {
    for (const t of this.#tools.values()) if (t.runId === this.#active) return t.title;
    return undefined;
  }

  /** The model speaks while a command of its turn still runs: agy moved it to the background (past its
   * `WaitMsBeforeAsync`), and holds the turn open until it exits, however long that is. It shows as a command in the
   * background, which the hub's watchdog gives a background command's time (thread_view.ts `openTool`) rather than
   * taking the quiet wait for a stall. */
  #backgrounded(now: Now, out: AcpOut): void {
    for (const [id, tool] of this.#tools) {
      if (tool.runId !== this.#active || tool.status !== "in_progress" || tool.kind.type !== "command" || tool.kind.background) continue;
      tool.kind = { ...tool.kind, background: true };
      out.events.push({ Item: { ...this.#item(id, "running", tool.title, tool.startedAt, undefined, tool.kind), runId: tool.runId } });
    }
  }

  /** When the turn agy woke into by itself ends unless agy says more: WOKE_QUIET_MS after it last spoke, once its last
   * step told its usage with no call open. Undefined while it may go on: a call open, or a step not done yet. */
  quietAt(): number | undefined {
    if (this.#unanswered) return this.#unanswered.at;
    const runId = this.#woken;
    if (runId === undefined || this.#active !== runId || !this.#wokeDone) return undefined;
    if ([...this.#tools.values()].some((t) => t.runId === runId)) return undefined;
    return this.#heardMs + WOKE_QUIET_MS;
  }

  /** The turn agy woke into by itself ends, its reply whole, when it is due (`quietAt`): agy answers no prompt for it,
   * and nothing it sends marks its end, its usage coming before or after its last words. */
  quiet(now: Now): AcpOut | undefined {
    const at = this.quietAt();
    if (at === undefined || now.ms < at) return undefined;
    if (this.#unanswered) {
      const wake = this.#unanswered.notices.join("\n");
      this.#unanswered = undefined;
      return { events: [], replies: [], wake };
    }
    const out: AcpOut = { events: [], replies: [] };
    this.#endWoken(this.#woken!, now, out);
    return out;
  }

  #endWoken(runId: string, now: Now, out: AcpOut): void {
    this.#wokeDone = false;
    this.#flush(now, out);
    this.#end(runId, this.#replied(now), undefined, now, out);
    this.#next(now, out);
  }

  /** Output with no prompt open: the agent woke by itself (a background job ended). It runs as a run of its own. */
  #wake(now: Now, out: AcpOut): string {
    const runId = `woke-${now.ms}-${++this.#minted}`;
    this.#woken = runId;
    this.#wokeDone = false;
    this.#begin(runId, now, out);
    return runId;
  }

  #update(u: Record<string, any>, now: Now, out: AcpOut): void {
    if (this.spec.agent === "grok" && !u.kind && u._meta?.["x.ai/tool"]) u = { ...u, kind: u._meta["x.ai/tool"].kind, name: u._meta["x.ai/tool"].name };
    const kind = str(u.sessionUpdate);
    if (this.#active === undefined && !this.#stopping && this.#sessionId !== undefined) {
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        if (str(u.content?.text)) this.#wake(now, out);
      } else if (kind === "tool_call" && !this.#background.has(u.toolCallId)) {
        this.#wake(now, out);
      } else if (kind === "usage_update" && this.#unanswered) {
        this.#wake(now, out);
      }
    }
    const runId = this.#active;
    switch (kind) {
      case "agent_message_chunk": {
        const text = str(u.content?.text);
        if (!text || runId === undefined) return;
        this.#backgrounded(now, out);
        this.#flushThought(now, out);
        if (!this.#text.id) this.#text = { id: `${runId}:m${++this.#text.n}`, text: "", n: this.#text.n };
        this.#text.text += text;
        this.#lastChunk = text;
        const step = str(u.messageId);
        this.#lastOwn = this.spec.authMethod !== "gemini-api-key" && (step === undefined ? this.#contextUsed !== undefined : step !== this.#lastStep);
        this.#lastStep = step;
        out.events.push({ Delta: { message_id: this.#text.id, append: text } });
        return;
      }
      case "agent_thought_chunk": {
        const text = str(u.content?.text);
        if (!text) return;
        this.#backgrounded(now, out);
        this.#flushText(out);
        this.#thought += text;
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = str(u.toolCallId);
        if (!id) return;
        const ended = this.#background.get(id);
        if (runId === undefined && !ended) return;
        if (runId !== undefined) this.#flush(now, out);
        const status = str(u.status);
        let tool = this.#tools.get(id) ?? ended;
        if (!tool) {
          if (runId === undefined) return;
          // The woken turn's model step goes on with a call: its words are yet to come.
          this.#wokeDone = false;
          const [k, title] = toolKind(u, this.#servers);
          tool = { runId, title, startedAt: now.at, kind: k, toolName: str(u.name) ?? "tool", ...(harnessSubagent(u, this.#servers) ? { subagent: true } : {}) };
          this.#tools.set(id, tool);
          this.#toolCalls.set(runId, (this.#toolCalls.get(runId) ?? 0) + 1);
          const [spanName, spanIn] = spanTool(u, this.#servers, title);
          this.#spans.toolUse(id, spanName, spanIn, now.ms);
          if (status !== "completed" && status !== "failed") out.events.push({ Item: { ...this.#item(id, "running", tool.title, now.at, undefined, tool.kind), runId } });
        }
        if (status) tool.status = status;
        // agy's run_workflow starts in_progress and asks after: its first frame isn't a run.
        const runs = status === "in_progress" || status === "completed";
        const said = kind === "tool_call_update" || !ASKED_AFTER_START.has(tool.toolName);
        if (runs && said && tool.subagent === true && !this.#refusedCalls.has(id) && this.#active === runId && !this.#ranSubagent) {
          this.warn(`Antigravity ran its own subagent (${tool.toolName}) unasked: the turn is cancelled`);
          this.#ranSubagent = true;
          if (!this.#cancelled) this.#cancel(out, now);
        }
        if (status === "completed" || status === "failed") {
          this.#tools.delete(id);
          // A command in the background exited: the node stops keeping agy up for it, and its call shows how it ended.
          if (ended) {
            this.#background.delete(id);
            out.events.push({ WatchEnded: { tool_use_id: id } });
            // agy answers this exit in the turn it woke into, if one is open: that turn's last step is yet to come.
            this.#wokeDone = false;
          }
          const text = outputOf(u);
          const exit = typeof u.rawOutput?.exit_code === "number" ? u.rawOutput.exit_code : undefined;
          if (ended && runId === undefined && !this.#stopping && !this.#interrupted) {
            this.#unanswered ??= { at: now.ms + NATIVE_WAKE_GRACE_MS, notices: [] };
            this.#unanswered.notices.push(commandExit(tool.title, exit, status, text));
          }
          const itemStatus: ItemStatus = status === "completed" ? "completed" : this.#cancelled ? "cancelled" : "failed";
          const spanStatus: SpanStatus = itemStatus === "completed" ? "ok" : itemStatus === "cancelled" ? "cancelled" : "failed";
          this.#spans.toolResult(id, text ?? "", spanStatus, exit, undefined, now.ms);
          let k = tool.kind;
          if (k.type === "command" && k.background) {
            const { background: _, ...rest } = k;
            k = rest;
          }
          const capped = text === undefined ? undefined : headUtf16(text, OUTPUT_MAX);
          if (k.type === "command") k = { ...k, ...(capped !== undefined ? { output: capped } : {}), outputOmitted: false, ...(exit !== undefined ? { exitCode: exit } : {}) };
          else if (k.type === "tool") k = { ...k, ...(capped !== undefined ? { output: capped } : {}), outputOmitted: false };
          out.events.push({ Item: { ...this.#item(id, itemStatus, tool.title, tool.startedAt, now, k), runId: tool.runId } });
          if (runId !== undefined && tool.runId === runId) this.#compactMidTurn(runId, out);
        }
        return;
      }
      case "usage_update": {
        this.#lastOwn = false;
        const amount = usdAmount(u.cost);
        if (amount !== undefined) this.#sessionCostUsd = amount;
        this.#contextTold(u.used, now, out);
        // A woken turn has no prompt whose answer ends it: a step that tells its usage with no call open is its last,
        // and it ends once agy goes quiet (`quiet`). A call that follows, as agy may send a step's usage first, undoes it.
        if (this.#woken !== undefined && this.#woken === runId && ![...this.#tools.values()].some((t) => t.runId === runId)) this.#wokeDone = true;
        if (this.spec.compactAt !== undefined && typeof u.used === "number" && !Bun.semver.satisfies(this.#version, `>=${COMPACTS_ITSELF}`)) this.#over = u.used >= this.spec.compactAt;
        return;
      }
    }
  }

  /** The context the agent holds now, from a `usage_update`: a fall to under half of a large one is the agent having
   * compacted it, kept as a compaction item (claude's `compact_boundary` makes the same) so the node counts them. */
  #contextTold(used: unknown, now: Now, out: AcpOut): void {
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return;
    const before = this.#contextUsed;
    this.#contextUsed = used;
    if (before === undefined || before < COMPACTED_FROM || used >= before / 2) return;
    const kind: ItemKind = { type: "compaction", trigger: "auto", preTokens: before, postTokens: used };
    out.events.push({ Item: this.#item(`compact-${now.ms}-${++this.#minted}`, "completed", "Compacted the context (auto)", now.at, now, kind) });
  }

  #flush(now: Now, out: AcpOut): void {
    this.#flushThought(now, out);
    this.#flushText(out);
  }

  #flushText(out: AcpOut): void {
    if (!this.#text.id) return;
    out.events.push({ AssistantText: { message_id: this.#text.id, text: this.#text.text } });
    this.#reply = this.#text.text;
    this.#text = { id: "", text: "", n: this.#text.n };
  }

  #flushThought(now: Now, out: AcpOut): void {
    const summary = this.#thought.trim();
    this.#thought = "";
    if (!summary || this.#active === undefined) return;
    const kind: ItemKind = { type: "tool", toolName: "Thinking", input: null, output: summary, outputOmitted: false };
    out.events.push({ Item: { ...this.#item(`${this.#active}:thinking:${++this.#thoughts}`, "completed", `Thinking: ${headUtf16(firstLine(summary), THINKING_TITLE_MAX)}`, now.at, now, kind), runId: this.#active } });
  }

  /** A request from the agent: a permission to answer, or one fleetd doesn't serve (it would wait forever). */
  #agentRequest(rpcId: string | number, method: string, params: Record<string, any>, now: Now, out: AcpOut): void {
    if (method !== "session/request_permission") {
      out.replies.push({ jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: `fleetd does not serve ${method}` } });
      return;
    }
    const call = rec(params.toolCall) ?? {};
    const options: Record<string, any>[] = Array.isArray(params.options) ? params.options : [];
    const pick = (kinds: string[]) => str(options.find((o) => kinds.includes(o?.kind))?.optionId);
    const allow = pick(["allow_once"]) ?? pick(["allow_always"]) ?? "allow";
    const deny = pick(["reject_once", "reject_always"]) ?? "deny";
    if (harnessSubagent(call, this.#servers)) {
      const id = str(call.toolCallId);
      if (id) this.#refusedCalls.add(id);
      out.replies.push(this.#selected(rpcId, deny));
      return;
    }
    if (fenced(this.spec.deny, call, this.#servers)) {
      out.replies.push(this.#selected(rpcId, deny));
      return;
    }
    // The call is unwrapped once, here: the rules below, the card and the approval kept for it all name the server's
    // own tool and that tool's own arguments. One that can't be unwrapped is never asked about as the gateway's own:
    // the gateway reads it the same way, runs nothing and tells the model how to call it, in the same turn (a no
    // here would end agy's turn with the model none the wiser).
    const mcp = mcpTool(call, this.#servers);
    if (mcp?.unread) {
      out.replies.push(this.#selected(rpcId, allow));
      return;
    }
    // Claude's order: deny, then ask, then allow.
    if (!fenced(this.spec.ask, call, this.#servers) && (!this.spec.approval || fenced(this.spec.allow, call, this.#servers))) {
      out.replies.push(this.#selected(rpcId, allow));
      return;
    }
    this.#flush(now, out);
    const [toolName, target] = ruleName(call, this.#servers);
    const requestId = `acp-${String(rpcId)}`;
    // What approving runs: an MCP tool's own arguments, without the gateway's wrapper or agy's `toolSummary`.
    const input = mcp ? mcp.args : call.rawInput ?? null;
    const summary = target ?? str(call.title) ?? "";
    this.#asks.set(requestId, { rpcId, allow, deny, toolName, summary });
    this.#spans.permission(requestId, str(call.toolCallId) ?? "", toolName, now.ms);
    out.events.push({ PermissionRequest: { request_id: requestId, tool_use_id: str(call.toolCallId) ?? "", tool_name: toolName, input, summary } });
  }

  #item(id: string, status: ItemStatus, title: string, startedAt: string, completed: Now | undefined, kind: ItemKind): ThreadItem {
    return {
      id,
      ...(this.#active ? { runId: this.#active } : {}),
      status,
      title,
      startedAt,
      ...(completed ? { completedAt: completed.at } : {}),
      updatedAt: completed ? completed.at : startedAt,
      kind,
    };
  }
}

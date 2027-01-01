// Pure view of one thread for thread_tail, actions_list and agent_work,
// built from the node's bounded thread snapshot (the newest window of the session) plus the live events after it.
import type { ItemStatus, PendingPermission, RunInfo, ThreadEvent, ThreadItem, ThreadMessage, ToolClass } from "../../shared/sessions.ts";
import { jsPrefix, keepTail } from "../../shared/text.ts";
import { parseMs } from "../store/time.ts";
import { failureClass, normalizeIso } from "./shell_mapper.ts";

export type ThreadView = {
  messages: Map<string, ThreadMessage>;
  items: Map<string, ThreadItem>;
  runs: Map<string, RunInfo>;
  /** False until the first snapshot arrives. */
  ready: boolean;
};

export const newView = (): ThreadView => ({ messages: new Map(), items: new Map(), runs: new Map(), ready: false });

/** The hub's ActionItem, field for field. */
export type Action = {
  at: string;
  kind: "command" | "file_change" | "tool_call" | "other";
  status: "completed" | "failed" | "running";
  summary: string;
  outputTail?: string;
  exitCode?: number;
  failed: boolean;
  /** A tool call's: what it acted on (a path, a pattern, a URL or a search's words), for the apps' plain words. */
  target?: string;
};

/** The hub's TailItem: a message or an action. */
export type TailRow = { kind: "message"; at: string; role: string; text: string } | { kind: "action"; at: string; action: Action };

/** Set while a command or tool call of the run is open. */
export type OpenTool = { statedTimeoutMs?: number; unstated: boolean };

/** Mutates `view` with one thread event. A snapshot replaces it. Deltas and usage are for app subscribers only. */
export function applyThreadEvent(view: ThreadView, event: ThreadEvent): void {
  switch (event.type) {
    case "snapshot":
      // With `since`, only what changed since the copy this view kept through a dropped link: onto it.
      if (event.since === undefined) {
        view.messages = new Map();
        view.items = new Map();
        view.runs = new Map();
      }
      for (const m of event.messages) view.messages.set(m.id, m);
      for (const i of event.items) view.items.set(i.id, i);
      for (const r of event.runs) view.runs.set(r.id, r);
      view.ready = true;
      return;
    case "message": {
      const { type: _type, ...m } = event;
      view.messages.set(m.id, m);
      return;
    }
    case "item": {
      const { type: _type, ...i } = event;
      view.items.set(i.id, i);
      return;
    }
    case "run": {
      const { type: _type, ...r } = event;
      view.runs.set(r.id, r);
      return;
    }
    default:
      return;
  }
}

export function latestAssistantText(view: ThreadView): string | undefined {
  let best: ThreadMessage | undefined;
  for (const m of view.messages.values()) {
    if (m.role !== "assistant" || m.text.trim() === "") continue;
    // Rust's `Option` order: an unparsable time is before every parsable one.
    const at = parseMs(m.createdAt) ?? Number.NEGATIVE_INFINITY;
    const bestAt = best ? (parseMs(best.createdAt) ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY;
    if (!best || at >= bestAt) best = m;
  }
  return best?.text;
}

const itemStatus = (s: ItemStatus): Action["status"] => (s === "completed" ? "completed" : s === "running" ? "running" : "failed");

/** The node's own retry of a run, as actions_list shows it (the lab asserts this text). */
export function nodeRetrySummary(attempt: number, of: number, delayMs: number, cls: string): string {
  const delay = delayMs % 1000 === 0 ? `${delayMs / 1000} s` : `${delayMs} ms`;
  return `node retry ${attempt}/${of} in ${delay}: ${cls}`;
}

/** The action an item records, or undefined for permission prompts and compactions. */
export function toAction(item: ThreadItem): Action | undefined {
  const at = normalizeIso(item.completedAt ?? item.startedAt);
  const status = itemStatus(item.status);
  const base = (kind: Action["kind"], summary: string, output: string | undefined, exitCode: number | undefined): Action => ({
    at,
    kind,
    status,
    summary: jsPrefix(summary, 200),
    ...(output !== undefined && output !== "" ? { outputTail: keepTail(output, 1024) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    failed: status === "failed" || (exitCode !== undefined && exitCode !== 0),
  });
  const title = (fallback: string) => (item.title.trim() === "" ? fallback : item.title);
  const k = item.kind;
  switch (k.type) {
    case "command":
      return base("command", k.command, k.output, k.exitCode);
    case "file_change":
      return base("file_change", k.path, undefined, undefined);
    case "tool": {
      const target = toolTarget(k.class);
      return { ...base("tool_call", toolSummary(k, title), k.output, undefined), ...(target === undefined ? {} : { target: jsPrefix(target, 200) }) };
    }
    case "api_retry": {
      const s = k.errorStatus !== undefined ? ` ${k.errorStatus}` : "";
      return base("other", `API retry ${k.attempt}/${k.maxRetries}:${s} ${k.error}`, undefined, undefined);
    }
    case "node_retry":
      return base("other", nodeRetrySummary(k.attempt, k.of, k.delayMs, failureClass(k.reason.class, k.reason.message)), undefined, undefined);
    case "error":
      return { ...base("other", `${failureClass(k.failure.class, k.failure.message)}: ${k.failure.message}`, undefined, undefined), status: "failed", failed: true };
    // Where its start is (a hosted computer starting, or a try that failed with why and when it goes again): the
    // person's agent panel shows it, not "Nothing yet" over a start that keeps failing.
    case "starting":
      return base("other", k.text, undefined, undefined);
    default:
      return undefined;
  }
}

/**
 * A tool call's summary: the tool's own name, which the apps say a step by (`mcp__fleetd__agents`, `read_file`), never
 * the agent's title for the call. Claude titles a call by its tool's name; fx and agy by their own words ("Reading",
 * "fleetd agents"), which name no tool. A thought keeps its title ("Thinking: …"), its words.
 */
function toolSummary(k: Extract<ThreadItem["kind"], { type: "tool" }>, title: (fallback: string) => string): string {
  if (k.class?.type === "mcp" && k.class.server !== "" && k.class.tool !== "") return `mcp__${k.class.server}__${k.class.tool}`;
  return k.toolName === "Thinking" || k.toolName.trim() === "" ? title(k.toolName) : k.toolName;
}

/** What a tool call acted on, by its class: a file's path, a search's pattern, a page's URL or a web search's words. */
function toolTarget(c: ToolClass | undefined): string | undefined {
  const t = c?.type === "read" ? c.path : c?.type === "search" ? c.pattern : c?.type === "web" ? (c.url ?? c.query) : undefined;
  const s = t?.trim();
  return s === undefined || s === "" ? undefined : s;
}

/** Rust's stable sort, newest first by `at`. */
const newestFirst = <T>(xs: T[], at: (x: T) => string) => xs.sort((a, b) => (at(b) < at(a) ? -1 : at(b) > at(a) ? 1 : 0));
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Items whose output the bounded snapshot cut; fetch them in full with `read_item`. */
export function omittedOutputs(view: ThreadView, ids: string[]): string[] {
  return ids.filter((id) => {
    const k = view.items.get(id)?.kind;
    return (k?.type === "command" || k?.type === "tool") && k.outputOmitted === true;
  });
}

/** Whether the item is a step the agent took: not a retry, an error or a thought, which a failing model call leaves too. */
const isStep = ({ kind }: ThreadItem) => kind.type === "command" || kind.type === "file_change" || (kind.type === "tool" && kind.toolName !== "Thinking");

/** Newest-first actions with their item ids; `stepsOnly`: the steps the agent took alone. */
export function actionsOf(view: ThreadView, limit: number, failedOnly: boolean, stepsOnly = false): [string, Action][] {
  const out: [string, Action][] = [];
  for (const item of view.items.values()) {
    if (stepsOnly && !isStep(item)) continue;
    const a = toAction(item);
    if (a && (!failedOnly || a.failed)) out.push([item.id, a]);
  }
  // Order equal timestamps by id so output is stable.
  out.sort((a, b) => cmpStr(a[0], b[0]));
  newestFirst(out, ([, a]) => a.at);
  return out.slice(0, limit);
}

/** What a tool call or command read: its call and its whole output as the view holds it. */
export function readOf(item: ThreadItem): [string, string] | undefined {
  const k = item.kind;
  let call: string;
  let output: string | undefined;
  if (k.type === "tool") {
    call = `${k.toolName} ${JSON.stringify(k.input)}`;
    output = k.output;
  } else if (k.type === "command") {
    call = k.command;
    output = k.output;
  } else return undefined;
  return output !== undefined && output !== "" ? [jsPrefix(call, 500), output] : undefined;
}

/** Newest-first tail rows with their ids, and whether any text was trimmed to its limit. */
export function tailOf(view: ThreadView, n: number, kinds: string[] | undefined): [[string, TailRow][], boolean] {
  const want = (k: string) => kinds === undefined || kinds.length === 0 || kinds.includes(k);
  let truncated = false;
  const rows: [string, TailRow][] = [];
  if (want("message")) {
    const messages = [...view.messages.values()].sort((a, b) => cmpStr(a.id, b.id));
    for (const m of messages) {
      if (m.text.trim() === "") continue;
      if (m.text.length > 2000) truncated = true;
      rows.push([m.id, { kind: "message", at: normalizeIso(m.createdAt), role: m.role, text: keepTail(m.text, 2000) }]);
    }
  }
  if (want("action")) for (const [id, action] of actionsOf(view, Number.MAX_SAFE_INTEGER, false)) rows.push([id, { kind: "action", at: action.at, action }]);
  newestFirst(rows, ([, r]) => r.at);
  return [rows.slice(0, n), truncated];
}

/** Every message and action, newest first by `(at, id)`, strictly before `before` when given; and whether more remain. */
export function workPage(view: ThreadView, before: [string, string] | undefined, limit: number): [[string, TailRow][], boolean] {
  let [rows] = tailOf(view, Number.MAX_SAFE_INTEGER, undefined);
  rows.sort(([aId, a], [bId, b]) => cmpStr(b.at, a.at) || cmpStr(bId, aId));
  if (before) rows = rows.filter(([id, r]) => r.at < before[0] || (r.at === before[0] && id < before[1]));
  return [rows.slice(0, limit), rows.length > limit];
}

const QUESTION_MAX = 1500;

/** What a thread waiting on a human is asking: the tool and what it would do. */
export function pendingQuestionText(pending: PendingPermission): string {
  const summary = pending.summary.trim();
  const text = summary === "" ? `approve a ${pending.toolName} call` : `approve ${pending.toolName}: ${summary}`;
  return text.length > QUESTION_MAX ? `${jsPrefix(text, QUESTION_MAX - 1)}…` : text;
}

/** How long a command an agent runs in the background is waited on, as the node keeps its agent up for one
 * (node/sessions BACKGROUND_MS, a Monitor's longest time). */
export const BACKGROUND_WAIT_MS = 30 * 60_000;

/** The open tool calls of `runId`, if any. A command states its own timeout, and one running in the background (agy
 * holds its turn open on one until it exits) a background command's time; other tools state none. */
export function openTool(view: ThreadView, runId: string | undefined): OpenTool | undefined {
  let open = false;
  let unstated = false;
  let stated: number | undefined;
  for (const item of view.items.values()) {
    let timeout: number | undefined;
    if (item.kind.type === "command") timeout = item.kind.background ? Math.max(item.kind.timeoutMs ?? 0, BACKGROUND_WAIT_MS) : item.kind.timeoutMs;
    else if (item.kind.type !== "tool") continue;
    if (item.status !== "running") continue;
    if (runId !== undefined && item.runId !== runId) continue;
    open = true;
    if (timeout === undefined || timeout <= 0) unstated = true;
    else stated = Math.max(stated ?? 0, timeout);
  }
  return open ? { ...(stated !== undefined ? { statedTimeoutMs: stated } : {}), unstated } : undefined;
}

/** Whether a command the agent runs in the background may still be running at `nowMs`, so its end will wake the
 * agent: one still open, or one whose call ended into the background (Claude's `run_in_background`, agy's past its
 * turn) within BACKGROUND_WAIT_MS, the most the node keeps its agent up for one. Its end isn't in the view (Claude
 * tells it in a later turn), so one that ended sooner still counts. A node that lists CAP_BACKGROUND_UNTIL says in its
 * summary until when one may still wake the agent (`said`, its `backgroundUntil`, absent with none): that is read instead,
 * as it counts one that exited until the agent is told and none after. */
export function backgroundRunning(view: ThreadView, nowMs: number, said?: { backgroundUntil?: string }): boolean {
  if (said) return said.backgroundUntil !== undefined && (parseMs(said.backgroundUntil) ?? 0) > nowMs;
  for (const item of view.items.values()) {
    if (item.kind.type !== "command" || !item.kind.background) continue;
    if (item.status === "running") return true;
    if (item.status !== "completed") continue;
    const started = parseMs(item.startedAt);
    if (started !== undefined && nowMs - started < BACKGROUND_WAIT_MS) return true;
  }
  return false;
}

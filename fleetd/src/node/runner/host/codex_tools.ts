// Codex app-server v2 tool items and server-initiated requests. Only fleetd decides approvals;
// never accept a session-wide grant, an execpolicy amendment, or an arbitrary MCP form.
import type { ItemKind, PermissionDecision, ThreadItem } from "../../../shared/sessions.ts";
import { plainCommands } from "../../../hub/project_lead/site_visit.ts";
import { keyLike, type KeyLike } from "../../../shared/redact.ts";
import { headUtf16, tailUtf16 } from "../../util.ts";
import { GATEWAY, GATEWAY_UNREAD, gatewayCall } from "../antigravity_spec.ts";
import { BACKGROUND_OUTPUT, commandExit, matchesRule, type AcpOut } from "./acp.ts";
import type { DecidedBy } from "./events.ts";
import type { Now } from "./mapper.ts";
import type { SpanBuilder } from "./spans.ts";
import type { WriterRecord } from "./writer_record.ts";

type Wire = Record<string, any>;
type Policy = { deny: string[]; allow: string[]; ask: string[]; approval: boolean; allowedOnly?: boolean; record?: WriterRecord };
type Call = { toolName: string; input: unknown; summary: string; target?: string };
type Ask = { id: string | number; call: Call; result: (allow: boolean) => unknown };
/** `reply`: the model's reply the call came in, counted from 0 within the turn. */
type Open = { item: ThreadItem; wire: Wire; name: string; reply: number };
export type BackgroundCommands = Map<string, { turnId: string; item: ThreadItem }>;
/** A tool's result the model's next request carries: which tool, how long, and its first and last `SCANNED / 2`
 * characters, which only a refused request has scanned for credential-shaped values (`lastRequestLine`). */
export type SentResult = { tool: string; chars: number; head: string; tail: string; reply: number };
/** The most of one result `lastRequestLine` scans: the scan's cost grows faster than its text, and a tool's output
 * can run to megabytes. */
const SCANNED = 16_000;
const MAX = 16_000;

// A gateway call is subject to the inner server's rules, not the gateway's: it is unwrapped once (`gatewayCall`), and
// the rules, the card and the approval all go by the server's own tool and arguments. `unread`: it can't be unwrapped.
function mcp(server: string, tool: string, input: any) {
  let unread = false;
  if (server === GATEWAY && tool === "call") {
    const inner = gatewayCall(input);
    if (inner) ({ server, tool, args: input } = inner);
    else unread = true;
  }
  return { toolName: `mcp__${server}__${tool}`, input, summary: `${server} ${tool}`, server, tool, unread };
}

// Codex quotes the complete command for its login shell. Do not match allow rules against a
// single parsed commandAction: it may represent just the first command in a pipeline.
function command(raw: string): string {
  const match = /^(?:\/[^ ]*\/)?(?:bash|zsh|sh) -l?c (.+)$/s.exec(raw);
  if (!match) return raw;
  const arg = match[1]!;
  return /^'(?:[^']|'\\'')*'$/s.test(arg) ? arg.slice(1, -1).replaceAll("'\\''", "'") : arg;
}

// As with the nested Claude rules, refuse direct invocations of a second harness, including a
// path-qualified CLI, a package runner or a later part of a compound command. This is not a shell sandbox.
const nested = /(?:^|[;&|\n])\s*(?:(?:exec|env|npx|bunx)\s+)*(?:[^\s]*\/)?codex(?:\s|$)/u;

// A single request can contain several commands. Deny/ask on any matching part, but never
// extend an allow for the first command to the rest of the script. Keep the original for the hub.
function shellDecision(cmd: string, policy: Policy) {
  const plain = plainCommands(cmd);
  // When shell expansion or redirection prevents a plain parse, still check possible command
  // boundaries for denies. Only unconditional Bash permission can auto-allow such a script.
  const parts = plain?.map((words) => words.join(" ")) ?? cmd.split(/[;&|\n()`]/u).map((part) => part.trim()).filter(Boolean);
  const matches = (rules: string[]) => (part: string) => matchesRule(rules, "Bash", part);
  const any = (rules: string[]) => matches(rules)(cmd) || parts.some(matches(rules));
  if (!parts.length || nested.test(cmd) || any(policy.deny)) return "decline";
  const allowed = plain ? parts.every(matches(policy.allow)) : policy.allow.includes("Bash");
  if (policy.allowedOnly && !allowed) return "decline";
  return any(policy.ask) || (policy.approval && !allowed) ? "ask" : "accept";
}

function files(item: Wire): Call[] {
  const calls: Call[] = [];
  for (const change of item.changes ?? []) {
    for (const path of [change.path, change.kind?.move_path]) {
      if (typeof path !== "string") continue;
      calls.push({ toolName: change.kind?.type === "add" ? "Write" : "Edit", input: { file_path: path }, summary: path, target: path });
    }
  }
  return calls;
}

function describe(item: Wire): { name: string; title: string; kind: ItemKind; input: unknown } | undefined {
  switch (item.type) {
    case "commandExecution": {
      const cmd = command(item.command);
      return { name: "Bash", title: cmd, input: { command: cmd }, kind: { type: "command", command: cmd } };
    }
    case "fileChange": {
      const changes = files(item);
      const first = changes[0];
      if (!first) return;
      return { name: first.toolName, title: changes.map((c) => c.summary).join(", "), input: first.input, kind: { type: "file_change", toolName: first.toolName, path: first.summary } };
    }
    case "mcpToolCall": {
      // Older hubs label actions from the title, not the structured tool name.
      const { toolName, input, server, tool } = mcp(item.server, item.tool, item.arguments);
      return { name: toolName, title: toolName, input, kind: { type: "tool", toolName, input, class: { type: "mcp", server, tool } } };
    }
    case "imageView": {
      const input = { file_path: item.path };
      return { name: "Read", title: "Read", input, kind: { type: "tool", toolName: "Read", input, class: { type: "read", path: item.path } } };
    }
  }
}

function output(item: Wire): string {
  if (typeof item.aggregatedOutput === "string") return item.aggregatedOutput;
  if (typeof item.error?.message === "string") return item.error.message;
  const text = item.result?.content?.flatMap((c: Wire) => typeof c.text === "string" ? [c.text] : []).join("\n");
  return text || (item.result?.structuredContent != null ? JSON.stringify(item.result.structuredContent) : "");
}

export function finishBackground(jobs: BackgroundCommands, params: Wire, now: Now, out: AcpOut): boolean {
  const wire = params.item;
  const job = jobs.get(wire?.id);
  if (!job || job.turnId !== params.turnId || wire.type !== "commandExecution" || job.item.kind.type !== "command") return false;
  jobs.delete(wire.id);
  const text = output(wire);
  const exitCode = typeof wire.exitCode === "number" ? wire.exitCode : undefined;
  const kind = { ...job.item.kind, output: tailUtf16(text, MAX), outputOmitted: text.length > MAX, exitCode };
  out.events.push({ WatchEnded: { tool_use_id: wire.id } }, { Item: {
    ...job.item, kind, status: wire.status === "failed" && exitCode === undefined ? "failed" : "completed", completedAt: now.at, updatedAt: now.at,
  } });
  out.wake = commandExit(job.item.title, exitCode, wire.status, text);
  return true;
}

/** One line on what a refused request carried: "Last request: 2 tool results: Bash 18204 chars; Read 2100 chars,
 * key-like: github_token at 1234." */
export function lastRequestLine(results: SentResult[]): string {
  if (results.length === 0) return "Last request: no tool results.";
  // Where each credential-shaped value starts in the whole result, by kind and position only: never the value, nor the
  // command or arguments, which can hold one too.
  const keysOf = (r: SentResult): KeyLike[] => [...keyLike(r.head), ...keyLike(r.tail).map((k) => ({ ...k, at: k.at + r.chars - r.tail.length }))];
  const each = results.map((r) => {
    const keys = keysOf(r);
    return `${r.tool} ${r.chars} chars${keys.length ? `, key-like: ${keys.map((k) => `${k.kind} at ${k.at}`).join(", ")}` : ""}`;
  });
  return `Last request: ${results.length} tool result${results.length === 1 ? "" : "s"}: ${each.join("; ")}.`;
}

export class CodexTools {
  readonly #open = new Map<string, Open>();
  readonly #asks = new Map<string, Ask>();
  /** Gateway calls declined because they couldn't be unwrapped: each shows why as its output. */
  readonly #unread = new Set<string>();
  calls = 0;
  /** The results its next request sends: diagnostics for a request the provider refuses. */
  pending: SentResult[] = [];
  /** The model's replies that have ended this turn. */
  #replies = 0;

  constructor(readonly runId: string, readonly policy: Policy, readonly spans: SpanBuilder) {}

  /** The model's reply ended. Codex runs a call while the reply that makes it still streams, so a quick one can end
   * before it: a result of this reply's calls goes in the next request and stays; the earlier replies' have gone out. */
  replied(): void {
    this.pending = this.pending.filter((r) => r.reply >= this.#replies);
    this.#replies++;
  }

  running(): string | null {
    return this.#open.values().next().value?.item.title ?? null;
  }

  item(wire: Wire, done: boolean, now: Now, out: AcpOut): void {
    const id = wire.id;
    let open = this.#open.get(id);
    if (!open) {
      const desc = describe(wire);
      if (!desc) return;
      const item: ThreadItem = { id, runId: this.runId, title: headUtf16(desc.title, 500), kind: desc.kind, status: "running", startedAt: now.at, updatedAt: now.at };
      open = { item, wire, name: desc.name, reply: this.#replies };
      this.calls++;
      this.spans.toolUse(id, desc.name, desc.input, now.ms);
      if (!done) {
        this.#open.set(id, open);
        out.events.push({ Item: item });
      }
    }
    if (!done) return;
    this.#open.delete(id);
    const exit = typeof wire.exitCode === "number" ? wire.exitCode : undefined;
    const failed = wire.status === "declined" || (wire.status === "failed" && exit === undefined) || wire.error != null || wire.result?.isError === true;
    let text = output(wire);
    const half = SCANNED / 2;
    this.pending.push({ tool: open.name, chars: text.length, head: headUtf16(text, text.length > SCANNED ? half : SCANNED), tail: text.length > SCANNED ? tailUtf16(text, half) : "", reply: open.reply });
    // The model's next request carries Codex's own words for the decline; the thread says why fleetd declined it.
    if (this.#unread.delete(id)) text = GATEWAY_UNREAD;
    const result = { output: headUtf16(text, MAX), outputOmitted: text.length > MAX };
    if (result.outputOmitted) this.policy.record?.beforeTruncate(id, text);
    let kind = open.item.kind;
    if (kind.type === "tool") kind = { ...kind, ...result };
    if (kind.type === "command") kind = { ...kind, ...result, exitCode: exit };
    this.spans.toolResult(id, text, failed ? "failed" : "ok", exit, undefined, now.ms);
    out.events.push({ Item: { ...open.item, kind, status: failed ? "failed" : "completed", completedAt: now.at, updatedAt: now.at } });
  }

  request(id: number | string, method: string, p: Wire, now: Now, out: AcpOut): void {
    let itemId = p.itemId;
    let calls: Call[] = [];
    let shell: ReturnType<typeof shellDecision> | undefined;
    let result: Ask["result"] = (allow) => ({ decision: allow ? "accept" : "decline" });
    switch (method) {
      case "item/commandExecution/requestApproval": {
        if (typeof p.command === "string" && !p.additionalPermissions && !p.networkApprovalContext && (!p.kind || p.kind === "command")) {
          const cmd = command(p.command);
          shell = shellDecision(cmd, this.policy);
          calls = [{ toolName: "Bash", target: cmd, input: { command: cmd, cwd: p.cwd }, summary: cmd }];
        }
        break;
      }
      case "item/fileChange/requestApproval": {
        const wire = this.#open.get(itemId)?.wire;
        if (wire?.type === "fileChange" && !p.grantRoot) calls = files(wire);
        break;
      }
      case "mcpServer/elicitation/request": {
        result = (allow) => ({ action: allow ? "accept" : "decline", content: allow ? {} : null, _meta: null });
        const meta = p._meta;
        if (p.mode === "form" && meta?.codex_approval_kind === "mcp_tool_call" && typeof meta.tool_name === "string") {
          const match = [...this.#open.values()].find(({ wire }) => wire.type === "mcpToolCall" && wire.server === p.serverName && wire.tool === meta.tool_name);
          if (match) {
            itemId = match.item.id;
            const call = mcp(p.serverName, meta.tool_name, meta.tool_params ?? match.wire.arguments);
            // A gateway call that can't be unwrapped is never allowed or asked for as the gateway's own: declined below.
            if (call.unread) this.#unread.add(itemId);
            else calls = [call];
          }
        }
        break;
      }
      case "item/permissions/requestApproval":
        // A broad network or filesystem grant can bypass subsequent per-tool questions.
        out.replies.push({ id, result: { permissions: {}, scope: "turn" } });
        return;
      default:
        out.replies.push({ id, error: { code: -32601, message: "Unsupported Codex server request" } });
        return;
    }
    if (shell !== undefined) {
      if (shell !== "ask") {
        out.replies.push({ id, result: result(shell === "accept") });
        return;
      }
    } else {
      const matches = (rules: string[]) => (c: Call) => matchesRule(rules, c.toolName, c.target);
      if (!calls.length || calls.some(matches(this.policy.deny)) || (this.policy.allowedOnly && !calls.every(matches(this.policy.allow)))) {
        out.replies.push({ id, result: result(false) });
        return;
      }
      if (!calls.some(matches(this.policy.ask)) && (!this.policy.approval || calls.every(matches(this.policy.allow)))) {
        out.replies.push({ id, result: result(true) });
        return;
      }
    }
    const call = calls[0]!;
    if (calls.length > 1) {
      call.summary = calls.map((c) => c.summary).join(", ");
      call.input = { changes: calls.map((c) => c.input) };
    }
    const requestId = `${this.runId}:codex:${id}`;
    this.#asks.set(requestId, { id, call, result });
    this.spans.permission(requestId, itemId, call.toolName, now.ms);
    out.events.push({ PermissionRequest: { request_id: requestId, tool_use_id: itemId, tool_name: call.toolName, input: call.input, summary: call.summary } });
  }

  answer(requestId: string, decision: PermissionDecision, by: DecidedBy | undefined, now: Now): AcpOut | undefined {
    const ask = this.#asks.get(requestId);
    if (!ask) return;
    this.#asks.delete(requestId);
    this.spans.answered(requestId, by, now.ms);
    return { events: [], replies: [{ id: ask.id, result: ask.result(decision.behavior === "allow") }] };
  }

  cancel(now: Now, out: AcpOut): void {
    for (const [requestId, ask] of this.#asks) {
      this.spans.withdrawn(requestId, now.ms);
      const { toolName, summary } = ask.call;
      const kind: ItemKind = { type: "permission", requestId, toolName, summary };
      out.events.push({ Item: { id: requestId, runId: this.runId, title: summary, status: "cancelled", kind, startedAt: now.at, updatedAt: now.at, completedAt: now.at } });
      out.replies.push({ id: ask.id, result: ask.result(false) });
    }
    this.#asks.clear();
  }

  finish(now: Now, out: AcpOut, background?: { turnId: string; jobs: BackgroundCommands }): void {
    this.cancel(now, out);
    for (const { item } of this.#open.values()) {
      if (background && item.kind.type === "command") {
        background.jobs.set(item.id, { turnId: background.turnId, item });
        const kind: ItemKind = { ...item.kind, background: true, waitForExit: true, output: BACKGROUND_OUTPUT };
        out.events.push({ Item: { ...item, kind, status: "completed", completedAt: now.at, updatedAt: now.at } });
        continue;
      }
      out.events.push({ Item: { ...item, status: "cancelled", completedAt: now.at, updatedAt: now.at } });
    }
  }
}

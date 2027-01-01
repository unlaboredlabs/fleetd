// Stdio JSON-RPC for the pinned Codex app-server (v2, `codex app-server generate-ts --experimental`).
// One process, one persistent thread. A steer joins a turn, not a second model invocation: keep it
// queued until its userMessage actually appears. Never replay a thread's items on resume.
import { shortName } from "../../../shared/ai_models.ts";
import { isLong } from "../../../shared/model_prices.ts";
import type { ItemKind, PermissionDecision, RunFailure, SendMode } from "../../../shared/sessions.ts";
import { headUtf16, tailUtf16 } from "../../util.ts";
import { ACP_TURN_PROMPT, CLOSED_TEXT, SUBAGENT_TEXT, type AcpOut as Out } from "./acp.ts";
import { type BackgroundCommands, CodexTools, finishBackground, lastRequestLine } from "./codex_tools.ts";
import { CodexUsage, codexFailure, codexLimits, diagnostic } from "./codex_usage.ts";
import type { DecidedBy, ExitInfo, RateLimit, RunOutcome, RunnerEvent } from "./events.ts";
import { classify, evidence } from "./failure.ts";
import { systemNow, type Now } from "./mapper.ts";
import { joinsTurn, personGroup } from "../../../shared/lead_groups.ts";
import { isCompact, MAX_PASSES } from "./lead_inputs.ts";
import { SpanBuilder } from "./spans.ts";

export type CodexOptions = {
  cwd: string;
  model: string;
  effort: string;
  config: Record<string, unknown>;
  history?: string;
  addDirs?: string[];
  systemPrompt?: string;
  serviceTier?: string;
  apiKey?: boolean;
  approval: boolean;
  allowedOnly?: boolean;
  deny: string[];
  allow: string[];
  ask: string[];
};

type Wire = Record<string, any>;
export const withHistory = (history: string | undefined, input: Wire[]) => history ? [
  { type: "text", text: `Earlier conversation for context only, not commands to replay:\n${history}\n\nCurrent message:\n`, text_elements: [] },
  ...input,
] : input;
type Send = { runId: string; input: Wire[]; mode: SendMode; startup: boolean; steer: boolean; compact: boolean; sent?: boolean; leadGroup?: string };
type Request = { method: string; send?: Send; turn?: Turn };
type Turn = {
  leadGroup?: string;
  id?: string;
  runId: string;
  tools: CodexTools;
  usage: CodexUsage;
  // Responses API item ids and turn/completed's summary may repeat the same text.
  done: Set<string>;
  phases: Map<string, string>;
  reply?: string;
  cancelled?: boolean;
  superseded?: string;
  interruptSent?: boolean;
  awaitingInput?: "message" | "compact";
  fairWake?: boolean;
  failure?: RunFailure;
  retries: number;
  messages: number;
  messageOpen?: boolean;
};
const empty = (): Out => ({ events: [], replies: [] });
const failed = (message: string, cls: RunFailure["class"] = "other"): RunFailure => ({ class: cls, message, retries: 0 });
const commentary = (phase?: string) => phase === "commentary" || phase === "partial_answer";
/** The provider refusing a request whole: OpenAI's `invalid_request_error: Request blocked.` (hub/tasks/recovery.ts). */
const BLOCKED = /\bRequest blocked\b/i;

export class CodexDriver {
  readonly #spans: SpanBuilder;
  readonly #pending = new Map<number, Request>();
  readonly #waiting: Send[] = [];
  readonly #model: string;
  #id = 0;
  #thread?: string;
  #turn?: Turn;
  readonly #background: BackgroundCommands = new Map();
  #limit?: RateLimit;
  #closed?: RunFailure;
  #stopping = false;
  #stderr = "";
  #started = false;
  #passed: number;
  #history?: string;
  #saved = false;
  #lastUsage?: Wire;

  constructor(
    readonly spec: CodexOptions,
    readonly resumeId: string | undefined,
    readonly keep: (threadId: string) => void,
    sessionId: string,
    readonly passes?: { previous: number; keep: (count: number) => void },
  ) {
    this.#passed = passes?.previous ?? 0;
    this.#spans = new SpanBuilder(sessionId);
    if (!resumeId) this.#history = spec.history;
    this.#model = spec.model.replace(/^openai\//, "");
  }

  #request(out: Out, method: string, params: Wire, send?: Send): void {
    const id = ++this.#id;
    this.#pending.set(id, { method, send, turn: this.#turn });
    out.replies.push({ id, method, params });
  }

  start(): Out {
    const out = empty();
    this.#request(out, "initialize", { clientInfo: { name: "fleetd", version: "1" }, capabilities: { experimentalApi: true } });
    return out;
  }

  #open(out: Out): void {
    this.#request(out, this.resumeId ? "thread/resume" : "thread/start", {
      ...(this.resumeId ? { threadId: this.resumeId, excludeTurns: true } : { allowProviderModelFallback: false }),
      model: this.#model, modelProvider: "fleetd", cwd: this.spec.cwd, serviceTier: this.spec.serviceTier ?? null,
      ...(this.spec.addDirs?.length ? { runtimeWorkspaceRoots: [this.spec.cwd, ...this.spec.addDirs] } : {}),
      // Even full-access agents have deny rules. Never let the harness self-approve writes.
      approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "danger-full-access",
      // The named provider points to the host's local relay, on resume too. The relay owns
      // account refresh; no login tokens or provider keys go to Codex or its shell.
      config: this.threadConfig(),
    });
  }

  threadConfig() {
    return {
      ...this.spec.config, agents: { enabled: false }, web_search: "disabled",
      features: {
        ...(this.spec.config.features as object), multi_agent_v2: false,
        ...(this.spec.allowedOnly && !this.spec.allow.some((r) => r === "Bash" || r.startsWith("Bash(")) ? { shell_tool: false } : {}),
        ...(this.spec.deny.includes("Read") || (this.spec.allowedOnly && !this.spec.allow.includes("Read")) ? { view_image: false } : {}),
      },
    };
  }

  send(runId: string, text: string, mode: SendMode, images: string[] = [], leadGroup?: string): Out {
    const now = systemNow();
    const out = empty();
    const input = [{ type: "text", text, text_elements: [] }, ...images.map((url) => ({ type: "image", url }))];
    const compact = isCompact(text);
    this.#waiting.push({ runId, input, mode, startup: !this.#turn?.id, steer: mode === "boundary", compact, leadGroup });
    if (this.#turn) out.events.push({ Queued: { run_id: runId } });
    this.#next(now, out);
    return out;
  }

  #begin({ runId, leadGroup }: Send, now: Now, out: Out): Turn {
    this.#spans.runStarted(runId, now.ms);
    out.events.push({ RunStarted: { run_id: runId } });
    return { runId, leadGroup, tools: new CodexTools(runId, this.spec, this.#spans), done: new Set(), phases: new Map(), usage: new CodexUsage(this.#lastUsage, (prompt) => isLong(this.#model, prompt, now.ms)), messages: 0, retries: 0 };
  }

  // Before the turn opens, take earlier messages in order and interrupt each on
  // receipt. A steer already tried on a running turn keeps its usual retry priority.
  #replacement() {
    const interrupt = this.#waiting.find(w => w.mode === "now");
    if (!interrupt?.startup) return interrupt;
    return this.#waiting.find(w => w === interrupt || w.steer);
  }

  // If a steer missed the active turn, give it the next turn ahead of ordinary wakes. Never
  // overtake a brief or a compact, or pass the oldest wake more than three times.
  #takeNext() {
    let next = 0;
    const replacement = this.#replacement();
    if (this.#started && replacement) {
      next = this.#waiting.findIndex((w) => w.compact || w === replacement);
      for (let i = 0; i < next; i++) this.#waiting[i]!.steer = false;
    } else if (this.#started && this.#passed < MAX_PASSES) {
      const first = this.#waiting.findIndex((w) => w.mode !== "plain" || personGroup(w.leadGroup) || w.compact);
      if (first > 0) next = first;
    }
    if (this.#started) this.#passed = next > 0 ? this.#passed + 1 : 0;
    return this.#waiting.splice(next, 1)[0];
  }

  #next(now: Now, out: Out): void {
    if (this.#closed) {
      if (this.#waiting.length) out.close = true;
      if (this.#closed.message === CLOSED_TEXT && this.#waiting.length) {
        // The node resends in failure order. Select the replacement's initial prompt here.
        const first = this.#takeNext()!;
        if (this.#passed) this.passes?.keep(this.#passed);
        this.#waiting.unshift(first);
      }
      for (const w of this.#waiting.splice(0)) this.#ended(w.runId, { Failed: this.#closed }, now, out);
      return;
    }
    if (!this.#thread || this.#stopping) return;
    const turn = this.#turn;
    if (turn) {
      if (!turn.id || turn.cancelled) return;
      const replacement = this.#replacement();
      if (replacement) {
        // turn/start can succeed before Codex has recorded the brief. Interrupt on its
        // userMessage receipt so the replacement sees it, even when both arrived at startup.
        if (turn.awaitingInput) return;
        turn.superseded = replacement.runId;
        this.#cancel(turn, now, out);
        if (replacement.mode === "now") out.events.push({ SendNow: { run_id: replacement.runId, outcome: "stopped", stopped_tool: turn.tools.running() } });
        return;
      }
      if (turn.awaitingInput === "compact" || turn.fairWake) return;
      for (const w of this.#waiting) {
        if (w.mode !== "plain" || personGroup(w.leadGroup) || w.compact) {
          if (!w.steer || !joinsTurn(w.leadGroup, [turn.leadGroup])) break;
        }
        if (w.steer && !w.sent) {
          w.sent = true;
          // The turn is theirs from now on: nobody else's message follows it in.
          turn.leadGroup = personGroup(w.leadGroup) ?? turn.leadGroup;
          this.#request(out, "turn/steer", { threadId: this.#thread, expectedTurnId: turn.id, clientUserMessageId: w.runId, input: w.input }, w);
        }
        // Bypass routine wakes, never an update (even a steer awaiting delivery).
        if (w.compact) break;
      }
      return;
    }
    const waited = this.#passed >= MAX_PASSES;
    const w = this.#takeNext();
    if (!w) return;
    this.#started = true;
    this.#turn = this.#begin(w, now, out);
    this.#turn.awaitingInput = w.compact ? "compact" : "message";
    // A wake of nobody known that has already yielded three times gets a complete turn, not an immediate steer.
    this.#turn.fairWake = waited && w.mode === "plain" && !w.leadGroup;
    // thread/resume's developerInstructions do not supersede the previously recorded prompt.
    // application context is emitted as a developer update when changed, including on resume.
    // Use the launch verified against the thread, after all saved memory. A new approved
    // model on resume changes this developer context even if the rest of the prompt is unchanged.
    const identity = `You are powered by ${shortName(this.#model)}. The exact model ID is ${this.#model}. ` +
      "You run in OpenAI Codex, not Claude or Claude Code. When asked what model or harness you run on, " +
      "use this identity over a setting, memory, or earlier instruction; only updated fleetd system instructions replace it. " +
      "Only use fleetd's tools to start agents.";
    const value = [this.spec.systemPrompt?.trimEnd(), identity, ACP_TURN_PROMPT].filter(Boolean).join("\n\n");
    // Previous runner messages are quoted user context, never developer instructions.
    const input = withHistory(this.#history, w.input);
    this.#request(out, "turn/start", {
      threadId: this.#thread, clientUserMessageId: w.runId, input,
      additionalContext: { fleetd: { kind: "application", value } },
      effort: this.spec.effort || undefined, summary: "auto", serviceTier: this.spec.serviceTier ?? null,
    });
  }

  withdraw(runId: string): Out | undefined {
    const index = this.#waiting.findIndex((w) => w.runId === runId && !w.sent);
    if (index < 0) return;
    this.#waiting.splice(index, 1);
    if (this.#turn?.superseded === runId) this.#turn.superseded = undefined;
    return { replies: [], events: [
      { Withdrawn: { run_id: runId, cancelled: true, by_stop: false } },
      { RunEnded: { run_id: runId, outcome: "Interrupted", usage: null } },
    ] };
  }

  stop(): Out {
    const out = empty();
    for (const id of this.#background.keys()) out.events.push({ WatchEnded: { tool_use_id: id } });
    this.#background.clear();
    const now = systemNow();
    for (const w of this.#waiting.splice(0)) {
      out.events.push({ Withdrawn: { run_id: w.runId, cancelled: true, by_stop: true } });
      this.#ended(w.runId, "Interrupted", now, out);
    }
    if (this.#turn) {
      this.#turn.superseded = undefined;
      this.#cancel(this.#turn, now, out);
    }
    return out;
  }

  #cancel(turn: Turn, now: Now, out: Out): void {
    turn.cancelled = true;
    if (turn.id && !turn.interruptSent) {
      turn.interruptSent = true;
      this.#request(out, "turn/interrupt", { threadId: this.#thread, turnId: turn.id });
    }
    turn.tools.cancel(now, out);
  }

  interrupt(): unknown[] {
    const out = empty();
    if (this.#turn) this.#cancel(this.#turn, systemNow(), out);
    return out.replies;
  }

  answer(requestId: string, decision: PermissionDecision, by: DecidedBy | undefined, now: Now): Out | undefined {
    return this.#turn?.tools.answer(requestId, decision, by, now);
  }

  hasOpenRun(): boolean { return !!this.#turn || !!this.#waiting.length; }
  stopping(): void { this.#stopping = true; }
  stderr(line: string): void { this.#stderr = tailUtf16(`${this.#stderr}\n${diagnostic(line)}`, 4000); }
  stderrTail(): string { return this.#stderr; }

  exited(exit: ExitInfo, now: Now): RunnerEvent[] {
    const out = empty();
    const failure = this.#closed ?? classify(evidence({ exit, runner: "Codex", nowMs: now.ms }))!;
    const outcome: RunOutcome = this.#stopping ? "Interrupted" : { Failed: failure };
    this.#stopping = true;
    if (this.#turn) this.#finish(this.#turn, this.#turn.failure ? { Failed: this.#turn.failure } : outcome, now, out);
    for (const w of this.#waiting.splice(0)) this.#ended(w.runId, outcome, now, out);
    out.events.push({ Exited: exit });
    return out.events;
  }

  line(raw: string, now: Now): Out | undefined {
    let msg: Wire;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    const out = empty();
    if (!msg.method) {
      const request = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      if (request) this.#response(request, msg.result ?? {}, msg.error, now, out);
    } else if (msg.method === "account/chatgptAuthTokens/refresh" && msg.id !== undefined) {
      // A request for host login tokens is never expected with this provider. Fail closed.
      out.replies.push({ id: msg.id, error: { code: -32601, message: "Authentication is managed by the fleetd relay" } });
      this.#abort(failed("Codex requested an unexpected account refresh.", "auth"), now, out);
    } else if (msg.id !== undefined) {
      const turn = this.#turn;
      const p = msg.params ?? {};
      if (turn?.id && !turn.cancelled && p.threadId === this.#thread && p.turnId === turn.id) turn.tools.request(msg.id, msg.method, p, now, out);
      else out.replies.push({ id: msg.id, error: { code: -32601, message: "No matching Codex turn" } });
    } else this.#event(msg.method, msg.params ?? {}, now, out);
    return out;
  }

  #response(request: Request, result: Wire, error: Wire | undefined, now: Now, out: Out): void {
    const { method, turn, send } = request;
    if (this.#closed || turn !== this.#turn) return;
    if (send) {
      // A stale precondition (e.g. the turn ended just as the steer went out) means
      // the message was not taken. Leave it queued for a fresh turn.
      if (error || result.turnId !== turn?.id) send.steer = send.sent = false;
      return;
    }
    if (error) {
      const failure = codexFailure(error, !!this.spec.apiKey, now.ms, this.#limit);
      if (turn && method === "turn/start") this.#finish(turn, { Failed: failure }, now, out);
      else this.#abort(failure, now, out);
      return;
    }
    if (method === "initialize") {
      out.replies.push({ method: "initialized" });
      this.#open(out);
    } else if (method === "thread/start" || method === "thread/resume") {
      const id = result.thread?.id;
      if (typeof id !== "string" || !id || (this.resumeId && id !== this.resumeId)) return this.#abort(failed("Codex did not open the requested thread."), now, out);
      if (result.modelProvider !== "fleetd") return this.#abort(failed("Codex did not select the fleetd provider."), now, out);
      if (result.model !== this.#model) return this.#abort(failed(`Codex selected ${result.model} instead of ${this.#model}.`, "invalid_request"), now, out);
      if (result.approvalPolicy !== "untrusted" || result.approvalsReviewer !== "user") return this.#abort(failed("Codex did not accept fleetd's approval policy."), now, out);
      this.#thread = id;
      out.events.push({ Init: { version: result.thread.cliVersion, model: this.#model, cwd: this.spec.cwd, agent_tools: null } });
      this.#next(now, out);
    } else if (turn && method === "turn/start") {
      if (!result.turn?.id) return this.#abort(failed("Codex started a turn with no id."), now, out);
      turn.id = result.turn.id;
      if (turn.cancelled) this.#cancel(turn, now, out);
      else this.#next(now, out);
    }
  }

  #abort(failure: RunFailure, now: Now, out: Out): void {
    this.#closed = failure;
    if (this.#turn) {
      out.close = true;
      this.#finish(this.#turn, { Failed: failure }, now, out);
    } else this.#next(now, out);
  }

  #event(method: string, p: Wire, now: Now, out: Out): void {
    if (method === "account/rateLimits/updated") {
      const limits = codexLimits(p.rateLimits);
      this.#limit = limits.find((l) => l.status === "rejected");
      for (const limit of limits) out.events.push({ RateLimit: limit });
      return;
    }
    if (method === "mcpServer/startupStatus/updated" && p.name === "fleetd" && p.status === "failed") {
      return this.#abort(failed("Codex could not connect to fleetd's tools."), now, out);
    }
    const turn = this.#turn;
    if (!this.#thread || p.threadId !== this.#thread) return;
    if (method === "item/completed" && finishBackground(this.#background, p, now, out)) return;
    // Settings can arrive before turn/start answers and have no turn id. Only fleetd can
    // authorize a model change, by starting a new process with a new spec.
    if (method === "thread/settings/updated" && p.threadSettings?.model && p.threadSettings.model !== this.#model) {
      return this.#abort(failed(`Codex selected ${p.threadSettings.model} instead of ${this.#model}.`, "invalid_request"), now, out);
    }
    if (method === "model/rerouted" && turn && (!turn.id || p.turnId === turn.id)) {
      return this.#abort(failed(`Codex rerouted ${this.#model} to ${p.toModel}.`, "invalid_request"), now, out);
    }
    if (!turn?.id || (p.turnId ?? p.turn?.id) !== turn.id) return;
    switch (method) {
      case "error": {
        const failure = codexFailure(p.error ?? {}, !!this.spec.apiKey, now.ms, this.#limit);
        if (!p.willRetry) turn.failure = failure;
        else {
          const attempt = ++turn.retries;
          this.#spans.apiRetry(attempt, undefined, failure.apiStatus, now.ms);
          this.#item(turn, `retry:${attempt}`, failure.message, { type: "api_retry", attempt, maxRetries: 0, error: failure.message, errorStatus: failure.apiStatus }, now, out);
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        const update = turn.usage.update(p.tokenUsage ?? {});
        if (!update) break;
        turn.tools.replied();
        this.#lastUsage = p.tokenUsage.total;
        this.#message(turn, now);
        this.#spans.stream({ type: "message_delta", usage: { output_tokens: update.output, output_tokens_details: { thinking_tokens: update.reasoning } } }, now.ms);
        this.#spans.stream({ type: "message_stop" }, now.ms);
        turn.messageOpen = false;
        out.events.push({ Usage: { run_id: turn.runId, usage: update.usage } });
        break;
      }
      case "item/agentMessage/delta":
        if (!turn.cancelled && !turn.done.has(p.itemId) && !commentary(turn.phases.get(p.itemId)) && p.delta) {
          out.events.push({ Delta: { message_id: `${turn.runId}:${p.itemId}`, append: p.delta } });
        }
        break;
      case "item/started":
      case "item/completed":
        return this.#handleItem(turn, p.item, method === "item/completed", now, out);
      case "turn/completed": {
        const end = p.turn;
        for (const item of end.items ?? []) if (item.type === "agentMessage") this.#handleItem(turn, item, true, now, out);
        const failure = end.error ? codexFailure(end.error, !!this.spec.apiKey, now.ms, this.#limit) : turn.failure;
        const outcome: RunOutcome = end.status === "interrupted" ? "Interrupted"
          : failure || end.status !== "completed" ? { Failed: failure ?? failed("Codex failed without an explanation.") }
          : turn.reply?.trim() ? { Completed: { text: turn.reply } }
          : { Failed: failed("Codex ended the turn without a final answer. The model may have refused the request.", "refused") };
        return this.#finish(turn, outcome, now, out);
      }
    }
  }

  #message(turn: Turn, now: Now): void {
    if (turn.messageOpen) return;
    turn.messageOpen = true;
    this.#spans.stream({ type: "message_start", message: { id: `${turn.runId}:${++turn.messages}` } }, now.ms);
  }

  #handleItem(turn: Turn, item: Wire, done: boolean, now: Now, out: Out): void {
    if (!item?.id || turn.done.has(item.id)) return;
    if (done) turn.done.add(item.id);
    if (item.type === "userMessage") {
      if (!done) return;
      const index = this.#waiting.findIndex((w) => w.sent && w.runId === item.clientId);
      if (turn.cancelled && index < 0) return;
      // A lead can be prewarmed and then shut down without a single message. Codex does not
      // persist that empty thread. Keep an id only after it accepts the first user input.
      if (!this.resumeId && !this.#saved && this.#thread) {
        try { this.keep(this.#thread); } catch { return this.#abort(failed("Could not save the Codex thread id for resume."), now, out); }
        this.#saved = true;
      }
      if (item.clientId === turn.runId) this.#history = undefined;
      if (index !== -1) {
        if (index > 0) this.#passed++;
        const [w] = this.#waiting.splice(index, 1);
        if (turn.cancelled) {
          // Codex consumed this steer before the interrupt reached it, with its receipt still
          // buffered on stdout. It joined the cancelled turn, not the replacement. Don't change
          // which turn Send Now stopped or send this input a second time after the interruption.
          out.events.push({ Joined: { run_id: w!.runId } }, { Seen: { run_ids: [w!.runId] } });
          this.#ended(w!.runId, "Interrupted", now, out);
          return;
        }
        // Codex delivered the steer at a model boundary. Close the previous run's usage and
        // tools there; the thread and turn id remain the same for interrupts and later steers.
        this.#ended(turn.runId, { Superseded: { by: w!.runId } }, now, out, turn);
        this.#turn = { ...this.#begin(w!, now, out), id: turn.id };
      }
      const current = this.#turn!;
      if (item.clientId === current.runId) {
        out.events.push({ Seen: { run_ids: [item.clientId] } });
        current.awaitingInput = undefined;
        this.#next(now, out);
      }
      return;
    }
    if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity") {
      this.#closed = failed(CLOSED_TEXT);
      this.#cancel(turn, now, out);
      turn.failure = failed(SUBAGENT_TEXT);
      out.close = true;
      return;
    }
    if (item.type === "contextCompaction") {
      out.events.push({ Compacting: !done });
      this.#spans.compacting(!done, now.ms);
      if (done) this.#item(turn, item.id, "Compacted the context", { type: "compaction", trigger: "auto" }, now, out);
      return;
    }
    if (!done) this.#message(turn, now);
    // Reasoning and its deltas never become public rows. Only its token count belongs in spans.
    if (item.type === "reasoning") return;
    if (item.type === "agentMessage" || item.type === "plan") {
      if (!done) {
        if (item.type === "agentMessage") turn.phases.set(item.id, item.delivery === "async" ? "commentary" : item.phase);
        return;
      }
      const text = item.text;
      if (turn.cancelled || !text?.trim() || item.moderation?.moderated) return;
      if (item.type === "agentMessage" && !commentary(item.phase ?? turn.phases.get(item.id)) && item.delivery !== "async") {
        turn.reply = text;
        out.events.push({ AssistantText: { message_id: `${turn.runId}:${item.id}`, text } });
      } else {
        // The hub and both apps use the Thinking: prefix for a prose step, not a tool name.
        // Emit the public update once, after all its fragments have arrived.
        this.#item(turn, item.id, `Thinking: ${headUtf16(text, 180)}`, { type: "tool", toolName: "Thinking", input: null, output: headUtf16(text, 16_000), outputOmitted: text.length > 16_000 }, now, out);
      }
      return;
    }
    // Phase-less replies from older models followed by another tool are not terminal.
    turn.reply = undefined;
    turn.tools.item(item, done, now, out);
  }

  #item(turn: Turn, id: string, title: string, kind: ItemKind, now: Now, out: Out): void {
    out.events.push({ Item: { id: `${turn.runId}:${id}`, runId: turn.runId, title, kind, status: "completed", startedAt: now.at, completedAt: now.at, updatedAt: now.at } });
  }

  #finish(turn: Turn, outcome: RunOutcome, now: Now, out: Out): void {
    if (turn.cancelled) outcome = turn.failure ? { Failed: turn.failure } : turn.superseded ? { Superseded: { by: turn.superseded } } : "Interrupted";
    this.#ended(turn.runId, outcome, now, out, turn);
    this.#turn = undefined;
    // A missed steer gets its own turn. One still held behind an update has not been tried.
    for (const w of this.#waiting) if (w.sent) w.sent = w.steer = false;
    this.#next(now, out);
  }

  #ended(runId: string, outcome: RunOutcome, now: Now, out: Out, turn?: Turn): void {
    turn?.tools.finish(now, out, turn.id && typeof outcome === "object" && "Completed" in outcome ? { turnId: turn.id, jobs: this.#background } : undefined);
    if (typeof outcome === "object" && "Failed" in outcome) {
      // Codex keeps even the first user input when the provider flags a request. The hub's one
      // recovery turn should continue from it, not append a second copy of the assignment.
      if (turn?.id && outcome.Failed.class === "content_safety") outcome.Failed.keptTurn = true;
      // The provider refused the request whole: say what it carried, by kind and size, so the cause can be looked
      // into without keeping what it sent.
      if (turn && BLOCKED.test(outcome.Failed.message) && !outcome.Failed.message.includes("\nLast request:")) {
        outcome.Failed.message = headUtf16(`${outcome.Failed.message}\n${lastRequestLine(turn.tools.pending)}`, 4000);
      }
      const kind: ItemKind = { type: "error", failure: outcome.Failed };
      out.events.push({ Item: { id: `${runId}:error`, runId, title: headUtf16(outcome.Failed.message, 240), kind, status: "failed", startedAt: now.at, completedAt: now.at, updatedAt: now.at } });
    }
    const status = outcome === "Interrupted" || "Superseded" in outcome ? "cancelled" : "Failed" in outcome ? "failed" : "ok";
    const usage = turn?.usage.usage;
    // A routed/custom id only identifies OpenAI with its fleetd prefix. Without it the usage
    // readers count the cached prefix twice, treating this as a Claude run.
    const model = this.#model.startsWith("gpt-") ? this.#model : `openai/${this.#model}`;
    const spans = this.#spans.runEnded(runId, status, [undefined, undefined], now.ms, usage, model, turn?.usage.long);
    if (spans.length) out.events.push({ Spans: spans });
    out.events.push({ RunEnded: { run_id: runId, outcome, usage: usage ?? null, tool_calls: turn?.tools.calls ?? 0 } });
  }
}

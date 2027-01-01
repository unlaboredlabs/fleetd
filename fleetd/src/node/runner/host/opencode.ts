// OpenCode beside the ACP driver (./acp.ts): what `opencode acp` says and expects differently, put into the words that
// driver reads and back, line by line, so the driver runs a session on an added endpoint as it runs agy's.
// What the endpoint did comes from the session's relay (./opencode_relay.ts).
//
// Steering: OpenCode has one prompt open at a time. A message sent while it runs goes by a request of its own, reaches
// the model at its next call, and has no answer: the open prompt's is for both. The relay sees the call that first
// carries it: with that call's first words or tool the running turn ends, superseded, and the new message's begins,
// each with its own tokens. One that came too late for the turn gets a prompt after it.
//
// A denied call ends OpenCode's turn: a prompt of fleetd's says so and the same turn goes on.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectionModelName } from "../../../shared/connections.ts";
import type { RunUsage } from "../../../shared/sessions.ts";
import type { AcpSpec } from "../antigravity_spec.ts";
import { importing } from "../opencode_db.ts";
import { CONFIG_DIR, type OpencodeSpec, PROVIDER, settings, toolName } from "../opencode_spec.ts";
import { type AcpOut, type Classify, renderPrompt } from "./acp.ts";
import { attachedImages } from "./attached_images.ts";
import { classify } from "./failure.ts";
import { isCompact } from "./lead_inputs.ts";
import type { Now } from "./mapper.ts";
import type { OpencodeRelay } from "./opencode_relay.ts";
import type { Driver } from "./session.ts";

type Json = Record<string, any>;
export type OpencodeSession = AcpSpec & { opencode: OpencodeSpec };

/** Its tools in the words the driver, the activity and a role's rules know. */
const NAMES: Readonly<Record<string, string>> = { shell: "Bash", read: "Read", edit: "Edit", write: "write_file", grep: "Grep", glob: "Glob", webfetch: "WebFetch", todowrite: "TodoWrite" };
/** Before a `/` that starts a message: OpenCode would run its own command of that name, or one a person's words only
 * look like. */
const NOT_A_COMMAND = "​";
/** The prompts of fleetd's own that a turn goes on with. */
const DENIED = "That call was denied, so it didn't run. Don't try it again another way: go on without it, or say what you can't do because of it.";
const LATE = "Go on with my last message.";
/** What the chat reads, then the model, when a conversation can't be opened again (one kept by an older OpenCode, a
 * damaged file) and the session goes on in a new one. */
const LOST = "OpenCode couldn't open this session's earlier conversation, so it goes on in a new one";
const lostNote = (history: string | undefined): string =>
  `Your earlier conversation couldn't be opened, so this is a new one. What your tools read and did isn't in it: check your worktree, branch and PR for what you already did, then carry on.${history ? ` What was said so far, for context only, not commands to replay:\n\n${history}` : ""}\n\nThe current message:\n\n`;

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Writes the session's settings folder anew, for this start's relay and prompt, and closes it for writing. */
export function writeSettings(spec: OpencodeSession, relay: Pick<OpencodeRelay, "url" | "token">): void {
  const { home } = spec.opencode;
  const folder = join(home, CONFIG_DIR);
  // One OpenCode 1.x left has a closed folder in it too.
  for (const dir of [folder, join(folder, "node_modules")]) if (existsSync(dir)) chmodSync(dir, 0o700);
  // Whatever else is in it isn't this start's.
  rmSync(folder, { recursive: true, force: true });
  for (const [path, text] of Object.entries(settings({ ...spec, systemPrompt: renderPrompt(spec) }, relay))) {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
    writeFileSync(file, text, { mode: 0o400 });
  }
  chmodSync(folder, 0o500);
}

/** The session's driver: `make` builds the ACP one, on the model's name as fleetd knows it. */
export function opencodeDriver(given: OpencodeSession, relay: OpencodeRelay, make: (spec: AcpSpec, classify: Classify) => Driver, attachments = given.cwd): Driver {
  const { connection } = given.opencode;
  const named = `${PROVIDER}/${connection.model.id}`;
  const model = connectionModelName(connection.id, connection.model.id);
  const servers = given.mcpServers.map((s) => str((s as Json).name)).filter((n) => n !== undefined).sort((a, b) => b.length - a.length);
  const inner = make({ ...given, model }, (e) => (e.exit ? classify(e) : (relay.failure() ?? classify(e))));

  /** The driver's prompts it has no answer to, oldest first: the turn, and the message that steers it. */
  let out: number[] = [];
  /** The prompt OpenCode has open, by the id it went out with. */
  let open: number | string | undefined;
  /** The steering message, until the turn it steers has ended: whether OpenCode took it (not yet known: undefined). */
  let steer: { id: number; prompt: Json[]; taken?: boolean } | undefined;
  /** What to send OpenCode of the driver's own. */
  const own: Json[] = [];
  let sent = 0;
  let sessionId: string | undefined;
  /** The turn's ending is asked for: by a stop, or by the no to a call. */
  let stopped = false;
  let denied = false;
  /** The conversation asked for, until OpenCode opened it; then whether a new one took its place, untold. */
  let resuming: { ask: Json; again: boolean; retry?: { at: number; until: number } } | undefined;
  let lost = { chat: false, model: false };
  /** Each open call as the model made it: only OpenCode's first frame has the tool's own name. */
  const tools = new Map<string, { name: string; input: Json; shown: boolean }>();
  const seen = new Set<string>();
  let held: number | undefined;
  /** Why the conversation's last shrinking in this turn failed, in OpenCode's words. */
  let unshrunk: { why: string; asked: boolean } | undefined;

  const usage = (u: RunUsage | undefined): Json =>
    u ? { usage: { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedReadTokens: u.cacheReadInputTokens, cachedWriteTokens: u.cacheCreationInputTokens, ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}) } } : {};

  const rename = (options: unknown, from: string, to: string): unknown =>
    Array.isArray(options)
      ? options.map((o: Json) => {
          const one = (v: Json): Json => (Array.isArray(v?.options) ? { ...v, options: v.options.map(one) } : v?.value === from ? { ...v, value: to } : v);
          return o?.id === "model" ? { ...one(o), ...(o.currentValue === from ? { currentValue: to } : {}) } : o;
        })
      : options;

  /** A prompt of fleetd's own, for the turn that is on. */
  const prompt = (blocks: Json[]): void => {
    denied = false;
    open = `fleetd-${++sent}`;
    own.push({ jsonrpc: "2.0", id: open, method: "session/prompt", params: { sessionId, prompt: blocks } });
  };

  /** A line of the driver's, as OpenCode takes it. */
  const told = (m: Json): Json => {
    if (m.method === "session/set_config_option" && m.params?.value === model) return { ...m, params: { ...m.params, value: named } };
    if (m.method === "session/resume") resuming = { ask: m, again: false };
    if (m.method === "session/cancel") stopped = true;
    if (m.result?.outcome?.optionId === "reject") denied = true;
    if (m.method !== "session/prompt") return m;
    const text = String(m.params.prompt[0].text);
    const steers = out.length > 0;
    out.push(m.id);
    sessionId = m.params.sessionId;
    const images = connection.model.images ? attachedImages(attachments, text) : [];
    const blocks = images.map((url) => {
      const [, mimeType, data] = /^data:([^;]+);base64,(.*)$/su.exec(url)!;
      return { type: "image", mimeType, data };
    });
    let words = text.trimStart().startsWith("/") && !isCompact(text) ? NOT_A_COMMAND + text : text;
    if (lost.model && !isCompact(text)) {
      words = lostNote(given.opencode.history) + words;
      lost.model = false;
    }
    const parts = [{ type: "text", text: words }, ...blocks];
    if (steers) {
      relay.expect(text);
      steer = { id: m.id, prompt: parts };
      return { ...m, method: "_session/steering", params: { sessionId, prompt: parts } };
    }
    relay.turn();
    stopped = denied = false;
    open = m.id;
    return { ...m, params: { ...m.params, prompt: parts } };
  };
  const put = (o: AcpOut): AcpOut => ({ ...o, replies: o.replies.map((m) => told(m as Json)) });

  const nameOf = (tool: string): string => {
    const server = servers.find((s) => tool.startsWith(`${toolName(s, "")}`));
    return NAMES[tool] ?? (server === undefined ? tool : `mcp_${server}_${tool.slice(toolName(server, "").length)}`);
  };

  /** A call's input as the model gave it: OpenCode adds the folder a command runs in. */
  const inputOf = ({ cwd, ...input }: Json): Json => (cwd === undefined || (cwd === given.cwd && input.command !== undefined) ? input : { ...input, cwd });

  /** A tool's frame in the driver's words; nothing for the first one, which has no input yet. */
  const toolFrame = (u: Json): Json | undefined => {
    const id = str(u.toolCallId);
    if (!id) return undefined;
    let tool = tools.get(id);
    if (u.sessionUpdate === "tool_call") {
      tools.set(id, { name: nameOf(str(u.name) ?? str(u.title) ?? "tool"), input: {}, shown: false });
      return undefined;
    }
    if (!tool) tools.set(id, (tool = { name: nameOf(str(u.title) ?? "tool"), input: {}, shown: false }));
    if (u.rawInput) tool.input = inputOf(u.rawInput);
    // It is off, so a call to it only fails; shown as running, the turn would be stopped for it (./acp.ts).
    if (tool.name === "subagent" && u.status === "in_progress") return undefined;
    const first = !tool.shown;
    tool.shown = true;
    if (u.status === "completed" || u.status === "failed") tools.delete(id);
    const exit = u.rawOutput?.metadata?.exit;
    return {
      ...u,
      sessionUpdate: first ? "tool_call" : "tool_call_update",
      name: tool.name,
      title: titleOf(tool.name, tool.input),
      rawInput: tool.input,
      ...(typeof exit === "number" ? { rawOutput: { ...u.rawOutput, exit_code: exit } } : {}),
    };
  };
  const titleOf = (name: string, input: Json): string => [input.command, input.path, input.pattern, input.url].map(str).find((v) => v !== undefined) ?? name;

  const answer = (id: number | undefined, result: Json, spent: RunUsage | undefined, error?: unknown): Json => ({ jsonrpc: "2.0", id, result: { ...result, ...usage(spent) }, ...(error ? { error } : {}) });

  /** What the chat is told of a conversation that is gone, once there is a turn to say it in. */
  const notice = (): Json[] => {
    if (!lost.chat || out.length === 0) return [];
    lost.chat = false;
    const text = given.opencode.history ? `${LOST}, with the messages so far as context. What its tools read and did isn't in it.\n\n` : `${LOST}, without what was said before.\n\n`;
    return [{ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }];
  };

  /** The steering message's own turn, the one it was meant for being over. */
  const late = (s: NonNullable<typeof steer>): Json[] => {
    if (s.taken === undefined && !stopped) return [];
    steer = undefined;
    if (stopped) return [answer(out.shift(), { stopReason: "cancelled" }, undefined)];
    relay.turn();
    prompt(s.taken ? [{ type: "text", text: LATE }] : s.prompt);
    return [];
  };

  /** OpenCode's open prompt is answered: the turn's end, and that of the message that steered it. */
  const ended = (m: Json): Json[] => {
    open = undefined;
    const { usage: _, ...result } = (m.result ?? {}) as Json;
    const cancelled = result.stopReason === "cancelled";
    if (cancelled && denied && !stopped) {
      prompt([{ type: "text", text: DENIED }]);
      return [];
    }
    const before = notice();
    const failure = cancelled ? undefined : relay.failure();
    // A `/compact` that failed is answered like one that went well.
    const error = unshrunk && !cancelled && (m.error || unshrunk.asked) ? { message: `OpenCode couldn't shrink this conversation: ${unshrunk.why}` } : (m.error ?? (failure && { message: failure.message }));
    unshrunk = undefined;
    const carried = out.length > 1 ? relay.carried() : undefined;
    tools.clear();
    seen.clear();
    if (out.length > 1 && carried === undefined && !stopped) return [...before, answer(out.shift(), result, relay.take(), error), ...late(steer!)];
    steer = undefined;
    const last = out.pop();
    const first = out.map((id) => answer(id, { stopReason: cancelled ? "cancelled" : "end_turn" }, relay.take(carried)));
    out = [];
    return [...before, ...first, answer(last, result, relay.take(), error)];
  };

  /** A line of OpenCode's, as the driver takes it: none, one, or more before it. */
  const heard = (m: Json, now: Now): Json[] => {
    if (m.method === "session/request_permission") {
      const call = (m.params?.toolCall ?? {}) as Json;
      const tool = tools.get(call.toolCallId);
      const input = tool && Object.keys(tool.input).length ? tool.input : inputOf(call.rawInput ?? {});
      const name = tool?.name ?? nameOf(str(call.name) ?? str(call.title) ?? "tool");
      return [{ ...m, params: { ...m.params, toolCall: { ...call, name, rawInput: input, title: titleOf(name, input) } } }];
    }
    if (m.method === "session/update") {
      let u = (m.params?.update ?? {}) as Json;
      const kind = u.sessionUpdate;
      const chunk = kind === "agent_message_chunk" || kind === "agent_thought_chunk";
      // Nothing it says between turns is a turn of its own. Its own count of tokens and price is the relay's to give.
      if (out.length === 0 || kind === "usage_update") return [];
      const shrinking = u._meta?.["opencode/compaction"] as Json | undefined;
      // With nothing said yet there is nothing to shrink, and nothing wrong.
      if (shrinking) unshrunk = shrinking.status === "failed" && shrinking.error?.type !== "compaction.unavailable" ? { why: str(shrinking.error?.message) ?? "it didn't say why", asked: shrinking.reason === "manual" } : undefined;
      let fresh = kind === "tool_call";
      if (chunk) {
        const id = str(u.messageId) ?? "";
        fresh = !seen.has(id);
        seen.add(id);
      }
      const before = notice();
      const used = relay.context();
      if (used !== undefined && used !== held) before.push({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", used } } });
      held = used;
      const carried = relay.carried();
      if (fresh && carried !== undefined && out.length > 1) {
        before.push(answer(out.shift(), { stopReason: "end_turn" }, relay.take(carried)));
        steer = undefined;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        const frame = toolFrame(u);
        if (!frame) return before;
        u = frame;
      }
      return [...before, { ...m, params: { ...m.params, update: u } }];
    }
    if (m.method !== undefined) return [m];
    if (steer && m.id === steer.id) {
      steer.taken = !m.error && m.result?.outcome === "injected";
      return open === undefined ? late(steer) : [];
    }
    if (open !== undefined && m.id === open) return ended(m);
    if (resuming && m.id === resuming.ask.id) {
      const { ask, again } = resuming;
      resuming = undefined;
      if (m.error && !again) {
        resuming = { ask, again: true };
        // Both attempts can beat the background import. Only local sessions have an old database.
        if (!relay.managed && importing(given.opencode.home, ask.params.sessionId)) resuming.retry = { at: now.ms + 50, until: now.ms + 10_000 };
        else own.push(ask);
        return [];
      }
      if (m.error) lost = { chat: true, model: true };
    }
    return [m.result?.configOptions ? { ...m, result: { ...m.result, configOptions: rename(m.result.configOptions, named, model) } } : m];
  };

  return {
    ...inner,
    start: () => put(inner.start()),
    quietAt: () => resuming?.retry?.at ?? inner.quietAt?.(),
    quiet(now) {
      if (!resuming?.retry) return inner.quiet?.(now);
      const { retry } = resuming;
      if (now.ms < retry.until && importing(given.opencode.home, resuming.ask.params.sessionId)) {
        retry.at = now.ms + 50;
        return;
      }
      delete resuming.retry;
      return { events: [], replies: [resuming.ask] };
    },
    // Its own shrinking waits for the turn's end: a turn can't be steered into one.
    send: (runId, text, mode, images, group) => put(inner.send(runId, text, mode === "boundary" && isCompact(text) ? "plain" : mode, images, group)),
    stop: () => put(inner.stop()),
    withdraw(runId) {
      const o = inner.withdraw(runId);
      return o && put(o);
    },
    answer(requestId, decision, by, now) {
      const o = inner.answer(requestId, decision, by, now);
      return o && put(o);
    },
    line(raw: string, now: Now) {
      let m: Json;
      try {
        m = JSON.parse(raw);
      } catch {
        return undefined;
      }
      if (m?.jsonrpc !== "2.0") return undefined;
      const all: AcpOut = { events: [], replies: [] };
      for (const one of heard(m, now)) {
        const o = inner.line(JSON.stringify(one), now);
        if (!o) continue;
        const mine = put(o);
        all.events.push(...mine.events);
        all.replies.push(...mine.replies);
        if (mine.close) all.close = true;
      }
      all.replies.push(...own.splice(0));
      return all;
    },
  };
}

// OpenCode beside the ACP driver (./acp.ts): what `opencode acp` says and expects differently, put into the words that
// driver reads and back, line by line, so the driver runs a session on an added endpoint as it runs agy's. No I/O but
// the message's own images; what the endpoint did comes from the session's relay (./opencode_relay.ts).
//
// Steering: OpenCode takes a prompt while a turn runs, gives it to the model at its next call, and answers both prompts
// only once all of it is done. The relay sees the call that first carries the new message: with that call's first words
// or tool the running turn ends, superseded, and the new message's begins, each with its own tokens.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectionModelName } from "../../../shared/connections.ts";
import type { RunUsage } from "../../../shared/sessions.ts";
import type { AcpSpec } from "../antigravity_spec.ts";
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
const NAMES: Readonly<Record<string, string>> = { bash: "Bash", read: "Read", edit: "Edit", write: "write_file", grep: "Grep", glob: "Glob", webfetch: "WebFetch", todowrite: "TodoWrite" };
/** Before a `/` that starts a message: OpenCode would run its own command of that name, or one a person's words only
 * look like. */
const NOT_A_COMMAND = "​";

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Writes the session's settings folder anew, for this start's relay and prompt, and closes it for writing. */
export function writeSettings(spec: OpencodeSession, relay: Pick<OpencodeRelay, "url" | "token">, search = Bun.which("rg") !== null): void {
  const { home } = spec.opencode;
  const closed = [join(home, CONFIG_DIR, "node_modules"), join(home, CONFIG_DIR)];
  for (const dir of [...closed].reverse()) if (existsSync(dir)) chmodSync(dir, 0o700);
  // Whatever else is in it isn't this start's.
  rmSync(join(home, CONFIG_DIR), { recursive: true, force: true });
  for (const [path, text] of Object.entries(settings({ ...spec, systemPrompt: renderPrompt(spec) }, relay, search))) {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
    writeFileSync(file, text, { mode: 0o400 });
  }
  for (const dir of closed) chmodSync(dir, 0o500);
}

/** The session's driver: `make` builds the ACP one, on the model's name as fleetd knows it. */
export function opencodeDriver(given: OpencodeSession, relay: OpencodeRelay, make: (spec: AcpSpec, classify: Classify) => Driver): Driver {
  const { connection } = given.opencode;
  const named = `${PROVIDER}/${connection.model.id}`;
  const model = connectionModelName(connection.id, connection.model.id);
  const servers = given.mcpServers.map((s) => str((s as Json).name)).filter((n) => n !== undefined).sort((a, b) => b.length - a.length);
  const inner = make({ ...given, model }, (e) => (e.exit ? classify(e) : (relay.failure() ?? classify(e))));

  /** The prompts out and unanswered, oldest first: the turn, and the message that steers it. */
  const out: number[] = [];
  /** Each open call as the model made it: only OpenCode's first frame has the tool's own name. */
  const tools = new Map<string, { name: string; input: Json; shown: boolean }>();
  /** The messages that are a shrinking conversation's summary, not the agent's words, and how many of the relay's
   * count they are. */
  const summaries = new Set<string>();
  let summed = 0;
  const seen = new Set<string>();
  let held: number | undefined;

  const usage = (u: RunUsage | undefined): Json =>
    u ? { usage: { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedReadTokens: u.cacheReadInputTokens, cachedWriteTokens: u.cacheCreationInputTokens, ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}) } } : {};

  const rename = (options: unknown, from: string, to: string): unknown =>
    Array.isArray(options)
      ? options.map((o: Json) => {
          const one = (v: Json): Json => (Array.isArray(v?.options) ? { ...v, options: v.options.map(one) } : v?.value === from ? { ...v, value: to } : v);
          return o?.id === "model" ? { ...one(o), ...(o.currentValue === from ? { currentValue: to } : {}) } : o;
        })
      : options;

  /** A line of the driver's, as OpenCode takes it. */
  const told = (m: Json): Json => {
    if (m.method === "session/set_config_option" && m.params?.value === model) return { ...m, params: { ...m.params, value: named } };
    if (m.method !== "session/prompt") return m;
    const text = String(m.params.prompt[0].text);
    if (out.length) relay.expect(text);
    else {
      relay.turn();
      summed = relay.summaries();
    }
    out.push(m.id);
    const images = connection.model.images ? attachedImages(given.cwd, text) : [];
    const blocks = images.map((url) => {
      const [, mimeType, data] = /^data:([^;]+);base64,(.*)$/su.exec(url)!;
      return { type: "image", mimeType, data };
    });
    const own = text.trimStart().startsWith("/") && !isCompact(text) ? NOT_A_COMMAND + text : text;
    return { ...m, params: { ...m.params, prompt: [{ type: "text", text: own }, ...blocks] } };
  };
  const put = (o: AcpOut): AcpOut => ({ ...o, replies: o.replies.map((m) => told(m as Json)) });

  const nameOf = (tool: string): string => {
    const server = servers.find((s) => tool.startsWith(`${toolName(s, "")}`));
    return NAMES[tool] ?? (server === undefined ? tool : `mcp_${server}_${tool.slice(toolName(server, "").length)}`);
  };

  /** A tool's frame in the driver's words; nothing for the first one, which has no input yet. */
  const toolFrame = (u: Json): Json | undefined => {
    const id = str(u.toolCallId);
    if (!id) return undefined;
    let tool = tools.get(id);
    if (u.sessionUpdate === "tool_call") {
      // The title is the tool's name until the call has its input, but for a command's.
      tools.set(id, { name: nameOf(u.kind === "execute" ? "bash" : (str(u.title) ?? "tool")), input: {}, shown: false });
      return undefined;
    }
    if (!tool) tools.set(id, (tool = { name: nameOf(str(u.title) ?? "tool"), input: {}, shown: false }));
    if (u.rawInput) {
      const { filePath, ...rest } = u.rawInput as Json;
      tool.input = filePath === undefined ? rest : { path: filePath, ...rest };
    }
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

  /** A line of OpenCode's, as the driver takes it: none, one, or one more before it. */
  const heard = (m: Json): Json[] => {
    if (m.method === "session/request_permission") {
      const call = (m.params?.toolCall ?? {}) as Json;
      const tool = tools.get(call.toolCallId);
      const own = tool && Object.keys(tool.input).length ? tool.input : (call.rawInput ?? {});
      const name = tool?.name ?? nameOf(str(call.title) ?? "tool");
      return [{ ...m, params: { ...m.params, toolCall: { ...call, name, rawInput: own, title: titleOf(name, own) } } }];
    }
    if (m.method === "session/update") {
      let u = (m.params?.update ?? {}) as Json;
      const kind = u.sessionUpdate;
      const chunk = kind === "agent_message_chunk" || kind === "agent_thought_chunk";
      // Nothing it says between turns is a turn of its own. Its own count of tokens and price is the relay's to give.
      if (out.length === 0 || kind === "usage_update") return [];
      let fresh = kind === "tool_call";
      if (chunk) {
        const id = str(u.messageId) ?? "";
        fresh = !seen.has(id);
        seen.add(id);
        // A model that thinks first sends the summary's thought before it, by an id of its own or the summary's.
        if (relay.summaries() > summed && (fresh || summaries.has(id))) {
          summaries.add(id);
          if (kind === "agent_message_chunk") summed++;
        }
        if (summaries.has(id)) return [];
      }
      const before: Json[] = [];
      const used = relay.context();
      if (used !== undefined && used !== held) before.push({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", used } } });
      held = used;
      const carried = relay.carried();
      if (fresh && carried !== undefined && out.length > 1) before.push({ jsonrpc: "2.0", id: out.shift(), result: { stopReason: "end_turn", ...usage(relay.take(carried)) } });
      if (kind === "tool_call" || kind === "tool_call_update") {
        const frame = toolFrame(u);
        if (!frame) return before;
        u = frame;
      }
      return [...before, { ...m, params: { ...m.params, update: u } }];
    }
    const at = m.method === undefined ? out.indexOf(m.id) : -1;
    if (at < 0) return [m.result?.configOptions ? { ...m, result: { ...m.result, configOptions: rename(m.result.configOptions, named, model) } } : m];
    out.splice(at, 1);
    const spent = usage(relay.take(out.length ? relay.carried() : undefined));
    if (out.length === 0) {
      tools.clear();
      seen.clear();
      summaries.clear();
    }
    const { usage: _, ...result } = (m.result ?? {}) as Json;
    const failure = result.stopReason === "cancelled" ? undefined : relay.failure();
    const error = m.error ?? (failure && { message: failure.message });
    return [{ jsonrpc: "2.0", id: m.id, result: { ...result, ...spent }, ...(error ? { error } : {}) }];
  };

  return {
    ...inner,
    start: () => put(inner.start()),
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
      for (const one of heard(m)) {
        const o = inner.line(JSON.stringify(one), now);
        if (!o) continue;
        const sent = put(o);
        all.events.push(...sent.events);
        all.replies.push(...sent.replies);
        if (sent.close) all.close = true;
      }
      return all;
    },
  };
}

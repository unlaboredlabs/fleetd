import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { KINDS } from "../../shared/connections.ts";
import { ACP_ENV, CONFIG_DIR, PROVIDER, settings, spawnEnv, TESTED } from "../../node/runner/opencode_spec.ts";
import { renderPrompt } from "../../node/runner/host/acp.ts";
import { isCompact } from "../../node/runner/host/lead_inputs.ts";
import type { OpencodeSession } from "../../node/runner/host/opencode.ts";
import { opencodeRelay } from "../../node/runner/host/opencode_relay.ts";
import { acpDriver } from "../../node/runner/host/session.ts";
import { WEB_ENV } from "../vm/pair.ts";
import { modelDoor } from "./model.ts";
import { type Program, put, shell, type Start } from "./program.ts";

const port = 8809;
const home = ".fleetd-opencode";
type Json = Record<string, any>;

export const opencode = {
  name: "opencode", files: `/data/programs/opencode/${TESTED}`, start: "opencode", keeps: [],
  shares: [], own: [], memoryMb: 1024, processes: 256, serves: port, web: true,
  prepare,
};

function prepare(start: Start, dir: string, modelUrl: string): Program {
  const { [ACP_ENV]: path, ...given } = start.env;
  const file = start.files.find(f => f.path === path);
  if (!file) throw new Error("missing OpenCode launch settings");
  const spec = JSON.parse(file.text) as OpencodeSession;
  const { connection, auth, hostedRelay } = spec.opencode;
  if (spec.cwd !== start.cwd || spec.agent !== "opencode" || spec.model !== PROVIDER + "/" + connection.model.id ||
      !KINDS.some(kind => kind === connection.kind) || !hostedRelay || auth?.kind !== "key" || !auth.key || connection.address !== modelUrl + "/x") throw new Error("unexpected OpenCode launch settings");
  for (const entry of spec.mcpServers) {
    const server = entry as Json;
    if (!server.command || !Array.isArray(server.args)) throw new Error("Managed OpenCode needs a command for each tool server.");
  }
  spec.stateFile = join(dir, "fleetd-session");
  const token = crypto.randomUUID();
  const api = new OpenCode(spec);
  const refusalMark = crypto.randomUUID();
  return {
    envFile: spec.opencode.commands.file,
    refusalMark,
    conversation(privateHome, mask, ops) {
      return {
        async restore(bytes) {
          // A new server always starts empty. Never load a plugin or a database left by a previous process.
          await rm(join(privateHome, home), { recursive: true, force: true });
          await rm(spec.stateFile, { force: true });
          const files = settings({ ...spec, systemPrompt: renderPrompt(spec) }, { url: modelUrl, token }, refusalMark);
          for (const [file, text] of Object.entries(files)) await put(privateHome, join(home, file), text, 0o400);
          await chmod(join(privateHome, home, CONFIG_DIR), 0o500);
          if (bytes.length) {
            const saved = JSON.parse(bytes.toString());
            if (!saved?.info?.id || !Array.isArray(saved.messages)) throw new Error("incomplete OpenCode conversation");
            api.saved = saved;
          }
          return undefined;
        },
        async snapshot(body) {
          const saved = Buffer.from(mask(JSON.stringify(await api.export(body))));
          return ended => ops.talk(0, saved, ended);
        },
      };
    },
    start(_, doors, requestMasker) {
      if (!doors.served) throw new Error("OpenCode needs its private server socket");
      api.socket = doors.served;
      const env = spawnEnv(given, join(given.HOME!, home));
      delete env.BASH_ENV;
      // The usual endpoint relay runs on the machine. Its only destination is this pair's
      // authenticated loopback bridge to the service, after the program passed its gate.
      const bridge = modelDoor(undefined, doors.upstream, { header: "authorization", value: "Bearer " + auth.key }, () => ({ send: Promise.resolve(true), saved: Promise.resolve("saved") }));
      const relay = opencodeRelay({ auth, hostedRelay, managed: true, connection: { ...connection, reach: undefined, address: `http://127.0.0.1:${bridge.port}/x` } }, requestMasker);
      return {
        args: ["serve", "--stdio", "--port", String(port)],
        env: { ...env, PATH: "/usr/bin:/usr/local/bin", OPENCODE_PASSWORD: api.password, ...WEB_ENV },
        signIn: connection.kind === "messages" ? { header: "x-api-key", value: token } : { header: "authorization", value: "Bearer " + token },
        relay: { url: relay.url, token: relay.token, stop() { relay.stop(); void bridge.stop(true); } },
        // The session cwd is inside the box. Only the host holds trusted attachment copies.
        driver: acpDriver(start.sessionId, spec, "", env, relay, dir),
        attach: child => api.attach(child),
      };
    },
    command(argv) {
      const command = shell(argv);
      return command === undefined ? { by: "program" } : { command };
    },
  };
}

const kinds: Record<string, string> = { shell: "execute", read: "read", edit: "edit", write: "edit", grep: "search", glob: "search", webfetch: "fetch" };

/** OpenCode's acp subcommand would start a second copy of itself. Start only its server
 * and translate the session driver's lines here, outside both boxes. */
class OpenCode {
  readonly password = crypto.randomUUID();
  socket!: string;
  saved?: Json;
  #id?: string;
  #turn?: string | number;
  #error?: string;
  readonly #output = new PassThrough();
  readonly #closed = new AbortController();
  readonly #tools = new Map<string, Json>();

  constructor(readonly spec: OpencodeSession) {}

  #fetch(path: string, data?: Json, method = data ? "POST" : "GET") {
    const signal = this.#closed.signal;
    return fetch(`http://127.0.0.1:${port}/api/${path}`, {
      unix: this.socket, method, redirect: "error", timeout: false,
      headers: { authorization: "Basic " + Buffer.from("opencode:" + this.password).toString("base64"), "content-type": "application/json" },
      body: data && JSON.stringify(data),
      signal: path === "event" ? signal : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  }

  async #request(path: string, data?: Json, method?: string) {
    const res = await this.#fetch(path, data, method);
    if (!res.ok) throw new Error(`OpenCode refused ${path} (HTTP ${res.status})`);
    if (res.status !== 204) return (await res.json() as Json).data;
  }

  async export(body: any) {
    if (!this.#id) throw new Error("no OpenCode session");
    const required = new Set<string>();
    for (const m of body?.messages ?? []) {
      if (m.role === "tool") required.add(m.tool_call_id);
      if (Array.isArray(m.content)) for (const block of m.content) if (block.type === "tool_result") required.add(block.tool_use_id);
    }
    for (const item of body?.input ?? []) if (item.type === "function_call_output") required.add(item.call_id);
    const until = Date.now() + 5000;
    for (;;) {
      const saved = await this.#request(`experimental/session/${this.#id}/export`);
      const missing = new Set(required);
      for (const message of saved.messages) for (const part of message.content ?? []) {
        if (part.type === "tool" && ["completed", "error"].includes(part.state.status)) missing.delete(part.id);
      }
      if (!missing.size) return saved;
      if (Date.now() >= until) throw new Error("OpenCode has not saved its tool results");
      await Bun.sleep(20);
    }
  }

  // Live keeps the real pid, stderr and shutdown ladder. The server owns its real stdin
  // (closing that pipe ends its lease) and announces readiness once on its real stdout.
  attach(child: ChildProcess) {
    const lease = child.stdin!;
    const stdout = child.stdout!;
    const closed = this.#closed;
    const fail = () => { if (!closed.signal.aborted) child.kill(); };
    lease.on("error", fail);
    stdout.on("error", fail);
    const timer = setTimeout(fail, 30_000);
    let queue = once(stdout, "data", { signal: closed.signal }).then(async () => {
      const events = await this.#fetch("event");
      if (!events.ok || !events.body) throw new Error("no OpenCode events");
      clearTimeout(timer);
      void this.#listen(events.body).then(fail, fail);
    });
    void queue.catch(fail);
    child.once("exit", () => {
      clearTimeout(timer);
      closed.abort();
      this.#output.end();
    });
    const stdin = new Writable({
      write: (chunk, _, done) => {
        const message = JSON.parse(chunk.toString());
        queue = queue.then(() => this.#send(message)).catch(error => {
          if (message.id === this.#turn) this.#turn = undefined;
          if (message.method && message.id !== undefined) this.#emit({ id: message.id, error: { message: error.message } });
          else fail();
        });
        done();
      },
      final(done) { lease.end(); done(); },
    });
    const output = this.#output;
    return new Proxy(child, {
      get(target, key) {
        if (key === "stdin") return stdin;
        if (key === "stdout") return output;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  #emit(message: Json) {
    if (!this.#closed.signal.aborted) this.#output.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async #send({ id, method, params, result }: Json) {
    const reply = (result: Json) => this.#emit({ id, result });
    const path = "session/" + this.#id;
    switch (method) {
      case "initialize":
        return reply({ agentInfo: { name: "opencode", version: TESTED } });
      case "session/new": {
        const model = { providerID: PROVIDER, id: this.spec.opencode.connection.model.id, variant: this.spec.effort || undefined };
        const session = this.saved
          ? await this.#request("experimental/session/import", this.saved)
          : await this.#request("session", { model, title: "fleetd" });
        if (!/^ses_[a-zA-Z0-9]+$/.test(session.id)) throw new Error("invalid OpenCode session");
        this.#id = session.id;
        if (this.saved) await this.#request(`session/${this.#id}/model`, { model });
        this.saved = undefined;
        for (const server of params.mcpServers) {
          const command = [server.command, ...server.args];
          if (command[0] !== "/bin/sh" || command[1] !== "-c" || command[2] !== 'exec "$@"' || command[3] !== "tool-server") command.unshift("/bin/sh", "-c", 'exec "$@"', "tool-server");
          const environment = Object.fromEntries(server.env.map((v: Json) => [v.name, v.value]));
          await this.#request("experimental/mcp/" + encodeURIComponent(server.name), { config: { type: "local", command, environment } }, "PUT");
        }
        return reply({ sessionId: this.#id, configOptions: [
          { id: "model", currentValue: this.spec.model }, { id: "thought_level", currentValue: this.spec.effort },
        ] });
      }
      case "session/prompt":
      case "_session/steering": {
        const steer = method === "_session/steering";
        if (steer && this.#turn === undefined) return reply({ outcome: "promptRequired" });
        const [first, ...images] = params.prompt;
        const files = images.map((p: Json) => ({ uri: `data:${p.mimeType};base64,${p.data}` }));
        if (!steer) this.#turn = id;
        if (isCompact(first.text)) await this.#request(path + "/compact", {});
        else await this.#request(path + "/prompt", { text: first.text, files, delivery: "steer", resume: !steer });
        if (steer) reply({ outcome: "injected" });
        return;
      }
      case "session/cancel":
        await this.#request(path + "/interrupt", {});
        return;
      case undefined:
        if (result?.outcome?.outcome !== "cancelled") {
          await this.#request(path + "/permission/" + encodeURIComponent(id) + "/reply", { decision: result?.outcome?.optionId === "once" ? "once" : "reject" });
        }
        return;
      default: throw new Error("unexpected OpenCode request");
    }
  }

  async #listen(body: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of body) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line.startsWith("data:")) this.#event(JSON.parse(line.slice(5)));
    }
  }

  #event({ type, data }: Json) {
    if (this.#turn === undefined || data?.sessionID !== this.#id) return;
    const update = (u: Json) => this.#emit({ method: "session/update", params: { update: u } });
    switch (type) {
      case "session.text.delta":
      case "session.reasoning.delta":
        return update({ sessionUpdate: type === "session.text.delta" ? "agent_message_chunk" : "agent_thought_chunk",
          messageId: data.assistantMessageID, content: { type: "text", text: data.delta } });
      case "session.tool.input.started": {
        const tool = { toolCallId: data.id, name: data.name, kind: kinds[data.name] ?? "other" };
        this.#tools.set(data.id, tool);
        return update({ sessionUpdate: "tool_call", ...tool });
      }
      case "session.tool.called":
        return update({ sessionUpdate: "tool_call_update", ...this.#tools.get(data.id), rawInput: data.input, status: "in_progress" });
      case "session.tool.success":
      case "session.tool.failed": {
        const tool = this.#tools.get(data.id);
        // OpenCode drops the exit metadata when our shell plugin throws.
        const refused = tool?.name === "shell" && data.error?.message?.startsWith("Command not run: ");
        update({ sessionUpdate: "tool_call_update", ...tool, status: type === "session.tool.failed" ? "failed" : "completed",
          rawOutput: { exit_code: refused ? 125 : data.metadata?.exit, output: data.error?.message ?? data.content?.map((c: Json) => c.text).join("\n") } });
        this.#tools.delete(data.id);
        return;
      }
      case "permission.asked":
        return this.#emit({ method: "session/request_permission", id: data.id, params: { toolCall: this.#tools.get(data.source?.id),
          options: [{ kind: "allow_once", optionId: "once" }, { kind: "reject_once", optionId: "reject" }] } });
      case "session.compaction.failed":
        return update({ sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "failed", error: data.error, reason: data.reason } } });
      case "session.step.started": this.#error = undefined; return;
      case "session.step.failed": this.#error = data.error?.message; return;
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        const id = this.#turn;
        this.#turn = undefined;
        this.#tools.clear();
        const error = this.#error ?? data.error?.message;
        this.#error = undefined;
        const stopped = type === "session.execution.interrupted";
        if (!stopped && (error || type === "session.execution.failed")) return this.#emit({ id, error: { message: error || "OpenCode failed" } });
        return this.#emit({ id, result: { stopReason: stopped ? "cancelled" : "end_turn" } });
      }
    }
  }
}
